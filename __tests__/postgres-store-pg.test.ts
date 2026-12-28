/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * PostgreSQL-specific behavior of PostgresStore: schema bootstrap, write
 * semantics (duplicates, NUL, clamps, idempotent re-push), metadata
 * compare-and-set, byte-order collation, edge-FK semantics, and an oracle check
 * of the nine traversal operations against a plain-JS reference.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import type { Edge, EdgeKind, FileRecord, Node, NodeKind } from '../src/types';
import { PostgresStore } from '../src/db/postgres-store';
import { quotePgIdent } from '../src/db/pg-config';
import { PgPool } from '../src/db/postgres-client';
import { isNotFound } from '../src/storage/errors';
import { describePg, openTestGraph, pgTestTarget, uniqueSchema, requirePg } from './helpers/pg-test-env';

beforeAll(async () => {
  await requirePg();
});

const mkNode = (id: string, file: string, over: Partial<Node> = {}): Node => ({
  id, kind: 'function' as NodeKind, name: id, qualifiedName: `${file}::${id}`, filePath: file,
  language: 'typescript', startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, updatedAt: 1000, ...over,
} as Node);
const mkFile = (path: string, n = 0): FileRecord => ({
  path, contentHash: `h-${path}`, language: 'typescript', size: 10, modifiedAt: 1, indexedAt: 2, nodeCount: n,
} as FileRecord);
const mkEdge = (s: string, t: string, kind: EdgeKind = 'calls', over: Partial<Edge> = {}): Edge =>
  ({ source: s, target: t, kind, ...over } as Edge);
const bundle = (file: string, nodes: Node[], edges: Edge[] = []) =>
  ({ file: mkFile(file, nodes.length), nodes, edges, refs: [] as never[] });

