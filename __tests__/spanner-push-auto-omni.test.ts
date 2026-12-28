/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * E2E integration for the dynamic multi-process push (spanner-push-auto)
 * against local Omni (SPANNERCG_OMNI_ENDPOINT). Forks REAL worker
 * processes: SPANNERCG_PUSH_ROWS_PER_WORKER is dropped to 50 so a 12-file
 * fixture crosses the threshold (the production default is 500K).
 * Requires a build (`npm run build`) — workers fork dist/db/
 * spanner-push-worker.js.
 */
import { it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { SpannerStore } from '../src/db/spanner-store';
import { pushGraphToSpannerAuto } from '../src/db/spanner-push-auto';
import { describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
  await initGrammars();
  await loadAllGrammars();
});

const ENV_KEYS = ['SPANNERCG_PUSH_ROWS_PER_WORKER', 'SPANNERCG_SPLIT_EVERY', 'SPANNERCG_TEST_WORKER_FAIL'] as const;

describeOmni('dynamic multi-process push against local Omni (E2E)', () => {
  it('forks by row volume, converges to the oracle, survives a worker crash', async () => {
    const workerBuilt = fs.existsSync(path.join(__dirname, '..', 'dist', 'db', 'spanner-push-worker.js'));
    expect(workerBuilt, 'dist worker missing — run `npm run build` before this suite').toBe(true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-auto-it-'));
    const dbName = `cg-it-auto-${process.pid % 10000}`;
    const cfg = omniGraphConfig(dbName);
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.SPANNERCG_PUSH_ROWS_PER_WORKER = '50';
    process.env.SPANNERCG_SPLIT_EVERY = '0';

    const FILES = 12;
    for (let i = 0; i < FILES; i++) {
      const next = i + 1 < FILES ? `import { f${i + 1} } from './a${i + 1}';\n` : '';
      const call = i + 1 < FILES ? `f${i + 1}()` : `'end'`;
      fs.writeFileSync(path.join(dir, `a${i}.ts`), `${next}export function f${i}(): string {\n  return ${call};\n}\n`);
    }

    const cg = await CodeGraph.init(dir, { index: false });
    const dbPath = path.join(dir, '.spannercg', 'spannercg.db');
    let store: SpannerStore | null = null;
    let reader: SpannerStore | null = null;
    let storeD: SpannerStore | null = null;
    let storeE: SpannerStore | null = null;
    try {
      await cg.indexAll();
      store = await SpannerStore.create(cfg);

      // (a) Fresh push: enough rows to cross the lowered threshold → REAL
      // forked workers, and the merged result equals the local oracle.
      const fresh = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfg });
      expect(fresh.workersUsed).toBeGreaterThanOrEqual(2);
      expect(fresh.filesPushed).toBe(FILES);
      expect(await store.getMetadata('publication_id')).toMatch(/^ready:/);
      expect(fresh.rowsPlanned).toBeGreaterThan(50);
      const local = await cg.getStats();
      const remote = await store.getNodeAndEdgeCount();
      expect(remote.nodes).toBe(local.nodeCount);
      expect(remote.edges).toBe(local.edgeCount);

      // (b) Re-run: converged remote → no work, no forks.
      const rerun = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfg });
      expect(rerun.filesPushed).toBe(0);
      expect(rerun.workersUsed).toBe(1);

      // Open between mutations. The SDK must use the pre-write timestamp
      // for the initial metadata query and for streams after a later push.
      const prior = await store.getMetadata('publication_id');
      const token = await store.beginPublication();
      await store.setMetadata('probe', 'partial');
      reader = SpannerStore.open(cfg);
      await reader.pinPublication();
      expect(reader.publicationId).toBe(prior);
      expect(await reader.getMetadata('probe')).toBeNull();
      expect(await store.finishPublication(token)).toBe(true);

      // (c) Incremental single-file change: below threshold even at 50 →
      // in-process path, still converges (rename churns cross-file edges).
      fs.writeFileSync(
        path.join(dir, 'a5.ts'),
        `import { f6 } from './a6';\nexport function f5renamed(): string {\n  return f6();\n}\n`
      );
      fs.writeFileSync(
        path.join(dir, 'a4.ts'),
        `import { f5renamed } from './a5';\nexport function f4(): string {\n  return f5renamed();\n}\n`
      );
      await cg.sync();
      const inc = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfg });
      expect(inc.filesPushed).toBeGreaterThanOrEqual(2);
      expect(inc.workersUsed).toBe(1);
      const local2 = await cg.getStats();
      const remote2 = await store.getNodeAndEdgeCount();
      expect(remote2.nodes).toBe(local2.nodeCount);
      expect(remote2.edges).toBe(local2.edgeCount);
      expect((await store.getNodesByName('f5renamed')).length).toBeGreaterThan(0);
      const names: string[] = [];
      await reader.streamNodesByNames(['f5', 'f5renamed'], rows => names.push(...rows.map(n => n.name)));
      expect(names).toContain('f5');
      expect(names).not.toContain('f5renamed');

      // (d) TRANSIENT worker failure: fresh database (distinct name —
      // Omni's async drop races a same-name recreate), worker 1 injected
      // to die on its first bucket. The bucket goes back on the queue, a
      // replacement worker spawns, and the push SUCCEEDS in one call —
      // failure of some workers must not fail the run.
      const cfgD = { ...cfg, database: `${dbName}-d` };
      storeD = await SpannerStore.create(cfgD);
      process.env.SPANNERCG_TEST_WORKER_FAIL = '1';
      const recovered = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgD });
      delete process.env.SPANNERCG_TEST_WORKER_FAIL;
      expect(recovered.workersRespawned).toBeGreaterThanOrEqual(1);
      expect(recovered.filesPushed).toBe(FILES);
      const remote3 = await storeD.getNodeAndEdgeCount();
      expect(remote3.nodes).toBe(local2.nodeCount);
      expect(remote3.edges).toBe(local2.edgeCount);
      const afterRecovery = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgD });
      expect(afterRecovery.filesPushed).toBe(0); // every bucket truly landed

      // (e) PERMANENT failure: every worker (and every replacement) dies →
      // the respawn budget exhausts and the push MUST fail rather than
      // report partial success; a clean re-run self-heals to the oracle.
      const cfgE = { ...cfg, database: `${dbName}-e` };
      storeE = await SpannerStore.create(cfgE);
      process.env.SPANNERCG_TEST_WORKER_FAIL = 'all';
      await expect(
        pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgE })
      ).rejects.toThrow(/respawn budget is exhausted/);
      expect(await storeE.getMetadata('publication_id')).toMatch(/^writing:/);
      delete process.env.SPANNERCG_TEST_WORKER_FAIL;
      const heal = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgE });
      expect(await storeE.getMetadata('publication_id')).toMatch(/^ready:/);
      expect(heal.workersUsed).toBeGreaterThanOrEqual(2);
      expect(heal.workersRespawned).toBe(0);
      const remote4 = await storeE.getNodeAndEdgeCount();
      expect(remote4.nodes).toBe(local2.nodeCount);
      expect(remote4.edges).toBe(local2.edgeCount);
      const final = await pushGraphToSpannerAuto({ dbPath, projectRoot: dir, spanner: cfgE });
      expect(final.filesPushed).toBe(0);
    } finally {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      await reader?.close().catch(() => undefined);
      for (const s of [store, storeD, storeE]) {
        await s?.dropDatabase().catch(() => undefined);
        await s?.close().catch(() => undefined);
      }
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});
