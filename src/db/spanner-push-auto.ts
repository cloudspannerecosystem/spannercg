/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Dynamic multi-process Spanner push (design:
 * spannercg-notes/design/dynamic-push-sharding.md, approved 2026-08-14).
 *
 * A single Node process caps well below a large instance's write capacity —
 * one core does all SQLite reads, row mapping, and proto serialization
 * (measured: ~17K rows/s; 16 fixed shards reached ~45K). This orchestrator
 * sizes the worker count from how much data the push will actually move:
 *
 *   workers = clamp(ceil(rowsToPush / ROWS_PER_WORKER), 1, min(cores-2, MAX))
 *
 * with ROWS_PER_WORKER = 500K (maintainer-set: ~30s of work per worker at
 * the measured single-process rate — a fork only happens when it repays its
 * ~2s boot). Below the threshold the push runs IN-PROCESS with zero forks,
 * keeping every incremental sync exactly as cheap as the single-process
 * path. Work is distributed as many small BUCKETS (hash(path) % B) pulled
 * by workers from a parent-held queue — no straggler tail, and the worker
 * count is free to vary. The parent owns every singleton duty: the ONE
 * fingerprint diff, deletes, pre-split, the restore pass, and the metadata
 * stamp AFTER all workers drain.
 */
import { fork } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDatabase } from './sqlite-adapter';
import { QueryBuilder } from './queries';
import type { RemoteBackendConfig } from '../storage/remote-graph';
import { isPostgresBackendConfig, pgPoolMaxPerWorker, serializePgWorkerProfile } from './pg-config';
import { openGraphStore } from '../storage/factory';
import type { SpannerStoreOptions } from './spanner-store';
import { serializePushWorkerProfile, toConnectionProfile } from './connection-profile';
import {
  computePushDiff,
  pushFileSlabs,
  pushFileContents,
  restoreIncomingEdges,
  stampMetadata,
  shardOfPath,
  PushResult,
} from './spanner-push';

export interface PushPlan {
  workers: number;
  /** Per-worker SPANNERCG_BATCHWRITE_CONCURRENCY, derated so the total
   *  in-flight request count stays bounded. */
  concurrencyPerWorker: number;
}

export interface AutoPushResult extends PushResult {
  /** 1 = ran in-process (no forks); N>1 = N forked workers. */
  workersUsed: number;
  /** The row estimate the plan was computed from. */
  rowsPlanned: number;
  /** Replacement workers spawned after worker failures (buckets re-queued
   *  and re-run; 0 on a clean run). */
  workersRespawned: number;
}

/** Pure sizing function — all inputs explicit for table-driven testing. */
export function computePushPlan(input: {
  rows: number;
  cores: number;
  manualWorkers?: number;
  rowsPerWorker?: number;
  maxWorkers?: number;
  inflightCap?: number;
  baseConcurrency?: number;
}): PushPlan {
  const rowsPerWorker = Math.max(1, input.rowsPerWorker ?? 500_000);
  const maxWorkers = Math.max(1, input.maxWorkers ?? 16);
  const inflightCap = Math.max(1, input.inflightCap ?? 512);
  const base = Math.max(1, input.baseConcurrency ?? 32);
  const coreCap = Math.max(1, input.cores - 2);
  const workers =
    input.manualWorkers && input.manualWorkers > 0
      ? Math.min(Math.floor(input.manualWorkers), 64)
      : Math.min(Math.max(1, Math.ceil(input.rows / rowsPerWorker)), Math.min(coreCap, maxWorkers));
  return {
    workers,
    concurrencyPerWorker: Math.max(1, Math.min(base, Math.floor(inflightCap / workers))),
  };
}

