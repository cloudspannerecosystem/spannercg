/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { SpannerStore } from '../src/db/spanner-store';

afterEach(() => { vi.unstubAllEnvs(); });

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
  class Group { update = vi.fn(); upsert = vi.fn(); deleteRows = vi.fn(); }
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

it.each([false, true])('charges only changed keys and preserves occurrence order (stable=%s)', async stable => {
  vi.stubEnv('SPANNERCG_STABLE_IDS', stable ? '1' : '0');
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
  expect(job.stats).toMatchObject({beforeRows: 2112, afterRows: 2111, upserts: stable ? 0 : 2,
    relocations: stable ? 2 : 0, deletes: 1, auxiliary: 0, groups: 1});
  const group = write.mock.calls[0]![0][0]!;
  expect(group[stable ? 'update' : 'upsert'].mock.calls).toEqual([['nodes', [expect.objectContaining({id:'511', file_seq:510}),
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
  const commit = vi.fn();
  await expect(store.patchBundles([], [], guard, {...plan([a], ['a.ts']), commit})).rejects.toThrow('lost lease');
  expect(commit).not.toHaveBeenCalled();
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

function repeatedSites(): Bundle {
  const b = bundle();
  const e = {source: 'a', target: 'a', kind: 'calls' as const, provenance: 'scip' as const};
  // Unordered, missing coordinates, a repeated exact edge and two columns on one line.
  b.edges = [{...e,line:9,column:7}, {...e,line:9,column:0}, e, {...e,line:9,column:7}];
  const r = {fromNodeId:'a', filePath:'a.ts', referenceName:'π', referenceKind:'call' as const, line:9, column:0};
  b.refs = [{...r, line:20}, r, {...r}];
  return b;
}

it('rewrites only coordinates for moves, preserving sibling keys and queue order on retry', async () => {
  vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
  const {store, write, read} = fixture(14, 0);
  const before = repeatedSites(), after = structuredClone(before);
  Object.assign(after.nodes[0]!, {startLine: 8, endLine: 9, startColumn: 3, endColumn: 17});
  for (const e of after.edges.reverse()) if (e.line) { e.line += 10; e.column! += 4; }
  for (const r of after.refs.reverse()) r.line += 11;
  const job = plan([before]);
  expect(await store.patchBundles([after], [], undefined, job)).toBe(true);
  expect(job.stats).toMatchObject({upserts:0, deletes:0, relocations:6, groups:1});
  expect(read).not.toHaveBeenCalled();
  const g = write.mock.calls[0]![0][0]!;
  expect(write.mock.calls[1]![0][0]).toBe(g);
  expect(g.upsert).not.toHaveBeenCalled();
  expect(g.deleteRows).not.toHaveBeenCalled();
  const updates = Object.fromEntries(g.update.mock.calls);
  expect(updates.nodes).toEqual([{id:'a', start_line:8, start_column:3, end_line:9, end_column:17, file_seq:0, updated_at:1}]);
  expect(updates.edges).toEqual([2,1].map((slot,i) => ({
    id:'a', target:'a', kind:'calls', line_key:slot, col_key:-2, line:19, col:i ? 4 : 11,
  })));
  expect(updates.unresolved_refs).toEqual([0,1,2].map(i => ({
    ref_id:SpannerStore.deterministicRefId(before.refs[0]!, i), line:i === 2 ? 31 : 20, col:0,
  })));
});

it('keeps real edits, duplicate multiplicity and the legacy ID format distinct', async () => {
  const {store, write} = fixture();
  const before = repeatedSites(), after = structuredClone(before);
  const ref = before.refs[0]!;
  vi.stubEnv('SPANNERCG_STABLE_IDS', '0');
  const legacy = SpannerStore.deterministicRefId(ref);
  expect(legacy).not.toBe(SpannerStore.deterministicRefId({...ref, line: 21}));
  vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
  const id = SpannerStore.deterministicRefId(ref);
  expect(id).not.toBe(legacy);
  expect(id).toBe(SpannerStore.deterministicRefId({...ref, line: 21, column: 18}));
  after.refs.pop();
  after.refs[0]!.candidates = ['pkg.π'];
  after.edges[0]!.metadata = {newTarget: true};
  const job = plan([before]);
  await store.patchBundles([after], [], undefined, job);
  expect(job.stats).toMatchObject({upserts:2, deletes:1, relocations:0});
  expect(write.mock.calls[0]![0][0]!.update).not.toHaveBeenCalled();

  const b = bundle();
  b.refs = [{...ref, filePath: undefined}, {...ref, filePath: ''}];
  await store.storeFileBundles([b]);
  const refs = write.mock.calls[1]![0][0]!.upsert.mock.calls.find(([table]) => table === 'unresolved_refs')![1];
  expect(new Set(refs.map((r: {ref_id:string}) => r.ref_id)).size).toBe(2);
});

it.runIf(local && !!process.env.SPANNERCG_SPANNER_TEST_INSTANCE)('reconstructs exact locations through scoped reads, replay, append and deletion', async () => {
  vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
  const store = await SpannerStore.create({backend:'cloud', instance:process.env.SPANNERCG_SPANNER_TEST_INSTANCE!,
    gcpProjectId:process.env.SPANNERCG_SPANNER_TEST_PROJECT, database:'shared:pool-site-' + Date.now(), repoId:'org/site'});
  try {
    const before = repeatedSites(), after = structuredClone(before);
    await store.storeFileBundles([before]);
    const refs = await store.getUnresolvedRefs();
    const keys = () => store.getOutgoingEdges('a').then(es => es.map(e => [e.line, e.column]));
    expect(await keys()).toEqual([[undefined,undefined],[9,0],[9,7]]);
    after.nodes[0]!.startLine = 3;
    after.nodes[0]!.endLine = 39;
    for (const e of after.edges) if (e.line) e.line += 15;
    for (const r of after.refs) r.column += 8;
    for (const prior of [[before], [before], undefined]) {
      const job = plan([]);
      job.prior = prior;
      expect(await store.patchBundles([after], [], undefined, job)).toBe(true);
      expect(await keys()).toEqual([[undefined,undefined],[24,0],[24,7]]);
      expect(await store.getIncomingEdges('a')).toEqual(await store.getOutgoingEdges('a'));
      expect(await store.getNodeById('a')).toMatchObject({startLine:3,endLine:39});
      expect(await store.getUnresolvedRefs()).toEqual(refs.map(r => ({...r, column:8})));
      expect(job.stats.relocations).toBe(prior ? 6 : 0);
    }
    for (let i=0; i<2; i++) {
      await store.insertEdges([{source:'a',target:'a',sourceFilePath:'a.ts',kind:'calls',line:5,column:2}]);
      expect(await keys()).toEqual([[undefined,undefined],[5,2],[24,0],[24,7]]);
    }
    await store.deleteFiles(['a.ts']);
    expect(await keys()).toEqual([]);
    expect(await store.getUnresolvedRefs()).toEqual([]);
  } finally { await store.close(); }
}, 30000);
