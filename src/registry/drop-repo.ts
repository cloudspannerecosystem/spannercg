/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * drop-repo — CUJ P6, and the rebuild path's first half (drop, then re-index).
 *
 * Deletes an indexed codebase from the shared instance: the repo's registry
 * rows (children first, concurrently, repos row LAST — marker-last, so a
 * killed drop re-runs to convergence), then the graph database wholesale,
 * then any LEGACY spanner/registry blocks in spannercg.json (repoId and the
 * census-curated `exclude` corpus policy is deliberately PRESERVED so a
 * re-index uses the same corpus). For a pooled graph, delete its rows first
 * under the registry marker and leave the physical database in place.
 *
 * Split as plan (reads) / execute (writes) so the CLI can show exactly what
 * dies and gate on a typed confirmation, and so tests drive both halves
 * directly. The live-writer refusal is enforced in execute as well — defense
 * in depth, not just prompt-layer politeness.
 */

import { releaseTransaction } from '../db/spanner-client';
import { RegistryStore } from './registry-store';
import { SHARED_PURGE } from './job-ledger';
import { SpannerStore } from '../db/spanner-store';
import { graphPlacement } from '../db/shared-graph';
import type { SpannerBackendConfig } from '../db/spanner-config';
import { removeConfigKeys } from '../project-config';

/** A live job's heartbeat older than this is a dead writer (matches the
 *  takeover window / portal's wedge threshold). */
export const DROP_HEARTBEAT_STALE_SEC = 90;

/** Matches the job ledger's own terminal set (job-ledger.ts claim logic). */
const TERMINAL_STATES = new Set(['DONE', 'FAILED', 'ABANDONED']);

export interface DropPlan {
  repoId: string;
  /** Registry row present? A partially-dropped repo may already lack it. */
  repoRowExists: boolean;
  /** Where the graph lives — registry's pointer when present, else the local
   *  config's database (covers the killed-mid-drop re-run). */
  graphDatabase: string | null;
  headSha: string | null;
  writerEpoch?: number;
  counts: { files: number; defs: number; refs: number; jobs: number };
  /** Non-terminal job with a FRESH heartbeat → refuse to drop. */
  liveWriter: { jobId: string; state: string; heartbeatAgeSec: number } | null;
}

export async function planDropRepo(
  reg: RegistryStore,
  repoId: string,
  opts?: { localGraphDatabase?: string | null; nowMs?: number }
): Promise<DropPlan> {
  const row = await reg.getRepo(repoId);
  const counts = await reg.countRepoData(repoId);
  let liveWriter: DropPlan['liveWriter'] = null;
  const jobs = await reg.listRecentJobs(repoId, 1);
  const latest = jobs[0];
  if (latest && !TERMINAL_STATES.has(latest.state)) {
    const hbMs = latest.heartbeat_at ? Date.parse(latest.heartbeat_at) : NaN;
    const ageSec = Number.isFinite(hbMs) ? Math.round(((opts?.nowMs ?? Date.now()) - hbMs) / 1000) : Infinity;
    if (ageSec <= DROP_HEARTBEAT_STALE_SEC) {
      liveWriter = { jobId: latest.job_id, state: latest.state, heartbeatAgeSec: ageSec };
    }
  }
  return {
    repoId,
    repoRowExists: row !== null,
    graphDatabase: row?.graph_database ?? opts?.localGraphDatabase ?? null,
    headSha: row?.head_sha ?? null,
    writerEpoch: row?.writer_epoch,
    counts,
    liveWriter,
  };
}

export interface DropResult {
  registry: { refs: number; defs: number; files: number; jobs: number } | null; // null = no row (already purged)
  graphDatabase: 'dropped' | 'purged' | 'not-found' | 'skipped';
  unboundKeys: string[];
}