function planFromEnv(rows: number): PushPlan {
  return computePushPlan({
    rows,
    cores: os.availableParallelism(),
    manualWorkers: Number(process.env.SPANNERCG_PUSH_WORKERS ?? 0) || undefined,
    rowsPerWorker: Number(process.env.SPANNERCG_PUSH_ROWS_PER_WORKER ?? 0) || undefined,
    maxWorkers: Number(process.env.SPANNERCG_PUSH_MAX_WORKERS ?? 0) || undefined,
    inflightCap: Number(process.env.SPANNERCG_PUSH_INFLIGHT_CAP ?? 0) || undefined,
    baseConcurrency: Number(process.env.SPANNERCG_BATCHWRITE_CONCURRENCY ?? 0) || undefined,
  });
}

/** Estimate the rows the push will move (nodes + edges + refs of the
 *  changed files). Exact-enough for worker sizing; one local aggregate. */
function estimateRows(
  raw: Parameters<typeof pushFileSlabs>[0],
  changed: string[],
  totalFiles: number
): number {
  if (changed.length === 0) return 0;
  if (changed.length === totalFiles) {
    const r = raw
      .prepare(
        'SELECT (SELECT COUNT(*) FROM nodes) + (SELECT COUNT(*) FROM edges) + (SELECT COUNT(*) FROM unresolved_refs) AS n'
      )
      .all()[0] as { n: number };
    return r.n + totalFiles;
  }
  let rows = changed.length; // the files rows themselves
  for (let i = 0; i < changed.length; i += 500) {
    const batch = changed.slice(i, i + 500);
    const ph = batch.map(() => '?').join(',');
    const r = raw
      .prepare(
        `SELECT (SELECT COUNT(*) FROM nodes WHERE file_path IN (${ph}))
              + (SELECT COUNT(*) FROM edges e JOIN nodes n ON n.id = e.source WHERE n.file_path IN (${ph}))
              + (SELECT COUNT(*) FROM unresolved_refs WHERE file_path IN (${ph})) AS n`
      )
      .all(...batch, ...batch, ...batch)[0] as { n: number };
    rows += r.n;
  }
  return rows;
}

function resolveWorkerEntry(): string {
  const sibling = path.join(__dirname, 'spanner-push-worker.js');
  if (fs.existsSync(sibling)) return sibling;
  // Running from src (vitest): fork the built worker.
  return path.join(__dirname, '..', '..', 'dist', 'db', 'spanner-push-worker.js');
}