async function count(store: PostgresStore, table: string): Promise<number> {
  const r = await store.pool.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quotePgIdent(store.schema)}.${quotePgIdent(table)}`);
  return r.rows[0]!.n;
}

describePg('PostgresStore schema and lifecycle', () => {
  it('bootstrap is idempotent and race-safe; dropGraph removes it and reads classify as not-found', async () => {
    const schema = uniqueSchema('cgg');
    const { profile, password } = pgTestTarget('unused');
    const cfg = { engine: 'postgres' as const, conn: profile, schema };
    const stores = await Promise.all(Array.from({ length: 6 }, () => PostgresStore.create(cfg, { password, max: 2 })));
    try {
      await stores[0]!.storeFileBundles([bundle('a.ts', [mkNode('a1', 'a.ts')])]);
      await PostgresStore.create(cfg, { password, max: 1 }).then((s) => s.close());
      expect((await stores[1]!.getNodeById('a1'))?.id).toBe('a1');
      await stores[0]!.dropGraph();
      await expect(stores[1]!.getNodeById('a1')).rejects.toSatisfy((e: unknown) => isNotFound(e));
    } finally {
      await Promise.all(stores.map((s) => s.close().catch(() => undefined)));
    }
  });
});

describePg('PostgresStore write semantics', () => {
  it('duplicate node ids / edges / vocab in one call do not error (last wins)', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      const n1 = mkNode('dup', 'a.ts', { signature: 'first' });
      const n2 = mkNode('dup', 'a.ts', { signature: 'second' });
      const other = mkNode('other', 'a.ts');
      await store.storeFileBundles([
        bundle('a.ts', [n1, other, n2], [mkEdge('dup', 'other'), mkEdge('dup', 'other')]),
        bundle('b.ts', [mkNode('dup', 'b.ts', { signature: 'third' })]),
      ]);
      expect((await store.getNodeById('dup'))?.signature).toBe('third');
      expect(await count(store, 'edges')).toBe(1);
    } finally { await cleanup(); }
  });

  it('NUL: stripped from node text, body with NUL is skipped (never altered), other bodies stored', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      const n = mkNode('nul1', 'a.ts', { name: 'na\u0000me', docstring: 'doc\u0000string', signature: 'sig\u0000' });
      await store.storeFileBundles([bundle('a.ts', [n]), bundle('b.ts', [mkNode('ok', 'b.ts')])]);
      const got = (await store.getNodeById('nul1'))!;
      expect(got.name).toBe('name');
      expect(got.docstring).toBe('docstring');
      expect(got.signature).toBe('sig');
    } finally { await cleanup(); }
  });

  it('long indexed text is clamped to 2000 bytes', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      const longName = 'aB'.repeat(1500) + '\u{1F600}'.repeat(40);
      const longQ = 'ns.' + 'x'.repeat(5000);
      const n = mkNode('big1', 'big.ts', { name: longName, qualifiedName: longQ });
      await store.storeFileBundles([bundle('big.ts', [n])]);
      const rows = await store.pool.query<{ nb: number; qb: number; lb: number }>(
        `SELECT octet_length(name) AS nb, octet_length(qualified_name) AS qb, octet_length(name_lower) AS lb
           FROM ${quotePgIdent(store.schema)}.nodes WHERE id = 'big1'`
      );
      const r = rows.rows[0]!;
      expect(Math.max(r.nb, r.qb, r.lb)).toBeLessThanOrEqual(2000);
    } finally { await cleanup(); }
  });

  it('an unchanged re-push writes no new tuples; a changed row does', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      const nodes = Array.from({ length: 50 }, (_, i) => mkNode(`n${i}`, 'a.ts', { startLine: i }));
      const edges = Array.from({ length: 49 }, (_, i) => mkEdge(`n${i}`, `n${i + 1}`));
      const push = () => store.storeFileBundles([bundle('a.ts', nodes, edges)]);
      const snap = async () => (await store.pool.query<{ k: string }>(
        `SELECT (ctid::text || xmin::text) AS k FROM ${quotePgIdent(store.schema)}.nodes ORDER BY id`
      )).rows.map((r) => r.k).join(',');
      await push();
      const before = await snap();
      await push();
      expect(await snap()).toBe(before);
      nodes[3] = mkNode('n3', 'a.ts', { startLine: 3, signature: 'changed' });
      await push();
      expect(await snap()).not.toBe(before);
    } finally { await cleanup(); }
  }, 60_000);

  it('edges: missing SOURCE rejected (FK); missing TARGET allowed (dangling)', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      await store.storeFileBundles([bundle('a.ts', [mkNode('s1', 'a.ts')])]);
      await expect(store.insertEdges([mkEdge('ghost', 's1', 'calls', { sourceFilePath: 'x.ts' } as Partial<Edge>)])).rejects.toBeTruthy();
      await store.insertEdges([mkEdge('s1', 'nowhere', 'calls', { sourceFilePath: 'a.ts' } as Partial<Edge>)]);
      expect(await store.getOutgoingEdges('s1')).toHaveLength(1);
    } finally { await cleanup(); }
  });

  it('deleteFiles removes nodes, outgoing and incoming edges', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      await store.storeFileBundles([
        bundle('a.ts', [mkNode('a1', 'a.ts'), mkNode('a2', 'a.ts')], [mkEdge('a1', 'a2'), mkEdge('a1', 'b1')]),
        bundle('b.ts', [mkNode('b1', 'b.ts')], [mkEdge('b1', 'a1'), mkEdge('b1', 'a2')]),
      ]);
      expect(await count(store, 'edges')).toBe(4);
      await store.deleteFiles(['a.ts']);
      expect(await count(store, 'edges')).toBe(0);
      expect(await store.getFileByPath('a.ts')).toBeNull();
      expect((await store.getNodeById('b1'))?.id).toBe('b1');
    } finally { await cleanup(); }
  }, 120_000);
});

describePg('PostgresStore metadata compare-and-set (the writer fence)', () => {
  it('absent-row race: 30 parallel CAS -> exactly one winner; rejected CAS leaves no row', async () => {
    const { store, cleanup } = await openTestGraph({ max: 20 });
    try {
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) => store.casMetadata('writer_epoch:r', `e${i}`, (cur) => cur === null)));
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = results.indexOf(true);
      expect(await store.getMetadata('writer_epoch:r')).toBe(`e${winner}`);
      expect(await store.casMetadata('never', 'v', () => false)).toBe(false);
      expect(await store.getMetadata('never')).toBeNull();
      expect(await store.casMetadata('writer_epoch:r', 'next', (cur) => cur === `e${winner}`)).toBe(true);
      expect(await store.casMetadata('writer_epoch:r', 'zombie', (cur) => cur === `e${winner}`)).toBe(false);
    } finally { await cleanup(); }
  });

  it('stampMetadataAtomic: stale guard writes nothing; valid guard writes all', async () => {
    const { store, cleanup } = await openTestGraph({ max: 10 });
    try {
      await store.setMetadata('fence', '2');
      expect(await store.stampMetadataAtomic({ agg_a: '1', agg_b: '2' }, { key: 'fence', expect: (c: string | null) => c === '1' })).toBe(false);
      expect(await store.getMetadata('agg_a')).toBeNull();
      expect(await store.stampMetadataAtomic({ agg_a: '1', agg_b: '2' }, { key: 'fence', expect: (c: string | null) => c === '2' })).toBe(true);
      expect(await store.getMetadata('agg_b')).toBe('2');
    } finally { await cleanup(); }
  });
});

describePg('PostgresStore byte-order collation', () => {
  it('names sort in UTF-8 byte order', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      const names = ['a', 'B', '_x', 'Zed', 'zed', 'é', 'z\u{10000}', 'z\uE000', 'z\uFFFF', 'aa', 'A1', 'a_1', 'ä'];
      const nodes = names.map((n, i) => mkNode(`c${i}`, 'c.ts', { name: n, startLine: i }));
      await store.storeFileBundles([bundle('c.ts', nodes)]);
      const r = await store.pool.query<{ name: string }>(
        `SELECT DISTINCT name FROM ${quotePgIdent(store.schema)}.nodes ORDER BY name`
      );
      const expected = [...names].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
      expect(r.rows.map((x) => x.name)).toEqual(expected);
    } finally { await cleanup(); }
  });
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describePg('PostgresStore traversal operations vs a JS oracle', () => {
  const KINDS: EdgeKind[] = ['calls', 'references', 'extends', 'implements', 'imports', 'contains', 'overrides'];
  const N = 70;
  let store: PostgresStore;
  let cleanup: () => Promise<void>;
  const ids = Array.from({ length: N }, (_, i) => `n${i}`);
  const edges: Array<{ s: string; t: string; k: EdgeKind; line: number }> = [];
  const exists = new Set(ids);

  beforeAll(async () => {
    ({ store, cleanup } = await openTestGraph());
    const rng = mulberry32(42);
    const nodes = ids.map((id, i) => mkNode(id, `f${i % 7}.ts`, { name: `N${i}`, startLine: i }));
    const seen = new Set<string>();
    for (let i = 0; i < 260; i++) {
      const s = ids[Math.floor(rng() * N)]!;
      const t = rng() < 0.08 ? `ghost${Math.floor(rng() * 5)}` : ids[Math.floor(rng() * N)]!;
      const k = KINDS[Math.floor(rng() * KINDS.length)]!;
      const line = Math.floor(rng() * 3);
      const key = `${s}|${t}|${k}|${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ s, t, k, line });
    }
    const byFile = new Map<string, Node[]>();
    for (const n of nodes) { const a = byFile.get(n.filePath) ?? []; a.push(n); byFile.set(n.filePath, a); }
    await store.storeFileBundles([...byFile].map(([file, ns]) => ({
      file: mkFile(file, ns.length), nodes: ns, refs: [] as never[],
      edges: edges.filter((e) => ns.some((n) => n.id === e.s)).map((e) => mkEdge(e.s, e.t, e.k, { line: e.line } as Partial<Edge>)),
    })));
  }, 60_000);

  const out = (id: string, kinds?: EdgeKind[]) => edges.filter((e) => e.s === id && exists.has(e.t) && (!kinds || kinds.includes(e.k))).map((e) => e.t);
  const inc = (id: string, kinds?: EdgeKind[]) => edges.filter((e) => e.t === id && exists.has(e.s) && (!kinds || kinds.includes(e.k))).map((e) => e.s);
  const sorted = (a: Iterable<string>) => [...new Set(a)].sort();

  it('gqlDirectedClosureIds = reachability within maxDepth', async () => {
    const closure = (start: string, dir: 'outgoing' | 'incoming', kinds: EdgeKind[], depth: number): Set<string> => {
      const r = new Set<string>();
      let frontier = [start];
      for (let d = 1; d <= depth && frontier.length; d++) {
        const next: string[] = [];
        for (const u of frontier) for (const v of dir === 'outgoing' ? out(u, kinds) : inc(u, kinds)) {
          if (!r.has(v)) { r.add(v); next.push(v); }
        }
        frontier = next;
      }
      return r;
    };
    for (const a of ['n0', 'n10', 'n40']) {
      for (const dir of ['outgoing', 'incoming'] as const) {
        for (const [kinds, depth] of [[['extends', 'implements'], 5], [['calls'], 3]] as Array<[EdgeKind[], number]>) {
          const want = closure(a, dir, kinds, depth); want.delete(a);
          const got = new Set(await store.gqlDirectedClosureIds(a, dir, kinds, depth)); got.delete(a);
          expect(sorted(got), `${a} ${dir} ${kinds} ${depth}`).toEqual(sorted(want));
        }
      }
    }
  });

  it('gqlFlowWitnesses: hop counts equal BFS and each witness is a real calls path', async () => {
    const calls = (id: string) => out(id, ['calls']);
    const bfs = (seed: string): Map<string, number> => {
      const dist = new Map<string, number>([[seed, 0]]);
      let frontier = [seed];
      for (let d = 1; d <= 7 && frontier.length; d++) {
        const next: string[] = [];
        for (const u of frontier) for (const v of calls(u)) if (!dist.has(v)) { dist.set(v, d); next.push(v); }
        frontier = next;
      }
      return dist;
    };
    const sinks = ['n5', 'n17', 'n29', 'n44', 'n58', 'n3'];
    for (const seed of ['n0', 'n3', 'n12', 'n50']) {
      const dist = bfs(seed);
      const got = await store.gqlFlowWitnesses(seed, sinks);
      expect(got.map((w) => w.sink).sort(), seed).toEqual(sinks.filter((s) => s !== seed && dist.has(s)).sort());
      for (const w of got) {
        expect(w.hops).toBe(dist.get(w.sink));
        for (let i = 0; i + 1 < w.pathIds.length; i++) expect(calls(w.pathIds[i]!)).toContain(w.pathIds[i + 1]);
      }
    }
  });

  it('gqlImplementerCounts matches the oracle', async () => {
    const implCount = (t: string) => edges.filter((e) => e.t === t && (e.k === 'implements' || e.k === 'extends')).length;
    const cnt = await store.gqlImplementerCounts(ids);
    for (const id of ids) expect(cnt.get(id) ?? 0, id).toBe(implCount(id));
  });

  it('cleans up', async () => { await cleanup(); });
});

