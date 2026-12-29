/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { afterEach, expect, it, vi } from 'vitest';
import { anchorRows, decode, parseRuns } from '../src/db/position-map';
import { SpannerStore, type PatchStats } from '../src/db/spanner-store';
import type { Edge, Node } from '../src/types';

type Bundle = Parameters<SpannerStore['patchBundles']>[0][number];
const local = /^127\.0\.0\.1:\d+$/.test(process.env.SPANNER_EMULATOR_HOST ?? '');
afterEach(() => { vi.unstubAllEnvs(); });

const graph = (lines: number[]) => ({
  files: [{path: 'a.ts'}], edges: [], nodes: [],
  refs: lines.map((line, ref_id) => ({ref_id, file_path: 'a.ts', line, col: ref_id % 20})),
});

it.each([[100_000, 1], [32, 100]])('keeps %i anchors and a single run across %i shifts', (count, steps) => {
  const snapshot = (step: number) => graph(Array.from({length: count}, (_, i) => i + 1 + step * 28));
  let old = snapshot(0);
  anchorRows(old);
  for (let step = 1; step <= steps; step++) {
    const next = snapshot(step);
    const runs = anchorRows(next, old).maps.get('a.ts')!;
    expect(runs).toHaveLength(1);
    expect(next.refs.every((r, i) => r.line === old.refs[i]!.line && r.col === old.refs[i]!.col)).toBe(true);
    if (step === steps) {
      for (const r of next.refs) decode(r, runs, 'line', 'col');
      expect(next.refs.every((r, i) => r.line === i + 1 + steps * 28 && r.col === i % 20)).toBe(true);
    }
    old = next;
  }
});

it('fits inserted sites without overlapping previously occupied anchors', () => {
  const old = graph([1, 9, 10]);
  anchorRows(old);
  // The insertion exceeds the reserved space between two old anchors.
  const lines = [1, 9, 2000, 10];
  const next = graph(lines);
  const {maps} = anchorRows(next, old);
  for (const row of next.refs) decode(row, maps.get('a.ts')!, 'line', 'col');
  expect(next.refs.map(r => r.line)).toEqual(lines);
});

// One declaration spans both sides of the edit. Its target lives in an unmoved file.
function fixture(id: string, header = 0, indent = 0, middle = 0): Bundle {
  const filePath = id + '.ts', language = 'typescript';
  const file = {path: filePath, language, contentHash: [header, indent, middle].join('-'),
    size: 100, modifiedAt: 1, indexedAt: 1, nodeCount: 1} as const;
  const node: Node = {id, name: id, qualifiedName: id, kind: 'function', filePath, language,
    startLine: 1 + header, startColumn: indent, endLine: 24 + header + middle, endColumn: 1 + indent, updatedAt: 1};
  if (id === 'target') return {file, nodes: [node], edges: [], refs: []};
  const call: Edge = {source: id, target: 'target', kind: 'calls'};
  const first = {...call, line: 4 + header, column: indent};
  const last = {...call, line: 18 + header + middle, column: 4 + indent};
  const ref: Bundle['refs'][number] = {fromNodeId: id, filePath, language, referenceName: 'π', referenceKind: 'calls',
    line: 16 + header + middle, column: 8 + indent};
  return {file, nodes: [node], edges: [last, call, first, {...last}], refs: [ref, {...ref}]};
}

async function verify(store: SpannerStore, b: Bundle) {
  const [node] = b.nodes;
  expect(await store.getNodeById('caller')).toMatchObject(node!);
  const streamed: Node[] = [];
  await store.streamNodesByFilePaths(['caller.ts'], rows => streamed.push(...rows));
  expect(streamed).toMatchObject(b.nodes);
  const sites = (edges: Edge[]) => edges.map(e => [e.line, e.column]);
  const expected = sites([b.edges[1]!, b.edges[2]!, b.edges[0]!]);
  expect(sites(await store.getOutgoingEdges('caller'))).toEqual(expected);
  expect(sites(await store.getIncomingEdges('target'))).toEqual(expected);
  const {nodes, edges} = await store.getEdgesAndNeighbors(['target'], 'incoming');
  expect(sites(edges)).toEqual(expected);
  expect(nodes.get('caller')).toMatchObject(node!);
  const refs = await store.getUnresolvedRefs();
  expect(refs).toMatchObject(b.refs);
  expect(new Set(refs.map(r => r.refId)).size).toBe(2);
  expect(await store.hasSearchShim()).toBe(true);
  expect((await store.searchNodes('caller'))[0]?.node).toMatchObject(node!);
}

