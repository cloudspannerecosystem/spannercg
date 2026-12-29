/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { SpannerStore } from '../src/db/spanner-store';

type Bundle = Parameters<SpannerStore['patchBundles']>[0][number];
function bundle(id = 'a'): Bundle {
  const path = id + '.ts';
  return {
    file: { path, contentHash: 'old', language: 'typescript', size: 3, modifiedAt: 1, indexedAt: 1, nodeCount: 1 },
    nodes: [{ id, name: id, qualifiedName: id, kind: 'function', language: 'typescript',
      filePath: path, startLine: 1, startColumn: 0, endLine: 1, endColumn: 1, updatedAt: 1 }],
    refs: [], edges: [],
  };
}

// Record SDK calls, retaining the production serializer, byte meter and retries.
function fixture(...codes: number[]) {
  class Group { upsert = vi.fn(); deleteRows = vi.fn(); }
  const write = vi.fn((groups: Group[]) =>
    Readable.from([{ indexes: groups.map((_, i) => i), status: { code: codes.shift() ?? 0, message: 'write failed' } }]));
  const prior = [{ id: 'a', file_path: 'a.ts', kind: 'function', name: 'a', docstring: null }];
  const read = vi.fn(async ({sql}: {sql: string}) => [sql.includes('FROM nodes') ? prior : []]);
  const db = { batchWriteAtLeastOnce: write, run: read };
  const store: SpannerStore = Reflect.construct(SpannerStore, [{MutationGroup: Group}, {}, db, {backend: 'cloud'}]);
  return {store, write, read};
}

it('rejects structural edits, clamped paths and oversized groups before any write', async () => {
  const {store, write} = fixture();
  const b = bundle(), node = b.nodes[0]!;
  for (const nodes of [[], [node, ...bundle('added').nodes], [{...node, name: 'renamed'}],
    [{...node, id: 'new'}], [{...node, kind: 'class' as const}], [{...node, filePath: 'moved.ts'}]]) {
    expect(await store.patchBundles([{...b, nodes}], [])).toBe(false);
  }
  const body = {path: b.file.path, content: '界'.repeat(1_400_000), contentHash: 'new'};
  expect(await store.patchBundles([b], [body])).toBe(false);
  b.file.path = '界'.repeat(700);
  expect(await store.patchBundles([b], [])).toBe(false);
  expect(write).not.toHaveBeenCalled();
});

it('invalidates local caches and discards an absent body in the same group as the marker', async () => {
  const {store, write} = fixture();
  const close = vi.fn();
  Object.assign(store, { namesCache: ['old'], statsCache: {}, dominantCache: {}, searchShimPromise: Promise.resolve({close}) });
  expect(await store.patchBundles([bundle()], [])).toBe(true);
  expect(store).toMatchObject({ namesCache: null, statsCache: null, dominantCache: null, searchShimPromise: null });
  expect(close).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  const groups = write.mock.calls[0]![0];
  expect(groups).toHaveLength(1);
  expect(groups[0]!.upsert.mock.calls.map(([table]) => table)).toEqual(['files']);
  expect(groups[0]!.deleteRows.mock.calls).toEqual([['file_contents', ['a.ts']]]);
});

it('rechecks the writer fence before retrying a transient group failure', async () => {
  const {store, write} = fixture(14, 0);
  const guard = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('lease lost'));
  await expect(store.patchBundles([bundle()], [], guard)).rejects.toThrow('lease lost');
  expect(guard).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledOnce();
});

function plan(prior: Bundle[], removed: string[] = []): NonNullable<Parameters<SpannerStore['patchBundles']>[3]> {
  return {prior, removed, bodyPaths: [], stats: {base: 'journal', beforeRows: 0, afterRows: 0,
    upserts: 0, deletes: 0, auxiliary: 0, groups: 0, estimatedBytes: 0}};
}

it('charges the delta even in a large file, ignores extraction time and preserves occurrence order', async () => {
  const {store, write, read} = fixture();
  const before = bundle();
  before.nodes = Array.from({length: 512}, (_, i) => ({...before.nodes[0]!, id: String(i)}));
  before.refs = Array.from({length: 1600}, () => ({filePath: 'a.ts', fromNodeId: '0', referenceKind: 'call',
    referenceName: 'f', line: 1, column: 0}));
  const after = structuredClone(before);
  for (const n of after.nodes) n.updatedAt++;
  expect(await store.patchBundles([after], [], undefined, plan([before]))).toBe(true);
  expect(write).not.toHaveBeenCalled();
  [after.nodes[510], after.nodes[511]] = [after.nodes[511]!, after.nodes[510]!];
  after.refs.pop();
  const job = plan([before]);
  expect(await store.patchBundles([after], [], undefined, job)).toBe(true);
  expect(read).not.toHaveBeenCalled();
  expect(job.stats).toMatchObject({beforeRows: 2112, afterRows: 2111, upserts: 2, deletes: 1, auxiliary: 0, groups: 1});
  const group = write.mock.calls[0]![0][0]!;
  expect(group.upsert.mock.calls).toEqual([['nodes', [expect.objectContaining({id:'511', file_seq:510}),
    expect.objectContaining({id:'510', file_seq:511})]]]);
  expect(group.deleteRows.mock.calls).toEqual([['unresolved_refs', [SpannerStore.deterministicRefId(before.refs[0]!,1599)]]]);
});