export async function executeDropRepo(deps: {
  reg: RegistryStore;
  /** Opens the graph store for the plan's database; injected so tests fake it. */
  openGraph: (database: string) => Promise<SpannerStore>;
  /** CREATES the graph database — used only to verify the drop actually
   *  stuck (see the zombie-burn loop below). Optional: without it the
   *  verification is skipped, which is fine against real Cloud Spanner. */
  createGraph?: (database: string) => Promise<SpannerStore>;
  plan: DropPlan;
  /** Repo root whose spannercg.json binding should be removed; null skips. */
  unbindRoot: string | null;
  onProgress?: (step: string, detail: string) => void;
}): Promise<DropResult> {
  const { reg, plan, onProgress } = deps;
  if (plan.liveWriter) {
    throw new Error(
      `Refusing to drop "${plan.repoId}": an indexing run is active (job ${plan.liveWriter.jobId}, ` +
      `state ${plan.liveWriter.state}, heartbeat ${plan.liveWriter.heartbeatAgeSec}s ago) in another process or machine. ` +
      `Wait for it to finish — a crashed run's heartbeat expires on its own within ~${DROP_HEARTBEAT_STALE_SEC}s.`
    );
  }

  // Keep the registry pointer until a shared purge has completed. A retry
  // after interruption must find the same pool, including on another host.
  const shared = plan.graphDatabase && graphPlacement(plan.graphDatabase, plan.repoId).repoId;
  if (plan.repoRowExists || shared) {
    // Serialize the confirmation against writer claims. Keep the marker
    // through registry cleanup so a failed purge can be retried safely.
    await reg.runTransaction(async txn => {
      const [[row]] = await txn.run({
        sql: 'SELECT graph_database, writer_epoch, active_job_id FROM repos WHERE repo_id = @repo',
        params: { repo: plan.repoId }, json: true,
      });
      if (!row || row.graph_database !== plan.graphDatabase || row.writer_epoch !== plan.writerEpoch ||
          (shared && row.active_job_id && row.active_job_id !== SHARED_PURGE)) {
        await releaseTransaction(txn);
        throw new Error('Graph placement or writer changed. Recheck the repository before dropping it.');
      }
      if (!shared) return releaseTransaction(txn);
      txn.update('repos', { repo_id: plan.repoId, active_job_id: SHARED_PURGE, updated_at: 'spanner.commit_timestamp()' });
      await txn.commit();
    });
  }
  if (shared && plan.graphDatabase) {
    const graph = await deps.openGraph(plan.graphDatabase);
    try {
      await graph.purgeSharedGraph(plan.repoId);
      onProgress?.('graph', 'repository rows purged from shared graph');
    } finally {
      await graph.close().catch(() => undefined);
    }
  }

  // 1 · Registry rows — children first, concurrent, repos row last.
  let registry: DropResult['registry'] = null;
  if (plan.repoRowExists || plan.counts.files + plan.counts.defs + plan.counts.refs + plan.counts.jobs > 0) {
    registry = await reg.purgeRepo(plan.repoId, (table, n) =>
      onProgress?.('registry', `${table}: ${n.toLocaleString('en-US')} rows deleted`)
    );
    onProgress?.('registry', 'repo record removed');
  } else {
    onProgress?.('registry', 'no registry rows (already purged)');
  }

  // 3 (shared tail) · Legacy unbind — stale spanner/registry blocks only; repoId/excludes
  //     survive. A helper because the graph step below has an early return.
  const finishUnbind = (): string[] => {
    const unboundKeys = deps.unbindRoot ? removeConfigKeys(deps.unbindRoot, ['spanner', 'registry']) : [];
    if (unboundKeys.length > 0) onProgress?.('local', `removed ${unboundKeys.join(' + ')} from spannercg.json (corpus settings kept)`);
    return unboundKeys;
  };

  // 2 · Graph database — wholesale. NOT_FOUND is a normal branch (a killed
  //     earlier drop, or a repo that never finished its first push).
  let graphDatabase: DropResult['graphDatabase'] = 'skipped';
  if (shared) return { registry, graphDatabase: 'purged', unboundKeys: finishUnbind() };
  if (plan.graphDatabase) {
    const store = await deps.openGraph(plan.graphDatabase);
    try {
      await store.dropDatabase();
      graphDatabase = 'dropped';
      onProgress?.('graph', `database ${plan.graphDatabase} dropped`);
    } catch (err) {
      const code = (err as { grpcCode?: number; code?: number }).grpcCode ?? (err as { code?: number }).code;
      if (code === 5) {
        graphDatabase = 'not-found';
        onProgress?.('graph', `database ${plan.graphDatabase} already gone`);
      } else {
        throw err;
      }
    } finally {
      await store.close().catch(() => undefined);
    }
    // "Dropped" must mean OBSERVABLY AND DURABLY gone. Two backend lies to
    // compensate (both probe-verified against Spanner Omni; real Cloud
    // Spanner drops are durable and takes the fast path):
    //   1. The drop is acknowledged while the teardown is still in flight —
    //      the name keeps answering briefly. Poll with FRESH handles (a
    //      cached session pool would lie) until it stops.
    //   2. The teardown can be LAZY: the name vanishes, but a same-name
    //      CreateDatabase re-attaches the old storage wholesale — the
    //      rebuild ritual then fences against the resurrected epoch and
    //      dies with "superseded at claim time". Burn the zombie down:
    //      create-probe the name; if the repo's fence key answers, that is
    //      the old database back — drop it (a real drop now: the teardown
    //      state has cleared) and repeat. Once a create-probe comes back
    //      verified-clean (0 nodes, no segments, null fence), close it WITHOUT dropping
    //      it again: on Spanner Omni, a final dropDatabase() here would arm
    //      another lazy background teardown that races with an immediate
    //      same-name `spannercg index` (deleting the database mid-push or
    //      swallowing its CreateDatabase). Leaving the verified-empty shell
    //      guarantees zero pending lazy teardown and converges immediately.
    if (graphDatabase === 'dropped') {
      const grpcCode = (err: unknown): number | undefined =>
        (err as { grpcCode?: number; code?: number }).grpcCode ?? (err as { code?: number }).code;
      const meta = (s: SpannerStore) => s as unknown as { getMetadata(k: string): Promise<string | null> };
      const waitNameGone = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) {
          const probe = await deps.openGraph(plan.graphDatabase!);
          try {
            await meta(probe).getMetadata('schema_version');
          } catch (err) {
            await probe.close().catch(() => undefined);
            if (grpcCode(err) === 5) return; // gone
            throw err;
          }
          await probe.close().catch(() => undefined);
          await new Promise((r) => setTimeout(r, 500));
        }
      };
      await waitNameGone();
      if (deps.createGraph) {
        const fenceKey = `writer_epoch:${plan.repoId}`;
        for (let cycle = 0; cycle < 5; cycle++) {
          let probe: SpannerStore;
          try {
            probe = await deps.createGraph(plan.graphDatabase);
          } catch (err) {
            if (grpcCode(err) === 6) { probe = await deps.openGraph(plan.graphDatabase); }
            else { await new Promise((r) => setTimeout(r, 750)); continue; } // swallowed create — retry
          }
          let residue: string | null;
          try {
            const fence = await meta(probe).getMetadata(fenceKey);
            if (fence !== null) {
              residue = `stale writer fence, epoch ${fence}`;
            } else {
              const counts = await (probe as unknown as { getNodeAndEdgeCount(): Promise<{ nodes: number }> }).getNodeAndEdgeCount();
              residue = counts.nodes > 0 ? `${counts.nodes} old graph rows`
                : await probe.hasStoredSegments() ? 'old graph segments' : null;
            }
          } catch (err) {
            await probe.close().catch(() => undefined);
            if (grpcCode(err) === 5) { await new Promise((r) => setTimeout(r, 750)); continue; } // create swallowed by the teardown
            throw err;
          }
          if (residue === null) {
            // Clean create: the old storage is truly ash. Close the verified-
            // empty probe shell without dropping it again — dropping it here
            // would arm another lazy background teardown on Spanner Omni that
            // races with an immediate same-name `spannercg index`.
            await probe.close().catch(() => undefined);
            onProgress?.(
              'graph',
              `verified clean (${plan.graphDatabase} — empty database shell kept for re-index on Omni)`
            );
            return { registry, graphDatabase, unboundKeys: finishUnbind() };
          }
          onProgress?.('graph', `database ${plan.graphDatabase} resurrected by the backend (${residue}) — dropping again`);
          await probe.dropDatabase();
          await probe.close().catch(() => undefined);
          await waitNameGone();
        }
        throw new Error(
          `Dropping "${plan.graphDatabase}" did not stick: the backend keeps bringing the old database back. ` +
          `Retry the drop; if it keeps happening, the local Spanner Omni container is in a bad state and needs attention.`
        );
      }
    }
  }

  return { registry, graphDatabase, unboundKeys: finishUnbind() };
}

/** Convenience for the CLI: SpannerStore.open bound to a backend config with
 *  the database swapped per plan. */
export function graphOpener(cfg: SpannerBackendConfig): (database: string) => Promise<SpannerStore> {
  return async (database: string) => SpannerStore.open({ ...cfg, database });
}

/** The create-side sibling of graphOpener — feeds the drop-verification
 *  (zombie-burn) loop in executeDropRepo. */
export function graphCreator(cfg: SpannerBackendConfig): (database: string) => Promise<SpannerStore> {
  return async (database: string) => SpannerStore.create({ ...cfg, database });
}
