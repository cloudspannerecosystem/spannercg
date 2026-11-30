/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Sharded push integration against local Omni (SPANNERCG_OMNI_ENDPOINT).
 *
 * Validates the product `shard {index, count}` option the way the
 * multi-process driver uses it: N pushes with disjoint by-file shards
 * running CONCURRENTLY against one database (separate stores = separate
 * clients, the in-process analog of real worker processes). Once the
 * dynamic worker-count layer lands, its ROWS_PER_WORKER threshold is
 * env-overridable so THIS scale of fixture (9 files) can trigger real
 * multi-worker runs — until then, shards are passed explicitly.
 */
import { it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { SpannerStore } from '../src/db/spanner-store';
import { pushGraphToSpanner, shardOfPath } from '../src/db/spanner-push';
import type { QueryBuilder } from '../src/db/queries';
import { describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

const SHARDS = 3;

beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
  await initGrammars();
  await loadAllGrammars();
});

describeOmni('sharded push against local Omni (integration)', () => {
  it('concurrent disjoint shards ≡ single push; incremental stays shard-owned', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-shard-it-'));
    const dbName = `cg-it-shard-${process.pid % 10000}`;
    const cfg = omniGraphConfig(dbName);

    // 9 files in an import chain: aN imports and calls fN+1 from aN+1 — so
    // cross-file edges exist and a rename churns the importer's bindings.
    const FILES = 9;
    for (let i = 0; i < FILES; i++) {
      const next = i + 1 < FILES ? `import { f${i + 1} } from './a${i + 1}';\n` : '';
      const call = i + 1 < FILES ? `f${i + 1}()` : `'end'`;
      fs.writeFileSync(path.join(dir, `a${i}.ts`), `${next}export function f${i}(): string {\n  return ${call};\n}\n`);
    }

    const prevSplit = process.env.SPANNERCG_SPLIT_EVERY;
    process.env.SPANNERCG_SPLIT_EVERY = '0'; // Omni: AddSplitPoints is advisory-unsupported; keep runs deterministic
    const cg = await CodeGraph.init(dir, { index: false });
    const stores: SpannerStore[] = [];
    try {
      await cg.indexAll();
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;

      stores.push(await SpannerStore.create(cfg));
      for (let i = 1; i < SHARDS; i++) stores.push(SpannerStore.open(cfg));

      const localPaths = queries.getAllFiles().map((f) => f.path);
      const expectPerShard = Array.from({ length: SHARDS }, (_, i) =>
        localPaths.filter((p) => shardOfPath(p, SHARDS) === i).length
      );
      expect(expectPerShard.reduce((a, b) => a + b, 0)).toBe(FILES); // partition is complete

      // Fresh push: all shards CONCURRENTLY, each with its own client.
      const results = await Promise.all(
        Array.from({ length: SHARDS }, (_, i) =>
          pushGraphToSpanner({ raw, queries, store: stores[i]!, projectRoot: dir, shard: { index: i, count: SHARDS } })
        )
      );
      results.forEach((r, i) => expect(r.filesPushed).toBe(expectPerShard[i])); // disjoint + exact ownership

      const local = await cg.getStats();
      const remote = await stores[0]!.getNodeAndEdgeCount();
      expect(remote.nodes).toBe(local.nodeCount);
      expect(remote.edges).toBe(local.edgeCount);

      // Re-run: every shard sees a converged remote — nothing to do.
      const rerun = await Promise.all(
        Array.from({ length: SHARDS }, (_, i) =>
          pushGraphToSpanner({ raw, queries, store: stores[i]!, projectRoot: dir, shard: { index: i, count: SHARDS } })
        )
      );
      rerun.forEach((r) => { expect(r.filesPushed).toBe(0); expect(r.unchanged).toBe(FILES); });

      // Incremental: rename f4 → f4renamed. a4.ts changes by content; a3.ts
      // (its importer) is dirty-set flagged by sync. Each travels with its
      // OWN shard, wherever the hash put it.
      fs.writeFileSync(
        path.join(dir, 'a4.ts'),
        `import { f5 } from './a5';\nexport function f4renamed(): string {\n  return f5();\n}\n`
      );
      fs.writeFileSync(
        path.join(dir, 'a3.ts'),
        `import { f4renamed } from './a4';\nexport function f3(): string {\n  return f4renamed();\n}\n`
      );
      await cg.sync();
      const inc = await Promise.all(
        Array.from({ length: SHARDS }, (_, i) =>
          pushGraphToSpanner({ raw, queries, store: stores[i]!, projectRoot: dir, shard: { index: i, count: SHARDS } })
        )
      );
      const changedPaths = ['a3.ts', 'a4.ts'];
      for (let i = 0; i < SHARDS; i++) {
        const mine = changedPaths.filter((p) => shardOfPath(p, SHARDS) === i).length;
        expect(inc[i]!.filesPushed).toBeGreaterThanOrEqual(mine); // dirty-set may add more, never fewer
      }
      expect(inc.reduce((a, r) => a + r.filesPushed, 0)).toBeGreaterThanOrEqual(changedPaths.length);

      const local2 = await cg.getStats();
      const remote2 = await stores[0]!.getNodeAndEdgeCount();
      expect(remote2.nodes).toBe(local2.nodeCount);
      expect(remote2.edges).toBe(local2.edgeCount);
      const [renamed] = await stores[0]!.getNodesByName('f4renamed');
      expect(renamed).toBeTruthy();
      expect(await stores[0]!.getNodesByName('f4')).toEqual([]);
    } finally {
      if (prevSplit === undefined) delete process.env.SPANNERCG_SPLIT_EVERY;
      else process.env.SPANNERCG_SPLIT_EVERY = prevSplit;
      await stores[0]?.dropDatabase().catch(() => undefined);
      for (const s of stores) await s.close().catch(() => undefined);
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
