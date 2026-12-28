/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Directed-closure traversal on PostgreSQL: the recursive-CTE result equals a JS oracle on a
 * seeded random graph with cycles and dangling targets, and when the single statement is
 * cancelled by `statement_timeout` (a dense hub) the store degrades to level-batched BFS and
 * still returns the same set instead of throwing. The visited cap bounds the degraded path.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgresStore } from '../src/db/postgres-store';
import { describePg, openTestGraph, requirePg } from './helpers/pg-test-env';
import type { Edge, EdgeKind, Node } from '../src/types';

const N = 1500;
const OUT = 8;
const KINDS: EdgeKind[] = ['calls', 'imports', 'extends'];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

describePg('directed closure: recursive CTE, timeout fallback, visited cap', () => {
  let store: PostgresStore;
  let cleanup: () => Promise<void>;
  const ids: string[] = [];
  const edges: Edge[] = [];

  beforeAll(async () => {
    await requirePg();
    const t = await openTestGraph();
    store = t.store;
    cleanup = t.cleanup;
    const r = rng(99);
    const nodes: Node[] = [];
    for (let i = 0; i < N; i++) {
      const id = `n${String(i).padStart(5, '0')}`;
      ids.push(id);
      nodes.push({ id, kind: 'function', name: `f${i}`, qualifiedName: `x::f${i}`, filePath: `f${Math.floor(i / 300)}.ts`, language: 'typescript', startLine: i, endLine: i + 1, startColumn: 0, endColumn: 1, updatedAt: 1 } as Node);
    }
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < OUT; k++) {
        const dangling = r() < 0.03;
        edges.push({ source: ids[i]!, target: dangling ? `gone${Math.floor(r() * 50)}` : ids[Math.floor(r() * N)]!, kind: KINDS[Math.floor(r() * KINDS.length)]!, line: k + 1, column: 0 } as Edge);
      }
    }
    // A hub that fans out to everything, so one statement over it is genuinely heavy.
    for (let i = 1; i < N; i++) edges.push({ source: ids[0]!, target: ids[i]!, kind: 'calls', line: 100 + i, column: 0 } as Edge);
    const files = new Map<string, { nodes: Node[]; edges: Edge[] }>();
    for (const n of nodes) (files.get(n.filePath) ?? files.set(n.filePath, { nodes: [], edges: [] }).get(n.filePath)!).nodes.push(n);
    const fileOf = new Map(nodes.map((n) => [n.id, n.filePath]));
    for (const e of edges) files.get(fileOf.get(e.source)!)!.edges.push(e);
    await store.storeFileBundles([...files].map(([path, v]) => ({
      file: { path, contentHash: `h-${path}`, language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: v.nodes.length } as never,
      nodes: v.nodes, edges: v.edges, refs: [] as never[],
    })));
  });

  afterAll(async () => { await cleanup?.(); });

  const nodeSet = new Set<string>();
  const oracle = (anchor: string, dir: 'outgoing' | 'incoming', kinds: EdgeKind[], maxDepth: number): string[] => {
    if (nodeSet.size === 0) ids.forEach((i) => nodeSet.add(i));
    if (!nodeSet.has(anchor)) return [];
    const adj = new Map<string, string[]>();
    for (const e of edges) {
      if (!kinds.includes(e.kind)) continue;
      const [from, to] = dir === 'outgoing' ? [e.source, e.target] : [e.target, e.source];
      if (!nodeSet.has(to)) continue; // reached endpoints must be nodes
      (adj.get(from) ?? adj.set(from, []).get(from)!).push(to);
    }
    const reached = new Set<string>();
    const expanded = new Set<string>([anchor]);
    let frontier = [anchor];
    for (let d = 1; d <= maxDepth && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const f of frontier) for (const t of adj.get(f) ?? []) {
        reached.add(t);
        if (!expanded.has(t)) { expanded.add(t); next.push(t); }
      }
      frontier = next;
    }
    return [...reached].sort();
  };

  const CASES: Array<[number, 'outgoing' | 'incoming', EdgeKind[], number]> = [
    [5, 'outgoing', ['calls'], 3], [5, 'incoming', ['calls'], 3], [17, 'outgoing', ['calls', 'imports'], 5],
    [17, 'incoming', ['extends'], 6], [400, 'outgoing', KINDS, 4], [1200, 'incoming', KINDS, 2], [0, 'outgoing', ['calls'], 2],
    [900, 'outgoing', ['imports'], 7],
  ];

  it('recursive CTE equals the oracle (cycles, dangling targets, both directions, kind filters, depth bounds)', async () => {
    for (const [i, dir, kinds, depth] of CASES) {
      const got = (await store.gqlDirectedClosureIds(ids[i]!, dir, kinds, depth)).sort();
      expect(got, `${ids[i]} ${dir} ${kinds} d${depth}`).toEqual(oracle(ids[i]!, dir, kinds, depth));
    }
    expect(store.closureFallbacks).toBe(0);
    expect(await store.gqlDirectedClosureIds('does-not-exist', 'outgoing', ['calls'], 3)).toEqual([]);
    expect(await store.gqlDirectedClosureIds(ids[3]!, 'outgoing', [], 3)).toEqual([]);
    expect(await store.gqlDirectedClosureIds(ids[3]!, 'outgoing', ['calls'], 0)).toEqual([]);
  });

  it('level-batched BFS (the degraded path) equals the same oracle', async () => {
    const bfs = (store as unknown as { closureBfs(id: string, out: boolean, k: EdgeKind[], d: number): Promise<string[]> }).closureBfs.bind(store);
    for (const [i, dir, kinds, depth] of CASES) {
      expect((await bfs(ids[i]!, dir === 'outgoing', kinds, depth)).sort(), `${ids[i]} ${dir} ${kinds} d${depth}`)
        .toEqual(oracle(ids[i]!, dir, kinds, depth));
    }
    expect(await bfs('does-not-exist', true, ['calls'], 3)).toEqual([]);
  });

  it('a dense hub that exceeds the statement timeout degrades to BFS and still answers', async () => {
    const prev = process.env.SPANNERCG_PG_GQL_TIMEOUT_MS;
    process.env.SPANNERCG_PG_GQL_TIMEOUT_MS = '1';
    try {
      const before = store.closureFallbacks;
      const got = (await store.gqlDirectedClosureIds(ids[0]!, 'outgoing', KINDS, 6)).sort();
      expect(store.closureFallbacks).toBe(before + 1);
      expect(got).toEqual(oracle(ids[0]!, 'outgoing', KINDS, 6));
    } finally {
      if (prev === undefined) delete process.env.SPANNERCG_PG_GQL_TIMEOUT_MS; else process.env.SPANNERCG_PG_GQL_TIMEOUT_MS = prev;
    }
  });

  it('the visited cap bounds the degraded path: a subset of the full answer, no error', async () => {
    const prev = process.env.SPANNERCG_PG_FLOW_MAX_VISITED;
    process.env.SPANNERCG_PG_FLOW_MAX_VISITED = '50';
    try {
      const bfs = (store as unknown as { closureBfs(id: string, out: boolean, k: EdgeKind[], d: number): Promise<string[]> }).closureBfs.bind(store);
      const full = new Set(oracle(ids[17]!, 'outgoing', KINDS, 7));
      const part = await bfs(ids[17]!, true, KINDS, 7);
      expect(part.length).toBeGreaterThan(0);
      expect(part.length).toBeLessThan(full.size);
      for (const id of part) expect(full.has(id)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.SPANNERCG_PG_FLOW_MAX_VISITED; else process.env.SPANNERCG_PG_FLOW_MAX_VISITED = prev;
    }
  });

  it('an error that is not a timeout is not swallowed', async () => {
    const broken = new PostgresStore(store.pool, 'schema_that_does_not_exist');
    await expect(broken.gqlDirectedClosureIds('x', 'outgoing', ['calls'], 2)).rejects.toThrow();
  });
});