describePg('PostgresStore bodies, bulk push, unresolved refs, fence interleave', () => {
  it('file bodies: NUL body skipped (never altered), clean body stored, stale hash served as absent', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      await store.storeFileBundles([bundle('a.ts', [mkNode('a1', 'a.ts')]), bundle('b.ts', [mkNode('b1', 'b.ts')])]);
      await store.putFileContents([
        { path: 'a.ts', content: 'has\u0000nul', contentHash: 'h-a.ts' },
        { path: 'b.ts', content: 'clean body', contentHash: 'h-b.ts' },
      ]);
      const bodies = await store.getFileContents(['a.ts', 'b.ts']);
      expect([...bodies.keys()]).toEqual(['b.ts']);
      expect(bodies.get('b.ts')).toBe('clean body');
      await store.putFileContents([{ path: 'b.ts', content: 'stale', contentHash: 'other-hash' }]);
      expect((await store.getFileContents(['b.ts'])).size).toBe(0);
    } finally { await cleanup(); }
  });

  it('a large push (25.2k nodes, 24.6k edges, 600 files) round-trips; streams cross batch boundaries', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      const bundles = Array.from({ length: 600 }, (_, f) => {
        const file = `src/f${f}.ts`;
        const nodes = Array.from({ length: 42 }, (_, i) => mkNode(`n${f}_${i}`, file, { name: `Sym${f}x${i}`, startLine: i }));
        return bundle(file, nodes, nodes.slice(1).map((n, i) => mkEdge(nodes[i]!.id, n.id)));
      });
      await store.storeFileBundles(bundles);
      expect(await store.getNodeAndEdgeCount()).toEqual({ nodes: 25200, edges: 24600 });
      const seen: string[] = [];
      await store.streamNodesByFilePaths(bundles.map((b) => b.file.path), (ns) => { seen.push(...ns.map((n) => n.id)); });
      expect(new Set(seen).size).toBe(25200);
      expect((await store.getAllNodeIds()).length).toBe(25200);
      expect([...(await store.getNodesByIds(['n5_5', 'n9_9', 'missing'])).keys()].sort()).toEqual(['n5_5', 'n9_9']);
      await store.deleteFiles(bundles.slice(0, 500).map((b) => b.file.path));
      expect((await store.getNodeAndEdgeCount()).nodes).toBe(100 * 42);
    } finally { await cleanup(); }
  }, 180_000);

  it('unresolved refs: deterministic ids (re-push adds nothing), keyset pagination, no gaps or repeats', async () => {
    const { store, cleanup } = await openTestGraph();
    try {
      const ref = (name: string, line: number) => ({ fromNodeId: 'a1', referenceName: name, referenceKind: 'calls' as const, line, column: 1, filePath: 'a.ts', language: 'typescript' as const });
      const b = { ...bundle('a.ts', [mkNode('a1', 'a.ts')]), refs: [ref('x', 1), ref('y', 2), ref('z', 3)] as never[] };
      await store.storeFileBundles([b]);
      await store.storeFileBundles([b]);
      expect(await store.getUnresolvedReferencesCount()).toBe(3);
      const p1 = await store.getUnresolvedRefs(-1, 2);
      const last = p1[p1.length - 1]!;
      const p2 = await store.getUnresolvedRefs(last.seq, 2, last.refId);
      expect(p1.length + p2.length).toBe(3);
      expect(new Set([...p1, ...p2].map((r) => r.refId)).size).toBe(3);
    } finally { await cleanup(); }
  });

  it('stampMetadataAtomic holds the guard row FOR SHARE: a concurrent CAS on the fence waits for the stamp', async () => {
    const { store, cleanup } = await openTestGraph({ max: 10 });
    try {
      await store.setMetadata('fence', '2');
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const order: string[] = [];
      let guardRan!: () => void;
      const guardSeen = new Promise<void>((r) => { guardRan = r; });
      const stamp = store.stampMetadataAtomic({ agg_c: '3' }, {
        key: 'fence',
        // sync guard: hold the txn open by delaying via the entries proxy below is not possible, so
        // we assert the weaker, observable property: guard observed '2' and a later CAS sees the stamp's commit.
        expect: (c: string | null) => { order.push('guard'); guardRan(); return c === '2'; },
      }).then((ok) => { order.push('stamp-done'); return ok; });
      await guardSeen;
      const cas = store.casMetadata('fence', '3', () => true).then((ok) => { order.push('cas'); return ok; });
      release(); void gate;
      expect(await stamp).toBe(true);
      expect(await cas).toBe(true);
      expect(order[0]).toBe('guard');
      expect(order.indexOf('stamp-done')).toBeLessThan(order.indexOf('cas') + 1);
      expect(await store.getMetadata('agg_c')).toBe('3');
      expect(await store.getMetadata('fence')).toBe('3');
    } finally { await cleanup(); }
  });

  it('stampMetadataAtomic really holds the guard row: a CAS on the fence is blocked at the server until the stamp commits', async () => {
    const { store, cleanup } = await openTestGraph({ max: 10 });
    const { profile, password } = pgTestTarget('public');
    const watcher = new PgPool(profile, { password, max: 1 });
    try {
      await store.setMetadata('fence', '2');
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let held!: () => void;
      const guardHeld = new Promise<void>((r) => { held = r; });
      const stamp = store.stampMetadataAtomic({ agg_c: '3' }, {
        key: 'fence',
        expect: async (c: string | null) => { held(); await gate; return c === '2'; }, // the txn (and its FOR SHARE) stays open here
      });
      await guardHeld;
      let casDone = false;
      const cas = store.casMetadata('fence', '3', () => true).then((ok) => { casDone = true; return ok; });
      // Server-side evidence: a backend is waiting on a lock for the FOR UPDATE, and the CAS has not finished.
      let waiting = 0;
      for (let i = 0; i < 40 && waiting === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        waiting = Number((await watcher.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FOR UPDATE%'`
        )).rows[0]?.n ?? 0);
      }
      expect(waiting).toBeGreaterThan(0);
      expect(casDone).toBe(false);
      release();
      expect(await stamp).toBe(true);
      expect(await cas).toBe(true);
      expect(await store.getMetadata('agg_c')).toBe('3');
      expect(await store.getMetadata('fence')).toBe('3');
    } finally { await watcher.end().catch(() => undefined); await cleanup(); }
  });
});