async function patch(store: SpannerStore, to: Bundle, from?: Bundle) {
  const stats: PatchStats = {base: from ? 'journal' : 'remote', beforeRows: 0, afterRows: 0,
    upserts: 0, deletes: 0, auxiliary: 0, groups: 0, estimatedBytes: 0};
  expect(await store.patchBundles([to], [], undefined, {
    prior: from ? [from] : undefined, removed: [], bodyPaths: [], stats,
  })).toBe(true);
  return stats;
}

const integration = it.runIf(local && !!process.env.SPANNERCG_SPANNER_TEST_INSTANCE);
async function withStore(run: (store: SpannerStore, opts: Parameters<typeof SpannerStore.open>[0]) => Promise<void>) {
  vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
  vi.stubEnv('SPANNERCG_POSITION_MAPS', '1');
  const opts = {backend: 'cloud', instance: process.env.SPANNERCG_SPANNER_TEST_INSTANCE!,
    gcpProjectId: process.env.SPANNERCG_SPANNER_TEST_PROJECT,
    database: 'shared:pool-map-' + Date.now(), repoId: 'org/map'} as const;
  const store = await SpannerStore.create(opts);
  try { await run(store, opts); } finally { await store.close(); }
}

integration('reconstructs exact sites after composed shifts, reader restart, reversal and sibling insertion',
  () => withStore(async (store, opts) => {
    const base = fixture('caller'), moved = fixture('caller', 28, 2), split = fixture('caller', 28, 2, 7);
    await store.storeFileBundles([base, fixture('target')]);
    await verify(store, base);
    const shift = async (from: Bundle | undefined, to: Bundle) => {
      const stats = await patch(store, to, from);
      expect(stats).toMatchObject({upserts: 0, deletes: 0, relocations: 0, positionMaps: 1});
      await verify(store, to);
    };
    await shift(base, moved);
    // Restoring a complete incoming group must retain the mapped source's anchors.
    const incoming = await store.getIncomingEdgesForFiles(['target.ts']);
    expect(await store.insertEdges(incoming, {completeGroups: true})).toBe(3);
    await shift(moved, split);
    vi.stubEnv('SPANNERCG_STABLE_IDS', '0');
    vi.stubEnv('SPANNERCG_POSITION_MAPS', '0');
    const reader = SpannerStore.open(opts);
    try { await verify(reader, split); } finally { await reader.close(); }
    vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
    vi.stubEnv('SPANNERCG_POSITION_MAPS', '1');
    await shift(undefined, moved); // Force an authoritative read of the mapped prior rows.
    const added: Edge = {source: 'caller', sourceFilePath: 'caller.ts', target: 'target', kind: 'calls', line: 33, column: 3};
    for (let i = 0; i < 2; i++) await store.insertEdges([added]);
    expect((await store.getOutgoingEdges('caller')).map(e => [e.line, e.column]))
      .toEqual([[undefined, undefined], [32, 2], [33, 3], [46, 6]]);
    const appended = {...moved, edges: [...moved.edges, added]};
    const again = fixture('caller', 30, 3);
    again.edges.push({...added, line: 35, column: 4});
    expect(await patch(store, again, appended)).toMatchObject({upserts: 0, relocations: 0, positionMaps: 1});
    expect((await store.getIncomingEdges('target')).map(e => [e.line, e.column]))
      .toEqual([[undefined, undefined], [34, 3], [35, 4], [48, 7]]);
    await store.deleteFiles(['caller.ts']);
    expect(await store.getIncomingEdges('target')).toEqual([]);
    expect(await store.getUnresolvedRefs()).toEqual([]);
  }), 60000
);

integration('compacts a fragmented file and resumes map-only publication on the next shift',
  () => withStore(async store => {
    const dense = (stride: number, header: number) => {
      const b = fixture('caller', header, 0, 150 * stride);
      b.edges = [];
      b.refs = Array.from({length: 150}, (_, i) => ({...b.refs[0]!, line: header + 2 + stride * i}));
      return b;
    };
    const base = dense(1, 0), fragmented = dense(2, 0), moved = dense(2, 28);
    await store.storeFileBundles([base]);
    expect(await patch(store, fragmented, base)).toMatchObject({compactions: 1});
    expect(await store.getUnresolvedRefs()).toMatchObject(fragmented.refs);
    expect(await patch(store, moved, fragmented)).toMatchObject({positionMaps: 1, relocations: 0, upserts: 0});
    expect(await store.getUnresolvedRefs()).toMatchObject(moved.refs);
    expect(await store.getNodeById('caller')).toMatchObject(moved.nodes[0]!);
  }), 60000
);

