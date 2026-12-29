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
  const write = vi.fn((_groups: Group[]) =>
    Readable.from([{ indexes: [0], status: { code: codes.shift() ?? 0, message: 'write failed' } }]));
  const prior = [{ id: 'a', file_path: 'a.ts', kind: 'function', name: 'a', docstring: null }];
  const db = { batchWriteAtLeastOnce: write, run: async ({sql}: {sql: string}) =>
    [sql.includes('FROM nodes') ? prior : []] };
  const store: SpannerStore = Reflect.construct(SpannerStore, [{MutationGroup: Group}, {}, db, {backend: 'cloud'}]);
  return {store, write};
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
  } finally {
    await store.close();
  }
}, 30000);