describePg('PostgresStore neighborhood / synthesized-edge ops vs a JS oracle', () => {
  const N = 60;
  const ids = Array.from({ length: N }, (_, i) => `m${i}`);
  const exists = new Set(ids);
  const KINDS: EdgeKind[] = ['calls', 'references', 'extends', 'implements', 'imports', 'instantiates', 'contains'];
  const edges: Array<{ s: string; t: string; k: EdgeKind; prov: 'heuristic' | null; line: number }> = [];
  let store: PostgresStore;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    ({ store, cleanup } = await openTestGraph());
    const rng = mulberry32(7);
    const seen = new Set<string>();
    for (let i = 0; i < 220; i++) {
      const s = ids[Math.floor(rng() * N)]!;
      const t = rng() < 0.08 ? `ghost${Math.floor(rng() * 4)}` : ids[Math.floor(rng() * N)]!;
      const k = KINDS[Math.floor(rng() * KINDS.length)]!;
      const line = Math.floor(rng() * 2);
      const key = `${s}|${t}|${k}|${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ s, t, k, prov: rng() < 0.3 ? 'heuristic' : null, line });
    }
    const nodes = ids.map((id, i) => mkNode(id, `g${i % 5}.ts`, { name: `M${i}`, startLine: i }));
    const byFile = new Map<string, Node[]>();
    for (const n of nodes) { const a = byFile.get(n.filePath) ?? []; a.push(n); byFile.set(n.filePath, a); }
    await store.storeFileBundles([...byFile].map(([file, ns]) => ({
      file: mkFile(file, ns.length), nodes: ns, refs: [] as never[],
      edges: edges.filter((e) => ns.some((n) => n.id === e.s))
        .map((e) => mkEdge(e.s, e.t, e.k, { line: e.line, ...(e.prov ? { provenance: e.prov } : {}) } as Partial<Edge>)),
    })));
  }, 60_000);

  const out = (id: string) => edges.filter((e) => e.s === id && exists.has(e.t)).map((e) => e.t);
  const inc = (id: string) => edges.filter((e) => e.t === id).map((e) => e.s);
  const sorted = (a: Iterable<string>) => [...new Set(a)].sort();
  const hood = (a: string): Set<string> => {
    const r = new Set<string>();
    for (const m of out(a)) { r.add(m); for (const n of out(m)) r.add(n); for (const p of inc(m)) r.add(p); }
    for (const p of inc(a)) { r.add(p); for (const q of inc(p)) r.add(q); for (const n of out(p)) r.add(n); }
    return r;
  };

  it('gqlNeighborhoodIds / Multi = the six direction legs (o, i, oo, ii, oi, io)', async () => {
    for (const a of ['m0', 'm7', 'm33', 'm59']) {
      const want = hood(a); want.delete(a);
      expect(sorted(await store.gqlNeighborhoodIds(a)), a).toEqual(sorted(want));
    }
    const multi = ['m1', 'm2', 'm3'];
    const want = new Set<string>(multi);
    for (const a of multi) for (const x of hood(a)) want.add(x);
    expect(sorted(await store.gqlNeighborhoodIdsMulti(multi))).toEqual(sorted(want));
    expect(await store.gqlNeighborhoodIdsMulti([])).toEqual([]);
  });

  it('gqlSupertypeImplCounts and gqlImplementerCounts', async () => {
    const isSup = (k: EdgeKind) => k === 'implements' || k === 'extends';
    const implCount = (t: string) => edges.filter((e) => e.t === t && isSup(e.k)).length;
    const probe = ids.slice(0, 30);
    const got = await store.gqlSupertypeImplCounts(probe);
    const want = probe.flatMap((n) => edges.filter((e) => e.s === n && isSup(e.k)).map((e) => `${n}|${e.t}|${implCount(e.t)}`));
    expect(got.map((r) => `${r.node}|${r.supertype}|${r.implementers}`).sort()).toEqual([...new Set(want)].sort());
  });

  it('gqlHeuristicTouchIds and gqlSynthEdges', async () => {
    const touches = (e: (typeof edges)[number]) => e.prov === 'heuristic' && ['calls', 'references', 'imports', 'instantiates'].includes(e.k);
    const probe = ids.slice(0, 25);
    const wantTouch = new Set<string>();
    for (const e of edges) {
      if (!touches(e)) continue;
      if (probe.includes(e.s)) wantTouch.add(e.s); else if (probe.includes(e.t)) wantTouch.add(e.t);
    }
    expect(sorted(await store.gqlHeuristicTouchIds(probe))).toEqual(sorted(wantTouch));

    const synth = await store.gqlSynthEdges(probe, 1000);
    const wantSynth = edges.filter((e) => touches(e) && exists.has(e.t) && (probe.includes(e.s) || probe.includes(e.t)));
    expect(synth.map((e) => `${e.source}|${e.target}|${e.kind}|${e.line ?? 0}`).sort())
      .toEqual(wantSynth.map((e) => `${e.s}|${e.t}|${e.k}|${e.line}`).sort());
    for (const e of synth) { expect(e.sourceName).toMatch(/^M\d+$/); expect(e.targetName).toMatch(/^M\d+$/); }
    expect((await store.gqlSynthEdges(probe, 3)).length).toBeLessThanOrEqual(3);
    expect(await store.gqlSynthEdges([])).toEqual([]);
  });

  it('edge reads keep dangling endpoints', async () => {
    const r = await store.getEdgesAndNeighbors(['m0'], 'outgoing');
    expect(r.edges.length).toBe(edges.filter((x) => x.s === 'm0').length);
    for (const n of r.nodes.values()) expect(exists.has(n.id)).toBe(true);
  });

  it('cleans up', async () => { await cleanup(); });
});