integration('inserting repeated names keeps existing logical reference keys and exact duplicates',
  () => withStore(async store => {
    const base = fixture('caller');
    base.edges = [];
    const ref = base.refs[0]!;
    base.refs.unshift({...ref, line: 2, referenceName: 'other'});
    await store.storeFileBundles([base]);
    const ids = async () => (await store.getUnresolvedRefs()).map(r => r.refId);
    const original = await ids();
    const moved = fixture('caller', 0, 0, 3);
    moved.edges = [];
    moved.refs.unshift(base.refs[0]!, {...ref, line: 8});
    expect(await patch(store, moved, base)).toMatchObject({upserts: 1, deletes: 0, relocations: 0});
    expect(await ids()).toEqual(expect.arrayContaining(original));
    expect(await patch(store, base, moved)).toMatchObject({upserts: 0, deletes: 1, relocations: 0});
    expect(await ids()).toEqual(original);
    expect(await store.getUnresolvedRefs()).toMatchObject(base.refs);
  }), 60000
);

it('rejects invalid versions, ambiguous runs and malformed anchors', () => {
  const start = -(2 ** 40);
  for (const runs of [[[start, 2, 0], [start + 1, 2, 0]], [[-2, 1, 0]], [[start, 1, 0.1]]]) {
    expect(() => parseRuns(JSON.stringify({v: 1, runs}))).toThrow();
  }
  expect(() => parseRuns('{"v":2,"runs":[]}')).toThrow();
  expect(() => decode({line: start + 1}, [[start, 2, 0]], 'line', 'col')).toThrow();
});

integration('reads multiple shifted owners and both sides of a frontier with one query each',
  () => withStore(async (store, opts) => {
    const a = fixture('a'), b = fixture('b'), target = fixture('target');
    await store.storeFileBundles([a, b, target]);
    await patch(store, fixture('a', 20, 3), a);
    await patch(store, fixture('b', 80, 5), b);
    await patch(store, fixture('target', 12, 2), target);
    vi.stubEnv('SPANNERCG_POSITION_MAPS', '0');
    const reader = SpannerStore.open(opts);
    try {
      const run = vi.spyOn(reader['db'], 'run');
      const first = await reader.getIncomingEdges('target');
      expect(first.filter(e => e.line).map(e => [e.source, e.line, e.column])).toEqual([
        ['a', 24, 3], ['a', 38, 7], ['b', 84, 5], ['b', 98, 9],
      ]);
      expect(run).toHaveBeenCalledTimes(1);
      expect(await reader.getIncomingEdges('target')).toEqual(first);
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[1]![0]).not.toHaveProperty('sql', expect.stringContaining('position_map'));
      const frontier = await reader.getEdgesAndNeighbors(['a', 'b'], 'outgoing');
      expect(frontier.nodes.get('target')).toMatchObject({startLine: 13, startColumn: 2});
      expect(frontier.edges).toEqual(first);
      expect(run).toHaveBeenCalledTimes(3);
      expect((await reader.getUnresolvedRefs()).map(r => r.line).sort()).toEqual([36, 36, 96, 96]);
      expect(run).toHaveBeenCalledTimes(4);
    } finally { await reader.close(); }
  }), 60000
);

integration('falls back once on a legacy schema and rejects missing receipts on tagged rows',
  () => withStore(async (store, opts) => {
    await store.storeFileBundles([fixture('a'), fixture('target')]);
    const db = store['db'];
    await db.runTransactionAsync(async txn => {
      txn.deleteRows('pool_files', [[opts.repoId!, 'a.ts']]);
      await txn.commit();
    });
    await expect(store.getOutgoingEdges('a')).rejects.toThrow(/position map/i);
    await store.deleteFiles(['a.ts', 'target.ts']);
    vi.stubEnv('SPANNERCG_POSITION_MAPS', '0');
    await store.storeFileBundles([fixture('a'), fixture('target')]);
    const [drop] = await db.updateSchema('ALTER TABLE pool_files DROP COLUMN position_map');
    await drop.promise();
    const run = vi.spyOn(db, 'run');
    expect(await store.getOutgoingEdges('a')).toHaveLength(3);
    expect(await store.getIncomingEdges('target')).toHaveLength(3);
    expect(run).toHaveBeenCalledTimes(3);
  }), 60000
);