it('drains outgoing edges before packed node deletes and fences each stage before the receipt', async () => {
  const {store, write} = fixture();
  const a = bundle();
  a.nodes = Array.from({length: 550}, (_, i) => ({...a.nodes[0]!, id: String(i)}));
  a.edges = a.nodes.map(n => ({source: n.id, target: '0', kind: 'calls'}));
  const guard = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('lost lease'));
  await expect(store.patchBundles([], [], guard, plan([a], ['a.ts']))).rejects.toThrow('lost lease');
  expect(write.mock.calls.map(([groups]) => groups.flatMap(g =>
    g.deleteRows.mock.calls.map(([table, keys]) => [table, keys.length]))))
    .toEqual([[['edges',550]], [['nodes',400],['nodes',150]]]);
});

const local = /^127\.0\.0\.1:\d+$/.test(process.env.SPANNER_EMULATOR_HOST ?? '');
it.runIf(local && !!process.env.SPANNERCG_SPANNER_TEST_INSTANCE)('patches owned keys, preserves fan-in and replays duplicate refs', async () => {
  const store = await SpannerStore.create({
    backend: 'cloud', instance: process.env.SPANNERCG_SPANNER_TEST_INSTANCE!,
    gcpProjectId: process.env.SPANNERCG_SPANNER_TEST_PROJECT,
    database: 'shared:pool-edit-' + Date.now(), repoId: 'org/a',
  });
  try {
    const a = bundle(), b = bundle('b');
    b.edges.push({source: 'b', target: 'a', kind: 'calls', line: 9});
    const edge = {source: 'a', target: 'b', kind: 'calls' as const, line: 1};
    a.edges.push(edge, {...edge, column: 2});
    const ref = {fromNodeId: 'a', filePath: 'a.ts', referenceKind: 'call' as const, referenceName: 'x', line: 2, column: 0};
    a.refs.push(ref, {...ref});
    await store.storeFileBundles([a, b]);
    const before = await store.getIncomingEdges('a');
    expect(before).toMatchObject([{source: 'b', target: 'a'}]);
    a.file.contentHash = 'new';
    a.nodes[0]!.docstring = 'new';
    a.edges = [{...edge, metadata: {type: 'new'}}, {...edge, column: 3}];
    a.refs = [{...ref, candidates: ['pkg.x']}, {...ref, referenceName: 'y'}];
    const body = {path: 'a.ts', content: 'new', contentHash: 'new'};
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await store.patchBundles([a], [body])).toBe(true);
      expect(await store.getIncomingEdges('a')).toEqual(before);
      expect(await store.getOutgoingEdges('a')).toMatchObject(a.edges);
      expect((await store.getNodeById('a'))?.docstring).toBe('new');
      expect((await store.getFileContents(['a.ts'])).get('a.ts')).toBe('new');
      const refs = await store.getUnresolvedRefs();
      expect(refs).toHaveLength(2);
      expect(refs).toEqual(expect.arrayContaining(a.refs.map(r =>
        expect.objectContaining({...r, refId: SpannerStore.deterministicRefId(r)}))));
    }
    // A removes its old outgoing call. B is deleted. Its replacement C
    // calls A and the new edge must survive replay, including an SDK retry.
    const c = bundle('c');
    c.edges = [{source: 'c', target: 'a', kind: 'calls', line: 7}];
    const edited = {...a, refs: a.refs.slice(0,1), edges: []};
    for (let attempt = 0; attempt < 2; attempt++) {
      const job = plan([a,b], ['b.ts']);
      expect(await store.patchBundles([edited,c], [], undefined, job)).toBe(true);
      expect(job.stats.groups).toBe(1);
      expect(await store.getNodeById('b')).toBeNull();
      expect(await store.getFileByPath('b.ts')).toBeNull();
      expect(await store.getOutgoingEdges('a')).toEqual([]);
      expect(await store.getIncomingEdges('a')).toMatchObject(c.edges);
      expect(await store.getUnresolvedRefs()).toHaveLength(1);
      expect((await store.getFileContents(['a.ts'])).get('a.ts')).toBe('new');
    }
    // Force scoped authoritative reads and check a pure deletion.
    const repair = plan([], ['a.ts','c.ts']);
    delete repair.prior;
    expect(await store.patchBundles([], [], undefined, repair)).toBe(true);
    expect(await store.getNodeById('a')).toBeNull();
    expect(await store.getIncomingEdges('a')).toEqual([]);
    expect(await store.getUnresolvedRefs()).toEqual([]);
    expect((await store.getFileContents(['a.ts'])).size).toBe(0);
  } finally {
    await store.close();
  }
}, 30000);
