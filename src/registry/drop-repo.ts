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
 * re-index uses the same corpus).
 *
 * Split as plan (reads) / execute (writes) so the CLI can show exactly what
 * dies and gate on a typed confirmation, and so tests drive both halves
 * directly. The live-writer refusal is enforced in execute as well — defense
 * in depth, not just prompt-layer politeness.
 */

import type { IRegistryStore } from '../storage/registry';
import { isNotFound, isAlreadyExists } from '../storage/errors';
import { SpannerStore } from '../db/spanner-store';
import { isPostgresBackendConfig } from '../db/pg-config';
import { openGraphStore, createGraphStore } from '../storage/factory';
import type { RemoteBackendConfig } from '../storage/remote-graph';

/** What the drop path needs from a graph store: either engine's drop (`dropDatabase` on
 *  Spanner, `dropGraph` on both) plus close. Kept structural so test fakes stay valid. */
export interface DropGraphHandle {
  close(): Promise<void>;
  dropDatabase?(): Promise<void>;
  dropGraph?(): Promise<void>;
}

function dropGraphOf(store: DropGraphHandle): Promise<void> {
  if (typeof store.dropDatabase === 'function') return store.dropDatabase();
  if (typeof store.dropGraph === 'function') return store.dropGraph();
  return Promise.reject(new Error('graph store has no drop operation'));
}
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
  counts: { files: number; defs: number; refs: number; jobs: number };
  /** Non-terminal job with a FRESH heartbeat → refuse to drop. */
  liveWriter: { jobId: string; state: string; heartbeatAgeSec: number } | null;
}

export async function planDropRepo(
  reg: IRegistryStore,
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
    counts,
    liveWriter,
  };
}

export interface DropResult {
  registry: { refs: number; defs: number; files: number; jobs: number } | null; // null = no row (already purged)
  graphDatabase: 'dropped' | 'not-found' | 'skipped';
  unboundKeys: string[];
}

export async function executeDropRepo(deps: {
  reg: IRegistryStore;
  /** Opens the graph store for the plan's database; injected so tests fake it. */
  openGraph: (database: string) => Promise<DropGraphHandle>;
  /** CREATES the graph database — used only to verify the drop actually
   *  stuck (see the zombie-burn loop below). Optional: without it the
   *  verification is skipped, which is fine against real Cloud Spanner. */
  createGraph?: (database: string) => Promise<DropGraphHandle>;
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
  if (plan.graphDatabase) {
    const store = await deps.openGraph(plan.graphDatabase);
    try {
      await dropGraphOf(store);
      graphDatabase = 'dropped';
      onProgress?.('graph', `database ${plan.graphDatabase} dropped`);
    } catch (err) {
      if (isNotFound(err)) {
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
    //      verified-clean (0 nodes, null fence), close it WITHOUT dropping
    //      it again: on Spanner Omni, a final dropDatabase() here would arm
    //      another lazy background teardown that races with an immediate
    //      same-name `spannercg index` (deleting the database mid-push or
    //      swallowing its CreateDatabase). Leaving the verified-empty shell
    //      guarantees zero pending lazy teardown and converges immediately.
    if (graphDatabase === 'dropped') {
      const meta = (s: DropGraphHandle) => s as unknown as { getMetadata(k: string): Promise<string | null> };
      const waitNameGone = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) {
          const probe = await deps.openGraph(plan.graphDatabase!);
          try {
            await meta(probe).getMetadata('schema_version');
          } catch (err) {
            await probe.close().catch(() => undefined);
            if (isNotFound(err)) return; // gone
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
          let probe: DropGraphHandle;
          try {
            probe = await deps.createGraph(plan.graphDatabase);
          } catch (err) {
            if (isAlreadyExists(err)) { probe = await deps.openGraph(plan.graphDatabase); }
            else { await new Promise((r) => setTimeout(r, 750)); continue; } // swallowed create — retry
          }
          let residue: string | null;
          try {
            const fence = await meta(probe).getMetadata(fenceKey);
            if (fence !== null) {
              residue = `stale writer fence, epoch ${fence}`;
            } else {
              const counts = await (probe as unknown as { getNodeAndEdgeCount(): Promise<{ nodes: number }> }).getNodeAndEdgeCount();
              residue = counts.nodes > 0 ? `${counts.nodes} old graph rows` : null;
            }
          } catch (err) {
            await probe.close().catch(() => undefined);
            if (isNotFound(err)) { await new Promise((r) => setTimeout(r, 750)); continue; } // create swallowed by the teardown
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
          await dropGraphOf(probe);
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
export function graphOpener(cfg: RemoteBackendConfig): (database: string) => Promise<DropGraphHandle> {
  if (isPostgresBackendConfig(cfg)) return async (database: string) => openGraphStore({ ...cfg, schema: database });
  return async (database: string) => SpannerStore.open({ ...cfg, database });
}

/** The create-side sibling of graphOpener — feeds the drop-verification
 *  (zombie-burn) loop in executeDropRepo. */
export function graphCreator(cfg: RemoteBackendConfig): (database: string) => Promise<DropGraphHandle> {
  if (isPostgresBackendConfig(cfg)) return async (database: string) => createGraphStore({ ...cfg, schema: database });
  return async (database: string) => SpannerStore.create({ ...cfg, database });
}