export async function pushGraphToSpannerAuto(opts: {
  dbPath: string;
  projectRoot: string;
  /** The remote graph to push to (Spanner or PostgreSQL; the option keeps its historical name). */
  spanner: RemoteBackendConfig;
  storeSource?: boolean;
}): Promise<AutoPushResult> {
  const { dbPath, projectRoot, spanner, storeSource } = opts;
  const { db: raw } = createDatabase(dbPath);
  const queries = new QueryBuilder(raw);
  const store = openGraphStore(spanner);
  try {
    const diff = await computePushDiff(
      raw as unknown as Parameters<typeof computePushDiff>[0],
      queries,
      store
    );
    const { remoteByPath, removed, allChanged, unchanged } = diff;
    const changedSet = new Set(allChanged);

    if (allChanged.length === 0 && removed.length === 0) {
      await stampMetadata(store, queries, projectRoot, undefined, { storeSource });
      return {
        filesPushed: 0, filesDeleted: 0, edgesRestored: 0, unchanged,
        splitPointsAdded: 0, workersUsed: 1, rowsPlanned: 0, workersRespawned: 0,
      };
    }

    const rawQ = raw as unknown as Parameters<typeof pushFileSlabs>[0];
    const rowsPlanned = estimateRows(rawQ, allChanged, diff.localByPath.size);
    const plan = planFromEnv(rowsPlanned);

    // Singleton phases — the parent owns all of them.
    const hasRemoteData =
      remoteByPath.size > 0 ||
      (typeof store.hasAnyGraphRows === 'function' ? await store.hasAnyGraphRows() : false);
    let toDelete: string[] = [];
    if (hasRemoteData) {
      const receiptedChanged = allChanged.filter((p) => remoteByPath.has(p));
      const unreceiptedChanged = allChanged.filter((p) => !remoteByPath.has(p));
      const orphanUnreceipted =
        unreceiptedChanged.length > 0 && typeof store.filterPathsWithRemoteNodes === 'function'
          ? await store.filterPathsWithRemoteNodes(unreceiptedChanged)
          : [];
      toDelete = [...new Set([...receiptedChanged, ...orphanUnreceipted, ...removed])];
    }
    if (toDelete.length > 0) await store.deleteFiles(toDelete);

    const freshDatabase = !hasRemoteData;
    let splitPointsAdded = 0;
    const splitEvery = Math.floor(Number(process.env.SPANNERCG_SPLIT_EVERY ?? 500_000));
    if (freshDatabase && splitEvery > 0) {
      try {
        const sampled = rawQ
          .prepare(
            'SELECT id FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn, COUNT(*) OVER () AS total FROM nodes) WHERE rn % ? = 0 AND rn < total'
          )
          .all(splitEvery) as Array<{ id: string }>;
        splitPointsAdded = (await store.addSplitPoints?.('nodes', sampled.map((r) => [r.id]))) ?? 0;
      } catch { /* advisory: proceed unsplit */ }
    }

    let workersRespawned = 0;
    if (plan.workers <= 1) {
      await pushFileSlabs(rawQ, store, allChanged, diff);
    } else {
      workersRespawned = await runBucketedWorkers(dbPath, spanner, allChanged, plan);
    }

    // Stored source bodies (E3 / task #54) — done in the PARENT for the whole
    // changed set, whether slabs went in-process or through forked workers, so
    // content-storage stays off the worker hot path and needs no projectRoot
    // in the children. Interleaved in `files`, so after the slabs above.
    await pushFileContents(store, projectRoot, allChanged, diff.localByPath, { storeSource });

    // Restore pass (incremental only) — changedNodeIds from LOCAL SQLite,
    // identical to the in-band collection (same rows: the changed files'
    // nodes), and uniform across the in-process and forked branches.
    let edgesRestored = 0;
    if (!freshDatabase) {
      const changedNodeIds = new Set<string>();
      for (let i = 0; i < allChanged.length; i += 500) {
        const batch = allChanged.slice(i, i + 500);
        const ph = batch.map(() => '?').join(',');
        for (const r of rawQ.prepare(`SELECT id FROM nodes WHERE file_path IN (${ph})`).all(...batch) as Array<{ id: string }>) {
          changedNodeIds.add(r.id);
        }
      }
      edgesRestored = await restoreIncomingEdges(rawQ, store, changedNodeIds, changedSet);
    }

    try { queries.setMetadata('push_dirty_files', '[]'); } catch { /* advisory */ }
    await stampMetadata(store, queries, projectRoot, undefined, { storeSource });

    return {
      filesPushed: allChanged.length,
      filesDeleted: removed.length,
      edgesRestored,
      unchanged,
      splitPointsAdded,
      workersUsed: plan.workers,
      rowsPlanned,
      workersRespawned,
    };
  } finally {
    await store.close().catch(() => undefined);
    (raw as unknown as { close(): void }).close();
  }
}

/** Fork N workers; feed them buckets (hash(path) % B) from a queue. A
 *  failed worker's in-flight bucket goes BACK on the queue and a
 *  replacement worker spawns — safe because every write is idempotent
 *  at-least-once, so a partially-pushed bucket re-runs cleanly. Only when
 *  the respawn budget (SPANNERCG_PUSH_WORKER_RETRIES, default 2) is
 *  exhausted does the push fail; a re-run then self-heals via the
 *  fingerprint markers. Resolves with the number of replacements spawned. */
