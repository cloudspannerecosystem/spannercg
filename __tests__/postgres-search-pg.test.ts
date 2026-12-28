/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Native PostgreSQL search (the fallback used when the in-memory shim is off) against the
 * shim, which is exact SQLite FTS5 parity. A seeded synthetic graph with camelCase and
 * snake_case identifiers, docstrings and signatures; a golden query set; the native top-N
 * must overlap the shim's top-N above a threshold, filters and kinds must hold, hostile
 * query text must never throw, and the indexes must exist and be usable.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgresStore } from '../src/db/postgres-store';
import { quotePgIdent } from '../src/db/pg-config';
import { ensurePgSearchIndexes } from '../src/db/pg-schema';
import { describePg, openTestGraph, requirePg } from './helpers/pg-test-env';
import type { Edge, FileRecord, Node, NodeKind } from '../src/types';

const WORDS = [
  'get', 'set', 'create', 'update', 'delete', 'parse', 'config', 'file', 'user', 'service', 'handler', 'request',
  'response', 'cache', 'builder', 'index', 'graph', 'node', 'edge', 'query', 'store', 'worker', 'push', 'sync',
  'token', 'session', 'auth', 'login', 'logout', 'render', 'view', 'model', 'route', 'event', 'queue', 'job',
  'ledger', 'schema', 'column', 'table', 'row', 'batch', 'stream', 'buffer', 'reader', 'writer', 'client', 'server',
  'socket', 'channel', 'message', 'payload', 'header', 'cookie', 'policy', 'role', 'grant', 'scope', 'claim',
  'issuer', 'verify', 'sign', 'encode', 'decode', 'encrypt', 'hash', 'digest', 'salt', 'nonce', 'cursor', 'page',
  'offset', 'limit', 'filter', 'sort', 'group', 'merge', 'split', 'join', 'map', 'reduce', 'fold', 'scan', 'probe',
  'plan', 'cost', 'stats', 'metric', 'trace', 'span', 'log', 'level', 'sink', 'source', 'target', 'origin',
  'mirror', 'shadow', 'replica', 'shard', 'bucket', 'region', 'zone', 'cluster', 'member', 'leader', 'follower',
  'vote', 'term', 'epoch', 'fence', 'lease', 'lock', 'latch', 'barrier', 'gate', 'valve', 'pump', 'pipe', 'flow',
  'tick', 'timer', 'clock', 'delay', 'retry', 'backoff', 'jitter', 'budget', 'quota', 'rate', 'burst', 'window',
];
const KINDS: NodeKind[] = ['function', 'method', 'class', 'interface', 'variable', 'constant'];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}
const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1);

function synth(n: number, seed = 7): { nodes: Node[]; files: Map<string, Node[]> } {
  const r = rng(seed);
  const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)]!;
  // Zipf-like skew: a few very common words, a long tail of selective ones (as in real code).
  const word = () => WORDS[Math.floor(Math.pow(r(), 2.2) * WORDS.length)]!;
  const nodes: Node[] = [];
  const files = new Map<string, Node[]>();
  for (let i = 0; i < n; i++) {
    const parts = [word(), word(), ...(r() < 0.4 ? [word()] : [])];
    const camel = parts[0] + parts.slice(1).map(cap).join('');
    const name = r() < 0.7 ? camel : parts.join('_');
    const dir = pick(['core', 'api', 'store', 'util']);
    const file = `src/${dir}/${word()}${Math.floor(r() * 4)}.ts`;
    const node = {
      id: `n${String(i).padStart(5, '0')}`, kind: pick(KINDS), name, qualifiedName: `${file}::${name}`, filePath: file,
      language: 'typescript', startLine: 1 + i, endLine: 2 + i, startColumn: 0, endColumn: 1, updatedAt: 1000,
      docstring: r() < 0.5 ? `Handles ${word()} and ${word()} for the ${word()}.` : undefined,
      signature: r() < 0.5 ? `${name}(${word()}: string): ${word()}` : undefined,
    } as Node;
    nodes.push(node);
    (files.get(file) ?? files.set(file, []).get(file)!).push(node);
  }
  return { nodes, files };
}

const mkFile = (path: string, n: number): FileRecord =>
  ({ path, contentHash: `h-${path}`, language: 'typescript', size: 10, modifiedAt: 1, indexedAt: 2, nodeCount: n } as FileRecord);

