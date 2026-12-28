/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * P4 (workers): the multi-process push on PostgreSQL. Forks REAL workers
 * (dist/db/spanner-push-worker.js — run `npm run build` first):
 *  - forks by row volume and converges to the local oracle;
 *  - survives a transient worker failure (bucket re-queued, replacement spawned);
 *  - fails loudly when the respawn budget is exhausted, then self-heals;
 *  - a push process killed with SIGKILL mid-run leaves a re-diffable remainder.
 * Plus pure checks: worker profile round-trip (no password) and pool sizing.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import CodeGraph from '../src/index';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { PostgresStore } from '../src/db/postgres-store';
import { pushGraphToSpannerAuto } from '../src/db/spanner-push-auto';
import {
  parsePgWorkerProfile, pgPoolMaxPerWorker, serializePgWorkerProfile, PgConfigError,
  type PgConnectionProfile, type PostgresBackendConfig,
} from '../src/db/pg-config';
import { describePg, pgTestTarget, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

const DIST = path.join(__dirname, '..', 'dist');

describe('PostgreSQL push-worker plumbing (no database)', () => {
  const profile: PgConnectionProfile = {
    host: 'db.example.internal', port: 6432, database: 'cg', user: 'writer', sslmode: 'verify-full',
    sslRootCert: '/etc/ssl/rds-ca.pem', registrySchema: 'codegraph_registry',
  };

  it('a worker profile round-trips and never carries a password', () => {
    const json = serializePgWorkerProfile({ ...profile, password: 'hunter2' } as PgConnectionProfile);
    expect(json).not.toMatch(/hunter2|password/i);
    expect(parsePgWorkerProfile(json)).toEqual(profile);
  });

  it('rejects a missing, malformed or invalid worker profile with a typed error', () => {
    expect(() => parsePgWorkerProfile(undefined)).toThrow(PgConfigError);
    expect(() => parsePgWorkerProfile('{nope')).toThrow(/Malformed/);
    expect(() => parsePgWorkerProfile('[]')).toThrow(PgConfigError);
    expect(() => parsePgWorkerProfile(JSON.stringify({ ...profile, port: 0 }))).toThrow(/port/);
    expect(() => parsePgWorkerProfile(JSON.stringify({ ...profile, host: '' }))).toThrow(/host/);
    expect(() => parsePgWorkerProfile(JSON.stringify({ ...profile, registrySchema: 'x"; drop' }))).toThrow();
  });

  it('pool sizing keeps workers x connections inside the budget (parent included), never below 1', () => {
    expect(pgPoolMaxPerWorker(1, 32)).toBe(16);
    expect(pgPoolMaxPerWorker(3, 32)).toBe(8);
    expect(pgPoolMaxPerWorker(16, 32)).toBe(1);
    expect(pgPoolMaxPerWorker(64, 32)).toBe(1);
    for (const workers of [1, 2, 3, 5, 8, 16]) {
      expect(pgPoolMaxPerWorker(workers, 32) * (workers + 1)).toBeLessThanOrEqual(Math.max(32, workers + 1));
    }
    expect(pgPoolMaxPerWorker(4, 0)).toBe(Math.floor(32 / 5)); // a bad budget falls back to the default
  });
});

beforeAll(async () => {
  if (PG_TEST_URL) { await requirePg(); await initGrammars(); await loadAllGrammars(); }
});

const ENV_KEYS = ['SPANNERCG_PUSH_ROWS_PER_WORKER', 'SPANNERCG_SPLIT_EVERY', 'SPANNERCG_TEST_WORKER_FAIL', 'SPANNERCG_PG_PASSWORD', 'SPANNERCG_PG_URL'] as const;

describePg('multi-process push on PostgreSQL (real forked workers)', () => {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const t = pgTestTarget('unused');
  const schemas: string[] = [];

  afterAll(async () => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    for (const schema of schemas) {
      const s = PostgresStore.open({ engine: 'postgres', conn: t.profile, schema }, { password: t.password });
      await s.dropGraph().catch(() => undefined);
      await s.close().catch(() => undefined);
    }
  });

  const newCfg = (suffix: string): PostgresBackendConfig => {
    const schema = uniqueSchema(`cgw${suffix}`);
    schemas.push(schema);
    return { engine: 'postgres', conn: t.profile, schema };
  };

  it('forks by row volume, converges to the oracle, survives a worker crash, fails loudly when the budget is exhausted', async () => {
    expect(fs.existsSync(path.join(DIST, 'db', 'spanner-push-worker.js')), 'dist worker missing — run `npm run build`').toBe(true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-auto-'));
    process.env.SPANNERCG_PUSH_ROWS_PER_WORKER = '50';
    process.env.SPANNERCG_SPLIT_EVERY = '0';
    // children inherit the password from the environment (it is never in the serialized profile)
    if (t.password !== undefined) process.env.SPANNERCG_PG_PASSWORD = t.password;
    delete process.env.SPANNERCG_PG_URL;

    const FILES = 12;
    for (let i = 0; i < FILES; i++) {
      const next = i + 1 < FILES ? `import { f${i + 1} } from './a${i + 1}';\n` : '';
      const call = i + 1 < FILES ? `f${i + 1}()` : `'end'`;
      fs.writeFileSync(path.join(dir, `a${i}.ts`), `${next}export function f${i}(): string {\n  return ${call};\n}\n`);
    }
    const cg = await CodeGraph.init(dir, { index: false });
    const dbPath = path.join(dir, '.spannercg', 'spannercg.db');
    const stores: PostgresStore[] = [];
    const open = async (cfg: PostgresBackendConfig): Promise<PostgresStore> => {
      const s = await PostgresStore.create(cfg, { password: t.password });
      stores.push(s);
      return s;
    };
    try {
      await cg.indexAll();
      const cfg = newCfg('a');
      const store = await open(cfg);

      // (a) fresh push crosses the lowered threshold -> real forked workers; merged result == local oracle
      const fresh = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfg });
      expect(fresh.workersUsed).toBeGreaterThanOrEqual(2);
      expect(fresh.filesPushed).toBe(FILES);
      const local = await cg.getStats();
      expect(await store.getNodeAndEdgeCount()).toEqual({ nodes: local.nodeCount, edges: local.edgeCount });

      // (b) converged remote: no work, no forks
      const rerun = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfg });
      expect(rerun.filesPushed).toBe(0);
      expect(rerun.workersUsed).toBe(1);

      // (c) incremental change (rename churns cross-file edges) converges in-process
      fs.writeFileSync(path.join(dir, 'a5.ts'), `import { f6 } from './a6';\nexport function f5renamed(): string {\n  return f6();\n}\n`);
      fs.writeFileSync(path.join(dir, 'a4.ts'), `import { f5renamed } from './a5';\nexport function f4(): string {\n  return f5renamed();\n}\n`);
      await cg.sync();
      const inc = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfg });
      expect(inc.filesPushed).toBeGreaterThanOrEqual(2);
      const local2 = await cg.getStats();
      expect(await store.getNodeAndEdgeCount()).toEqual({ nodes: local2.nodeCount, edges: local2.edgeCount });
      expect((await store.getNodesByName('f5renamed')).length).toBeGreaterThan(0);

      // (d) TRANSIENT worker failure: worker 1 dies on its first bucket; the bucket is re-queued, a replacement spawns
      const cfgD = newCfg('d');
      const storeD = await open(cfgD);
      process.env.SPANNERCG_TEST_WORKER_FAIL = '1';
      const recovered = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgD });
      delete process.env.SPANNERCG_TEST_WORKER_FAIL;
      expect(recovered.workersRespawned).toBeGreaterThanOrEqual(1);
      expect(recovered.filesPushed).toBe(FILES);
      expect(await storeD.getNodeAndEdgeCount()).toEqual({ nodes: local2.nodeCount, edges: local2.edgeCount });
      expect((await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgD })).filesPushed).toBe(0);

      // (e) PERMANENT failure: every worker dies -> the push MUST fail; a clean re-run self-heals
      const cfgE = newCfg('e');
      const storeE = await open(cfgE);
      process.env.SPANNERCG_TEST_WORKER_FAIL = 'all';
      await expect(pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgE })).rejects.toThrow(/respawn budget is exhausted/);
      delete process.env.SPANNERCG_TEST_WORKER_FAIL;
      const heal = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgE });
      expect(heal.workersUsed).toBeGreaterThanOrEqual(2);
      expect(heal.workersRespawned).toBe(0);
      expect(await storeE.getNodeAndEdgeCount()).toEqual({ nodes: local2.nodeCount, edges: local2.edgeCount });
      expect((await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgE })).filesPushed).toBe(0);
    } finally {
      for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      for (const s of stores) await s.close().catch(() => undefined);
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  it('a push process killed with SIGKILL mid-run leaves a re-diffable remainder; the re-push converges', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-kill9-'));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-kill9-s-'));
    const FILES = 24;
    for (let i = 0; i < FILES; i++) {
      fs.writeFileSync(path.join(dir, `k${i}.ts`), `export function k${i}(x: number): number {\n  return x + ${i};\n}\n`);
    }
    const cg = await CodeGraph.init(dir, { index: false });
    const cfg = newCfg('k');
    const store = await PostgresStore.create(cfg, { password: t.password });
    try {
      await cg.indexAll();
      const dbPath = path.join(dir, '.spannercg', 'spannercg.db');
      const marker = path.join(scratch, 'slab3');
      // Child: pushes one-file slabs, pausing before each, and drops a marker once slab 3 has landed.
      const script = path.join(scratch, 'push-slowly.js');
      fs.writeFileSync(script, `
        const { createDatabase } = require(${JSON.stringify(path.join(DIST, 'db', 'sqlite-adapter.js'))});
        const { QueryBuilder } = require(${JSON.stringify(path.join(DIST, 'db', 'queries.js'))});
        const { openGraphStore } = require(${JSON.stringify(path.join(DIST, 'storage', 'factory.js'))});
        const { pushGraphToSpanner } = require(${JSON.stringify(path.join(DIST, 'db', 'spanner-push.js'))});
        const fs = require('fs');
        (async () => {
          const { db } = createDatabase(process.env.KILL9_DB, { readOnly: true });
          const store = openGraphStore(JSON.parse(process.env.KILL9_CFG));
          let slabs = 0;
          await pushGraphToSpanner({
            raw: db, queries: new QueryBuilder(db), store, projectRoot: process.env.KILL9_ROOT,
            beforeSlab: async () => {
              if (++slabs === 4) fs.writeFileSync(process.env.KILL9_MARKER, 'x');
              await new Promise((r) => setTimeout(r, 400));
            },
          });
        })().catch((e) => { console.error(e); process.exit(1); });
      `);
      const child = spawn(process.execPath, [script], {
        env: {
          ...process.env, SPANNERCG_PUSH_FILE_SLAB: '1', KILL9_DB: dbPath, KILL9_CFG: JSON.stringify(cfg),
          KILL9_ROOT: dir, KILL9_MARKER: marker, ...(t.password !== undefined ? { SPANNERCG_PG_PASSWORD: t.password } : {}),
        },
        stdio: 'ignore',
      });
      const deadline = Date.now() + 60_000;
      while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(fs.existsSync(marker), 'child never reached slab 4').toBe(true);
      child.kill('SIGKILL');
      await new Promise<void>((r) => child.on('exit', () => r()));

      const partial = (await store.getAllFiles()).length;
      expect(partial).toBeGreaterThanOrEqual(3);
      expect(partial).toBeLessThan(FILES);

      process.env.SPANNERCG_PG_PASSWORD = t.password;
      const res = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfg });
      expect(res.filesPushed).toBe(FILES - partial);          // exactly the unpushed remainder
      const local = await cg.getStats();
      expect(await store.getNodeAndEdgeCount()).toEqual({ nodes: local.nodeCount, edges: local.edgeCount });
      expect((await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfg })).filesPushed).toBe(0);
    } finally {
      if (saved.SPANNERCG_PG_PASSWORD === undefined) delete process.env.SPANNERCG_PG_PASSWORD; else process.env.SPANNERCG_PG_PASSWORD = saved.SPANNERCG_PG_PASSWORD;
      await store.close().catch(() => undefined);
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 180_000);
});