async function runBucketedWorkers(
  dbPath: string,
  spanner: RemoteBackendConfig,
  allChanged: string[],
  plan: PushPlan
): Promise<number> {
  const B = Math.max(plan.workers, Number(process.env.SPANNERCG_PUSH_BUCKETS ?? 64));
  const buckets = new Map<number, string[]>();
  for (const p of allChanged) {
    const b = shardOfPath(p, B);
    const list = buckets.get(b);
    if (list) list.push(p); else buckets.set(b, [p]);
  }
  const queue = [...buckets.values()];
  const entry = resolveWorkerEntry();
  if (!fs.existsSync(entry)) {
    throw new Error(`push worker entry not found (${entry}) — run the build first`);
  }

  let respawned = 0;
  await new Promise<void>((resolve, reject) => {
    let outstanding = queue.length; // buckets not yet acked 'done'
    let respawnBudget = Math.max(0, Number(process.env.SPANNERCG_PUSH_WORKER_RETRIES ?? 2));
    let nextIndex = 0;
    let settled = false;
    const live = new Set<ReturnType<typeof fork>>();
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      for (const c of live) { try { c.kill('SIGKILL'); } catch { /* already gone */ } }
      err ? reject(err) : resolve();
    };

    // Engine selection travels in the worker env. PostgreSQL: the profile carries no password (the
    // child inherits it), the graph name is the schema, and each worker's pool is capped so
    // workers x connections stay inside the server's budget.
    const pg = isPostgresBackendConfig(spanner) ? spanner : null;
    const workerTarget: Record<string, string> = pg
      ? {
          SPANNERCG_PUSHW_ENGINE: 'postgres',
          SPANNERCG_PUSHW_PROFILE: serializePgWorkerProfile(pg.conn),
          SPANNERCG_PUSHW_DATABASE: pg.schema,
          SPANNERCG_PG_POOL_MAX: String(pgPoolMaxPerWorker(plan.workers)),
        }
      : {
          SPANNERCG_PUSHW_PROFILE: serializePushWorkerProfile(toConnectionProfile(spanner as SpannerStoreOptions)),
          SPANNERCG_PUSHW_DATABASE: (spanner as SpannerStoreOptions).database,
        };
    const spawnWorker = () => {
      const i = nextIndex++;
      const child = fork(entry, [], {
        env: {
          ...process.env,
          SPANNERCG_PUSHW_DB: dbPath,
          ...workerTarget,
          SPANNERCG_PUSHW_INDEX: String(i),
          SPANNERCG_BATCHWRITE_CONCURRENCY: String(plan.concurrencyPerWorker),
          SPANNERCG_SPLIT_EVERY: '0', // the parent already pre-split
        },
        serialization: 'json',
      });
      live.add(child);
      let inFlight: string[] | null = null;
      const assign = () => {
        const bucket = queue.shift();
        if (bucket) {
          inFlight = bucket;
          child.send({ t: 'bucket', paths: bucket });
        } else {
          child.send({ t: 'stop' });
        }
      };
      child.on('message', (m: { t: string }) => {
        if (settled) return;
        if (m.t === 'ready') assign();
        else if (m.t === 'done') {
          inFlight = null;
          if (--outstanding === 0) return settle(); // all buckets acked — done
          assign();
        }
      });
      child.on('exit', (code) => {
        live.delete(child);
        if (settled) return;
        const abnormal = code !== 0 || inFlight !== null;
        if (!abnormal) return;
        // Re-queue the lost bucket and replace the worker if budget allows.
        if (inFlight) { queue.push(inFlight); inFlight = null; }
        if (respawnBudget > 0) {
          respawnBudget--;
          respawned++;
          spawnWorker();
        } else if (live.size === 0) {
          settle(new Error(`push worker ${i} exited ${code ?? 'null'} and the respawn budget is exhausted (${outstanding} buckets unfinished)`));
        }
        // Other live workers keep draining the queue (including the
        // re-queued bucket) even when no replacement spawns.
      });
      child.on('error', (e) => settle(e));
    };

    if (outstanding === 0) return settle();
    for (let i = 0; i < plan.workers; i++) spawnWorker();
  });
  return respawned;
}
