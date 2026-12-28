/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * P4: the stateless writer (hydrate -> sync -> push) against PostgreSQL with a
 * golden from-scratch oracle, plus concurrent writers (overlapping vocabulary
 * rows across independent pools: no deadlock surfaces after retries) and
 * concurrent delete/store on disjoint files.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import CodeGraph from '../src/index';
import type { QueryBuilder } from '../src/db/queries';
import { hydrateScratchFromRemote, hydrateDirtyFilesForPush } from '../src/db/spanner-hydrate';
import { PostgresStore } from '../src/db/postgres-store';
import { clearAttachCaches } from '../src/db/attach-resolver';
import { openGraphStore } from '../src/storage/factory';
import { quotePgIdent, type PostgresBackendConfig } from '../src/db/pg-config';
import type { Edge, FileRecord, Node, NodeKind } from '../src/types';
import { describePg, openTestGraph, pgTestTarget, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

beforeAll(async () => { await requirePg(); });

const A_TS = "export function greet(): string {\n  return 'hi';\n}\n";

const ENV = ['SPANNERCG_PG_URL', 'SPANNERCG_PG_SCHEMA', 'SPANNERCG_REGISTRY_REPO_ID', 'SPANNERCG_BACKEND'] as const;

describePg('stateless writer on PostgreSQL: hydrate -> sync -> push == a from-scratch index', () => {
  const saved: Record<string, string | undefined> = {};
  const schema = uniqueSchema('cgsw');
  let cfg: PostgresBackendConfig;
  const dirs: string[] = [];

  beforeAll(() => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env.SPANNERCG_PG_URL = PG_TEST_URL!;
    process.env.SPANNERCG_PG_SCHEMA = schema;
    delete process.env.SPANNERCG_REGISTRY_REPO_ID;
    delete process.env.SPANNERCG_BACKEND;
    clearAttachCaches();
    cfg = { engine: 'postgres', conn: pgTestTarget('unused').profile, schema };
  });

  afterAll(async () => {
    const t = pgTestTarget('unused');
    const s = PostgresStore.open(cfg, { password: t.password });
    await s.dropGraph().catch(() => undefined);
    await s.close().catch(() => undefined);
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    clearAttachCaches();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  async function goldenDump(dir: string): Promise<{ nodes: string[]; edges: string[] }> {
    const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-ref-'));
    dirs.push(ref);
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.ts')) fs.copyFileSync(path.join(dir, f), path.join(ref, f));
    const cgRef = await CodeGraph.init(ref, { index: false });
    await cgRef.indexAll({});
    const q = (cgRef as unknown as { queries: QueryBuilder }).queries;
    const raw = (q as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
    const nodes = (raw.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
    const edges = (raw.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind AS kind, e.line AS line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, kind, line").all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
    cgRef.destroy();
    return { nodes, edges };
  }

  async function statelessSync(dir: string): Promise<void> {
    const eCg = await CodeGraph.init(dir, { index: false });
    try {
      const queries = (eCg as unknown as { queries: QueryBuilder }).queries;
      const store = openGraphStore(cfg);
      try {
        const h = await hydrateScratchFromRemote({ queries, store, projectRoot: dir });
        expect(h.inventory).toBeGreaterThan(0);
        await eCg.sync({});
        await hydrateDirtyFilesForPush({ queries, store });
      } finally { await store.close().catch(() => undefined); }
      await eCg.pushToSpanner({});
    } finally { eCg.destroy(); }
  }

  async function remoteDump(): Promise<{ nodes: string[]; edges: string[] }> {
    const s = PostgresStore.open(cfg, { password: pgTestTarget('unused').password });
    try { return await s.dumpGraphForVerification(); } finally { await s.close().catch(() => undefined); }
  }

  it('reattaches edges into a shifted file, connects a parked ref via the pulled retry queue, and removes a deleted file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-l2-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
    fs.writeFileSync(path.join(dir, 'b.ts'),
      "import { greet } from './a';\nexport function hello(): string {\n  futureFn();\n  return greet();\n}\n");
    fs.writeFileSync(path.join(dir, 'c.ts'), 'export function gone(): number { return 1; }\n');
    const seed = await CodeGraph.init(dir, { index: false });
    await seed.indexAll({});
    await seed.pushToSpanner({});
    seed.destroy();
    fs.rmSync(path.join(dir, '.spannercg'), { recursive: true, force: true }); // CI-runner premise: no local state

    fs.writeFileSync(path.join(dir, 'a.ts'), '// v2\n' + A_TS);
    fs.writeFileSync(path.join(dir, 'd.ts'), 'export function futureFn(): void { }\n');
    fs.rmSync(path.join(dir, 'c.ts'));
    await statelessSync(dir);

    const golden = await goldenDump(dir);
    const remote = await remoteDump();
    expect(remote.nodes).toEqual(golden.nodes);
    expect(remote.edges).toEqual(golden.edges);
  }, 180_000);

  it('touching only a supertype file pulls the implementer family (golden oracle)', async () => {
    // fresh graph for this scenario
    const s0 = PostgresStore.open(cfg, { password: pgTestTarget('unused').password });
    await s0.dropGraph(); await s0.close();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-fam-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'iface.ts'),
      'export interface Handler { handle(x: number): number; }\nexport function base(x: number): number { return x + 1; }\n');
    fs.writeFileSync(path.join(dir, 'impl1.ts'),
      "import type { Handler } from './iface';\nimport { base } from './iface';\nexport class SvcOne implements Handler {\n  handle(x: number): number { return base(x) + 1; }\n}\n");
    fs.writeFileSync(path.join(dir, 'impl2.ts'),
      "import type { Handler } from './iface';\nimport { base } from './iface';\nexport class SvcTwo implements Handler {\n  handle(x: number): number { return base(x) + 2; }\n}\n");
    const seed = await CodeGraph.init(dir, { index: false });
    await seed.indexAll({});
    await seed.pushToSpanner({});
    seed.destroy();
    fs.rmSync(path.join(dir, '.spannercg'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, 'iface.ts'),
      '// v2\nexport interface Handler { handle(x: number): number; }\nexport function base(x: number): number { return x + 1; }\n');
    await statelessSync(dir);
    const golden = await goldenDump(dir);
    const remote = await remoteDump();
    expect(remote.nodes).toEqual(golden.nodes);
    expect(remote.edges).toEqual(golden.edges);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Concurrent writers
// ---------------------------------------------------------------------------

const mkNode = (id: string, file: string, name: string): Node => ({
  id, kind: 'function' as NodeKind, name, qualifiedName: `${file}::${name}`, filePath: file,
  language: 'typescript', startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, updatedAt: 1,
} as Node);
const mkFile = (p: string, n: number): FileRecord => ({
  path: p, contentHash: `h-${p}`, language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: n,
} as FileRecord);

describePg('concurrent writers on PostgreSQL', () => {
  it('N workers on independent pools with overlapping vocabulary rows: no deadlock error, exact totals', async () => {
    const { store: seed, schema, cleanup } = await openTestGraph();
    const t = pgTestTarget('unused');
    const cfg: PostgresBackendConfig = { engine: 'postgres', conn: t.profile, schema };
    const workers = await Promise.all(Array.from({ length: 6 }, () => PostgresStore.open(cfg, { password: t.password, max: 3 })));
    const SEGS = ['get', 'user', 'order', 'item', 'price', 'total', 'cart', 'pay', 'ship', 'tax'];
    const deadlocks = async (): Promise<number> => {
      await new Promise((r) => setTimeout(r, 1500)); // backends flush cumulative stats shortly after going idle
      const r = await seed.pool.query<{ d: number }>(`SELECT deadlocks AS d FROM pg_stat_database WHERE datname = current_database()`);
      return Number(r.rows[0]?.d ?? 0);
    };
    const deadlocksBefore = await deadlocks();
    try {
      const perWorker = 8, filesPerRound = 40, nodesPerFile = 6;
      await Promise.all(workers.map(async (w, wi) => {
        for (let round = 0; round < perWorker; round++) {
          const bundles = Array.from({ length: filesPerRound }, (_, f) => {
            const file = `w${wi}/r${round}/f${f}.ts`;
            // every node name draws on the SAME small segment set -> the same vocab rows on every worker
            const nodes = Array.from({ length: nodesPerFile }, (_, i) =>
              mkNode(`w${wi}r${round}f${f}n${i}`, file, `${SEGS[(wi + f + i) % 10]}${SEGS[(f + i * 3) % 10]}${SEGS[(round + i) % 10]}Handler`));
            const edges: Edge[] = nodes.slice(1).map((n, i) => ({ source: nodes[i]!.id, target: n.id, kind: 'calls' } as Edge));
            return { file: mkFile(file, nodes.length), nodes, edges, refs: [] as never[] };
          });
          await w.storeFileBundles(bundles);
        }
      }));
      const expectedNodes = 6 * perWorker * filesPerRound * nodesPerFile;
      expect((await seed.getNodeAndEdgeCount()).nodes).toBe(expectedNodes);
      const v = await seed.pool.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quotePgIdent(schema)}.name_segment_vocab`);
      expect(v.rows[0]!.n).toBeGreaterThan(0);
      // Informational: how many deadlocks the server detected (each was retried transparently; none surfaced above).
      // eslint-disable-next-line no-console
      console.log(`[pg-concurrency] server-detected deadlocks during the run: ${(await deadlocks()) - deadlocksBefore}`);
    } finally {
      await Promise.all(workers.map((w) => w.close().catch(() => undefined)));
      await cleanup();
    }
  }, 180_000);

  it('concurrent deleteFiles and storeFileBundles on disjoint files, then an idempotent re-push, converge', async () => {
    const { store, schema, cleanup } = await openTestGraph({ max: 8 });
    const t = pgTestTarget('unused');
    const cfg: PostgresBackendConfig = { engine: 'postgres', conn: t.profile, schema };
    const other = PostgresStore.open(cfg, { password: t.password, max: 4 });
    try {
      const mk = (prefix: string, n: number) => Array.from({ length: n }, (_, f) => {
        const file = `${prefix}/f${f}.ts`;
        const nodes = [mkNode(`${prefix}f${f}a`, file, 'alphaTask'), mkNode(`${prefix}f${f}b`, file, 'betaTask')];
        return { file: mkFile(file, 2), nodes, edges: [{ source: nodes[0]!.id, target: nodes[1]!.id, kind: 'calls' } as Edge], refs: [] as never[] };
      });
      const keep = mk('keep', 300), gone = mk('gone', 300), fresh = mk('fresh', 300);
      await store.storeFileBundles([...keep, ...gone]);
      await Promise.all([
        store.deleteFiles(gone.map((b) => b.file.path)),
        other.storeFileBundles(fresh),
      ]);
      expect((await store.getNodeAndEdgeCount())).toEqual({ nodes: 600 * 2, edges: 600 });
      expect(await store.getFileByPath('gone/f0.ts')).toBeNull();
      // idempotent: pushing the same bundles again changes nothing
      await Promise.all([store.storeFileBundles(keep), other.storeFileBundles(fresh)]);
      expect((await store.getNodeAndEdgeCount())).toEqual({ nodes: 600 * 2, edges: 600 });
    } finally {
      await other.close().catch(() => undefined);
      await cleanup();
    }
  }, 180_000);
});

describePg('interrupted push recovery on PostgreSQL', () => {
  it('a push that dies after slab 1 leaves a re-diffable remainder; the re-push converges to a from-scratch index', async () => {
    const { store, schema, cleanup } = await openTestGraph();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-recover-'));
    const prevSlab = process.env.SPANNERCG_PUSH_FILE_SLAB;
    try {
      process.env.SPANNERCG_PUSH_FILE_SLAB = '2'; // 6 files -> 3 slabs
      for (let i = 0; i < 6; i++) {
        fs.writeFileSync(path.join(dir, `m${i}.ts`),
          `export function fn${i}(x: number): number {\n  return ${i > 0 ? `fn${i - 1}(x) + ` : ''}x;\n}\n`);
      }
      const cg = await CodeGraph.init(dir, { index: false });
      await cg.indexAll({});
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof import('../src/db/spanner-push').pushGraphToSpanner>[0]['raw'] }).db;
      const { pushGraphToSpanner } = await import('../src/db/spanner-push');

      let slabs = 0;
      await expect(pushGraphToSpanner({
        raw, queries, store, projectRoot: dir,
        beforeSlab: async () => { if (++slabs === 2) throw new Error('simulated crash before slab 2'); },
      })).rejects.toThrow(/simulated crash/);
      const partial = await store.getNodeAndEdgeCount();
      expect(partial.nodes).toBeGreaterThan(0);              // slab 1 landed...
      expect((await store.getAllFiles()).length).toBe(2);    // ...with its two fingerprint markers only

      const res = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });
      expect(res.filesPushed).toBe(4);                       // exactly the unpushed remainder
      const again = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });
      expect(again.filesPushed).toBe(0);

      const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-recover-ref-'));
      try {
        for (const f of fs.readdirSync(dir)) if (f.endsWith('.ts')) fs.copyFileSync(path.join(dir, f), path.join(ref, f));
        const cgRef = await CodeGraph.init(ref, { index: false });
        await cgRef.indexAll({});
        const rr = (cgRef as unknown as { queries: { db: { prepare(sql: string): { all(): unknown[] } } } }).queries.db;
        const nodes = (rr.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
        const edges = (rr.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind AS kind, e.line AS line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, kind, line").all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
        cgRef.destroy();
        const dump = await store.dumpGraphForVerification();
        expect(dump.nodes).toEqual(nodes);
        expect(dump.edges).toEqual(edges);
      } finally { fs.rmSync(ref, { recursive: true, force: true }); }
      cg.destroy();
    } finally {
      if (prevSlab === undefined) delete process.env.SPANNERCG_PUSH_FILE_SLAB; else process.env.SPANNERCG_PUSH_FILE_SLAB = prevSlab;
      fs.rmSync(dir, { recursive: true, force: true });
      void schema;
      await cleanup();
    }
  }, 120_000);
});

// Throughput smoke: records rows/s for a 100k-node push; asserts only convergence (always runs, a few seconds).
describePg('push throughput smoke on PostgreSQL', () => {
  it('100k nodes / 100k edges push, then an unchanged re-push', async () => {
    const { store, cleanup } = await openTestGraph({ max: 8 });
    try {
      const files = 2000, perFile = 50;
      const bundles = Array.from({ length: files }, (_, f) => {
        const file = `src/pkg${f % 40}/file${f}.ts`;
        const nodes = Array.from({ length: perFile }, (_, i) => mkNode(`n${f}_${i}`, file, `Symbol${f}Member${i}`));
        const edges: Edge[] = nodes.map((n, i) => ({ source: n.id, target: nodes[(i + 1) % perFile]!.id, kind: 'calls' } as Edge));
        return { file: mkFile(file, perFile), nodes, edges, refs: [] as never[] };
      });
      const t0 = Date.now();
      for (let i = 0; i < bundles.length; i += 200) await store.storeFileBundles(bundles.slice(i, i + 200));
      const t1 = Date.now();
      const counts = await store.getNodeAndEdgeCount();
      expect(counts).toEqual({ nodes: 100_000, edges: 100_000 });
      for (let i = 0; i < bundles.length; i += 200) await store.storeFileBundles(bundles.slice(i, i + 200));
      const t2 = Date.now();
      // eslint-disable-next-line no-console
      console.log(`[pg-perf] first push ${t1 - t0}ms (${Math.round(200_000 / ((t1 - t0) / 1000))} rows/s); unchanged re-push ${t2 - t1}ms`);
    } finally { await cleanup(); }
  }, 600_000);
});