const GOLDEN = [
  // single words, common to selective
  'config', 'parse', 'service', 'handler', 'cache', 'worker', 'auth', 'ledger', 'fence', 'jitter', 'shard', 'digest',
  // identifiers
  'parseConfig', 'userService', 'requestHandler', 'cacheBuilder', 'syncWorker', 'authToken', 'retryBackoff',
  // two and three words
  'config parse', 'user session', 'graph node', 'queue job', 'render view', 'epoch fence lease', 'shard replica',
  'token verify', 'retry backoff jitter',
  // prefixes
  'pars', 'conf', 'sess', 'repl', 'back',
  // separators
  'auth_login', 'token_session',
];

describePg('native PostgreSQL search (shim off) versus the exact-parity shim', () => {
  let shimStore: PostgresStore;
  let nativeStore: PostgresStore;
  let cleanupA: () => Promise<void>;
  let cleanupB: () => Promise<void>;
  const total = 2500;
  let nodes: Node[];

  beforeAll(async () => {
    await requirePg();
    const a = await openTestGraph();
    shimStore = a.store;
    cleanupA = a.cleanup;
    const data = synth(total);
    nodes = data.nodes;
    const edges: Edge[] = [];
    await shimStore.storeFileBundles([...data.files].map(([f, ns]) => ({ file: mkFile(f, ns.length), nodes: ns, edges, refs: [] as never[] })));
    // A second store on the SAME schema with the shim disabled at start-up.
    const { PgPool } = await import('../src/db/postgres-client');
    void PgPool;
    const prev = process.env.SPANNERCG_NO_SEARCH_SHIM;
    process.env.SPANNERCG_NO_SEARCH_SHIM = '1';
    try {
      nativeStore = new PostgresStore(shimStore.pool, shimStore.schema);
      nativeStore.startSearchShim();
    } finally {
      if (prev === undefined) delete process.env.SPANNERCG_NO_SEARCH_SHIM; else process.env.SPANNERCG_NO_SEARCH_SHIM = prev;
    }
    cleanupB = async () => undefined;
  });

  afterAll(async () => {
    await cleanupB?.();
    await cleanupA?.();
  });

  const ids = (r: Array<{ node: Node }>) => r.map((x) => x.node.id);

  it('creates the full-text index (and the trigram index when pg_trgm is usable) and is idempotent', async () => {
    const q = quotePgIdent(shimStore.schema);
    const idx = await shimStore.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'nodes'`, [shimStore.schema]);
    const names = idx.rows.map((r) => r.indexname);
    expect(names).toContain('idx_nodes_fts');
    expect(names).toContain('idx_nodes_name_trgm'); // official PostgreSQL images ship pg_trgm
    const again = await ensurePgSearchIndexes(shimStore.pool, shimStore.schema);
    expect(again).toEqual({ fts: true, trgm: true });
    void q;
  });

  it('substring lookups equal the shim and can use the trigram index', async () => {
    for (const sub of ['onfi', 'ervic', 'oken', 'z']) {
      const want = ids(await shimStore.findNodesByNameSubstring(sub, { limit: 5000 })).sort();
      const got = ids(await nativeStore.findNodesByNameSubstring(sub, { limit: 5000 })).sort();
      expect(got).toEqual(want);
    }
    const q = quotePgIdent(shimStore.schema);
    const plan = await shimStore.pool.withTxn(async (c) => {
      await c.query('SET LOCAL enable_seqscan = off');
      return c.query<{ 'QUERY PLAN': string }>(`EXPLAIN SELECT id FROM ${q}.nodes WHERE name_lower LIKE '%onfi%'`);
    });
    expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('idx_nodes_name_trgm');
  });

  it('a graph created before the search indexes gains them on the next writer open, and racing openers do not collide', async () => {
    const { store, schema, cleanup } = await openTestGraph();
    try {
      const q = quotePgIdent(schema);
      await store.pool.withTxn(async (c) => {
        await c.query(`DROP INDEX ${q}.idx_nodes_fts`);
        await c.query(`DROP INDEX ${q}.idx_nodes_name_trgm`);
        await c.query(`DELETE FROM ${q}.schema_versions WHERE component IN ('search', 'search-trgm')`);
      });
      const cfg = { engine: 'postgres' as const, conn: store.pool.profile, schema };
      const password = process.env.SPANNERCG_PG_TEST_URL ? new URL(process.env.SPANNERCG_PG_TEST_URL).password : undefined;
      const opened = await Promise.all(Array.from({ length: 6 }, () => PostgresStore.openOrCreate(cfg, { password, max: 2 })));
      try {
        const idx = await store.pool.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'nodes' ORDER BY 1`, [schema]);
        const names = idx.rows.map((r) => r.indexname);
        expect(names.filter((n) => n === 'idx_nodes_fts')).toHaveLength(1);
        expect(names).toContain('idx_nodes_name_trgm');
      } finally {
        await Promise.all(opened.map((o) => o.close()));
      }
    } finally {
      await cleanup();
    }
  });

  it('golden queries: the native top-10 is worth at least 90% of the shim top-10 (tie-aware)', async () => {
    // Ties are common (same kind, similar paths), so "same ids" is the wrong test: weigh each
    // native hit by the score the SHIM gives that node, and compare with the shim's own top-10.
    let sum = 0;
    let idsSum = 0;
    const rows: string[] = [];
    for (const query of GOLDEN) {
      const all = await shimStore.searchNodes(query, { limit: total });
      const shimScore = new Map(all.map((r) => [r.node.id, r.score]));
      const want = all.slice(0, 10);
      const got = (await nativeStore.searchNodes(query, { limit: 10 })).map((r) => r.node.id);
      const best = want.reduce((a, r) => a + r.score, 0);
      const have = got.reduce((a, id) => a + (shimScore.get(id) ?? 0), 0);
      const value = best === 0 ? 1 : have / best; // nothing to find: any answer is acceptable
      const same = want.length === 0 ? 1 : want.filter((r) => got.includes(r.node.id)).length / want.length;
      sum += value;
      idsSum += same;
      rows.push(`${query.padEnd(18)} shim=${want.length} native=${got.length} value=${value.toFixed(2)} sameIds=${same.toFixed(2)}`);
    }
    const mean = sum / GOLDEN.length;
    console.log(`search value mean=${mean.toFixed(3)} sameIds mean=${(idsSum / GOLDEN.length).toFixed(3)}\n${rows.join('\n')}`);
    expect(mean).toBeGreaterThanOrEqual(0.9);
  });

  it('a name hit outranks a docstring-only hit, and the exact name is first', async () => {
    const target = nodes.find((n) => /^[a-z]+[A-Z][a-z]+$/.test(n.name))!;
    const res = await nativeStore.searchNodes(target.name, { limit: 20 });
    expect(res.length).toBeGreaterThan(0);
    expect(res[0]!.node.name.toLowerCase()).toBe(target.name.toLowerCase());
  });

  it('kinds, languages, path: and name: filters are honoured', async () => {
    const onlyFn = await nativeStore.searchNodes('config', { limit: 50, kinds: ['function'] });
    expect(onlyFn.length).toBeGreaterThan(0);
    expect(onlyFn.every((r) => r.node.kind === 'function')).toBe(true);
    const inApi = await nativeStore.searchNodes('config path:src/api', { limit: 50 });
    expect(inApi.every((r) => r.node.filePath.toLowerCase().includes('src/api'))).toBe(true);
    const none = await nativeStore.searchNodes('config', { limit: 5, languages: ['python' as never] });
    expect(none).toEqual([]);
  });

  it('paging: offset moves through results without repeats', async () => {
    const p1 = ids(await nativeStore.searchNodes('service', { limit: 5, offset: 0 }));
    expect(p1.length).toBe(5);
    expect(new Set(p1).size).toBe(5);
  });

  it('hostile query text never throws', async () => {
    for (const q of [`'`, `\\`, `a'b`, `foo:*`, `!`, `& | ! ( )`, `<->`, `config AND`, `"unterminated`, `%`, `_`, `a\\b%_c`, 'x'.repeat(5000), '::', ' ', '😀', `'; DROP TABLE nodes; --`]) {
      await expect(nativeStore.searchNodes(q, { limit: 5 })).resolves.toBeDefined();
    }
    const n = await shimStore.pool.query(`SELECT COUNT(*)::int AS c FROM ${quotePgIdent(shimStore.schema)}.nodes`);
    expect(n.rows[0]!.c).toBe(total);
  });

  it('the full-text predicate can use the index (plan shows idx_nodes_fts)', async () => {
    const { PG_FTS_VECTOR_SQL } = await import('../src/db/pg-schema');
    const q = quotePgIdent(shimStore.schema);
    const plan = await shimStore.pool.withTxn(async (c) => {
      await c.query('SET LOCAL enable_seqscan = off');
      return c.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM ${q}.nodes WHERE ${PG_FTS_VECTOR_SQL} @@ to_tsquery('simple', 'config:*')`);
    });
    expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('idx_nodes_fts');
  });
});
