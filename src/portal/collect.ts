/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Portal data collector.
 *
 * Two layers, mirroring the module's contract (see types.ts):
 *   - `buildPortalData(sources)` is PURE-ish orchestration: it assembles a
 *     `PortalData` snapshot from injected reads (registry rows + a per-repo
 *     graph sample). No Spanner client here, so it is unit-testable with fakes.
 *   - `collectPortalData(cfg)` is the thin real adapter that opens a
 *     `RegistryStore` + a `SpannerStore` per repo and feeds `buildPortalData`.
 *
 * A repo whose graph DB is unreachable still renders — its registry-side
 * identity/freshness/jobs/status are always present; only scale/quality/shape
 * degrade to "—". Nothing here touches the hot push path.
 */

import type { GraphStats } from '../types';
import {
  RegistryStore,
  type RegistryConfig,
  type RegistryRepoRow,
  type RegistryJobRow,
  type RegistryJobEventRow,
} from '../registry/registry-store';
import { SpannerStore } from '../db/spanner-store';
import { readStatusSummary } from '../registry/status-summary';
import {
  DEFAULT_OMNI_ENDPOINT,
  fromConnectionProfile,
  isOmniConfig,
  toConnectionProfile,
  type SpannerBackendKind,
} from '../db/connection-profile';
import {
  ageLabel,
  deriveStatus,
  durationSec,
  languageCoverage,
  pct,
  tsToMs,
} from './metrics';
import type {
  InstanceSummary,
  JobSummary,
  PortalData,
  RepoStatus,
  RepoSummary,
} from './types';

/** One repo's graph-DB sample — everything scale/quality/shape needs. `null`
 *  from a source means that graph DB was unreachable; the repo still renders. */
export interface GraphSample {
  stats: GraphStats;
  unresolvedRefs: number | null;
  /** Distinct names in the backlog (occurrences vs unique symbols). */
  unresolvedDistinct: number | null;
  /** Biggest contributors to the gaps backlog (name → count), largest first. */
  topUnresolvedRefs: Array<{ name: string; count: number }>;
  /** Provenance split over the VERIFIABLE kinds only (calls + references) —
   *  the same scope as the SCIP-covered metric, so the ratio bar and the
   *  headline percentage tell one story. Structural kinds (contains,
   *  imports, …) are excluded: SCIP can never produce them, and counting
   *  them made the unverified share look ~2× larger than the metric. */
  edgesByProvenance: Array<{ provenance: string; count: number }>;
  dominantFile: { path: string; edgeCount: number } | null;
  /** MAX(files.indexed_at) — the graph's own freshness stamp. */
  indexedAtMs: number | null;
  schemaVersion: number | null;
}

/** Injected reads. The real adapter backs these with Spanner; tests fake them. */
export interface PortalSources {
  instance: {
    backend?: SpannerBackendKind;
    endpoint?: string | null;
    project: string | null;
    instance: string;
    registryDatabase: string;
    edition?: string | null;
    processingUnits?: number | null;
  };
  nowMs: number;
  listRepos(): Promise<RegistryRepoRow[]>;
  listRecentJobs(repoId: string): Promise<RegistryJobRow[]>;
  getJobEvents(repoId: string, jobId: string): Promise<RegistryJobEventRow[]>;
  /** Sample a repo's graph DB; `null` when unreachable. */
  sampleGraph(repo: RegistryRepoRow): Promise<GraphSample | null>;
}

/** Dirs the scanner always drops — surfaced so "why isn't X indexed" is
 *  answerable from the portal without reading source. */
const BUILTIN_EXCLUSIONS = [
  'node_modules', 'dist', 'build', 'out', 'target', 'vendor', '.git',
  '.spannercg', 'coverage', '.next', '.nuxt', '.venv', '__pycache__',
];

function heartbeatAgeSec(heartbeatIso: string | null, nowMs: number): number | null {
  const ms = tsToMs(heartbeatIso);
  return ms == null ? null : Math.max(0, Math.round((nowMs - ms) / 1000));
}

function toJobSummary(row: RegistryJobRow, nowMs: number): JobSummary {
  const createdMs = tsToMs(row.created_at) ?? nowMs;
  const finishedMs = tsToMs(row.finished_at);
  return {
    jobId: row.job_id,
    kind: row.kind,
    state: row.state,
    targetShaShort: (row.target_sha ?? '').slice(0, 8),
    createdAtMs: createdMs,
    finishedAtMs: finishedMs,
    durationSec: durationSec(createdMs, finishedMs),
    heartbeatAgeSec: heartbeatAgeSec(row.heartbeat_at, nowMs),
    worker: row.worker,
    artifactCarried: !!row.artifact_uri,
    error: row.error_stage || row.error_message
      ? { stage: row.error_stage, message: row.error_message }
      : null,
  };
}

/** Terminal job states never carry a live heartbeat. */
const TERMINAL = new Set(['DONE', 'FAILED', 'ABANDONED']);

async function buildRepo(row: RegistryRepoRow, src: PortalSources, overview: boolean): Promise<RepoSummary> {
  const { nowMs } = src;
  const published = overview ? readStatusSummary(row) : null;
  const jobRows = published ? [] : await src.listRecentJobs(row.repo_id).catch(() => [] as RegistryJobRow[]);
  const jobs = jobRows.map((j) => toJobSummary(j, nowMs));

  // The active (non-terminal) job, else the most recent — it drives status +
  // gets its state-transition timeline hydrated.
  const active = jobs.find((j) => !TERMINAL.has(j.state)) ?? null;
  const latest = active ?? jobs[0] ?? null;
  if (latest) {
    try {
      const events = await src.getJobEvents(row.repo_id, latest.jobId);
      latest.timeline = events.map((e) => ({
        toState: e.to_state,
        atMs: tsToMs(e.at_time) ?? nowMs,
        detail: e.detail,
      }));
    } catch {
      /* timeline is best-effort — the strip just renders from state alone */
    }
  }

  // Last successful index — freshness anchor.
  const lastDone = jobs.find((j) => j.state === 'DONE') ?? null;

  const sample = published ? null : await src.sampleGraph(row).catch(() => null);
  const stats = sample?.stats ?? null;

  // "Last successful index" anchors freshness — null when nothing ever
  // committed. The graph's own MAX(indexed_at) only fills a completed job whose
  // finished_at is missing; it never invents a timestamp for a 'never' repo.
  const indexedAtMs = published?.indexedAtMs ?? (lastDone ? (lastDone.finishedAtMs ?? sample?.indexedAtMs ?? null) : null);
  const activeHeartbeat = active?.heartbeatAgeSec ?? null;

  const status: RepoStatus = deriveStatus({
    latestState: published ? 'DONE' : latest?.state ?? null,
    heartbeatAgeSec: activeHeartbeat,
    indexedAtMs,
    nowMs,
  });

  // ── quality (the differentiator) ──
  const prov = sample?.edgesByProvenance ?? [];
  const scipEdges = prov.find((p) => p.provenance === 'scip')?.count ?? 0;
  // SCIP only ever emits `calls` and `references`, and the sampler scopes
  // edgesByProvenance to exactly those kinds — so the split IS the metric:
  // scip / total-of-scoped (valkey: 80.9% vs a misleading 62.9% over all
  // edges). The ratio bar renders the same rows, so bar and headline agree.
  const verifiableEdges = prov.reduce((s, p) => s + p.count, 0);
  const compilerVerifiedPct = published ? published.verified : pct(scipEdges, verifiableEdges);
  // Resolved references = every edge that came from resolving a name usage:
  // ALL kinds except the purely-structural `contains` (parent→child, which
  // never went through resolution and has no unresolved counterpart). The old
  // numerator counted only `references`-kind edges while the denominator's
  // unresolved is ~98% calls — comparing resolved-references against
  // unresolved-CALLS, which made resolution look far worse than it is (valkey
  // read 41% unresolved; the like-for-like figure is ~18%).
  const resolvedRefs = Object.entries(stats?.edgesByKind ?? {})
    .reduce((s, [kind, c]) => (kind === 'contains' ? s : s + c), 0);
  const unresolved = sample?.unresolvedRefs ?? null;
  const refResolutionPct = unresolved != null && resolvedRefs + unresolved > 0
    ? pct(resolvedRefs, resolvedRefs + unresolved)
    : null;
  const hasScip = (compilerVerifiedPct ?? 0) > 0;
  const languages = row.languages ?? [];

  // ── scale + shape ──
  const nodes = published?.nodes ?? stats?.nodeCount ?? 0;
  const edges = published?.edges ?? stats?.edgeCount ?? 0;
  const files = published?.files ?? stats?.fileCount ?? 0;
  const nodesByKind = stats
    ? Object.entries(stats.nodesByKind).map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count)
    : [];
  const edgesByKind = stats
    ? Object.entries(stats.edgesByKind).map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count)
    : [];
  const filesByLanguage = Object.entries(published?.languages ?? stats?.filesByLanguage ?? {})
    .map(([language, f]) => ({ language, files: f })).sort((a, b) => b.files - a.files);

  return {
    ...(published && { overviewOnly: true as const }),
    identity: {
      repoId: row.repo_id,
      gitRemote: row.git_remote,
      defaultBranch: row.default_branch,
      graphDatabase: row.graph_database,
      updatedAt: row.updated_at,
      languages,
      artifactPolicy: row.artifact_policy,
      extractorVersion: row.extractor_version,
    },
    freshness: {
      headShaShort: row.head_sha ? row.head_sha.slice(0, 8) : null,
      headShaFull: row.head_sha,
      indexedAtMs,
      ageLabel: ageLabel(indexedAtMs, nowMs),
      schemaVersion: sample?.schemaVersion ?? null,
      activeHeartbeatAgeSec: activeHeartbeat,
    },
    scale: {
      nodes,
      edges,
      files,
      indexedBytes: 0,
      approxLoc: null,
      edgesPerNode: nodes > 0 ? Math.round((edges / nodes) * 100) / 100 : 0,
      filesByLanguage,
    },
    quality: {
      scipCoveragePct: null,
      scipCoveredFiles: null,
      edgesByProvenance: prov,
      compilerVerifiedPct,
      refResolutionPct,
      unresolvedRefs: unresolved,
      unresolvedDistinct: sample?.unresolvedDistinct ?? null,
      topUnresolvedRefs: sample?.topUnresolvedRefs ?? [],
      languageCoverage: languageCoverage(languages, new Set(hasScip ? languages : [])),
    },
    shape: {
      nodesByKind,
      edgesByKind,
      dominantFile: sample?.dominantFile ?? null,
    },
    scope: {
      indexedTree: [],
      excludePatterns: [],
      includePatterns: [],
      builtinExclusions: BUILTIN_EXCLUSIONS,
    },
    jobs,
    status,
  };
}

/** Assemble the whole snapshot from injected reads. Pure of any Spanner client. */
export async function buildPortalData(src: PortalSources, overview = false): Promise<PortalData> {
  const rows = await src.listRepos();
  // Legacy, failed and in-flight rows need live reads. Bound open graph clients
  // even on a completely unmigrated fleet and preserve registry order.
  const repos: RepoSummary[] = [];
  for (let i = 0; i < rows.length; i += 8) {
    repos.push(...await Promise.all(rows.slice(i, i + 8).map((r) => buildRepo(r, src, overview))));
  }

  const reposByStatus = {
    indexing: 0, healthy: 0, stale: 0, failed: 0, never: 0, wedged: 0,
  } as Record<RepoStatus, number>;
  let totalNodes = 0, totalEdges = 0, totalFiles = 0, totalBytes = 0;
  for (const repo of repos) {
    reposByStatus[repo.status]++;
    totalNodes += repo.scale.nodes;
    totalEdges += repo.scale.edges;
    totalFiles += repo.scale.files;
    totalBytes += repo.scale.indexedBytes;
  }

  const isOmni = isOmniConfig(src.instance);
  const instance: InstanceSummary = {
    backend: isOmni ? 'omni' : 'cloud',
    ...(isOmni ? { endpoint: src.instance.endpoint ?? DEFAULT_OMNI_ENDPOINT } : {}),
    project: isOmni ? null : (src.instance.project ?? '—'),
    instance: src.instance.instance,
    registryDatabase: src.instance.registryDatabase,
    edition: src.instance.edition ?? (isOmni ? 'OMNI' : null),
    processingUnits: isOmni ? null : (src.instance.processingUnits ?? null),
    repoCount: repos.length,
    totalNodes,
    totalEdges,
    totalFiles,
    totalIndexedBytes: totalBytes,
    reposByStatus,
  };

  return { instance, repos, generatedAtMs: src.nowMs };
}

/** Real adapter: open the registry + a graph store per repo, sample each, and
 *  build the snapshot. `nowMs` is injected so the caller stamps a single clock
 *  across the whole snapshot. */
export async function collectPortalData(
  cfg: {
    registry: RegistryConfig; project: string | null; nowMs: number;
    repoId?: string; overview?: boolean; limit?: number; after?: string;
  },
): Promise<PortalData> {
  const registry = RegistryStore.open(cfg.registry);
  const isOmni = isOmniConfig(cfg.registry);
  let page: PortalData['page'];
  const sources: PortalSources = {
    instance: {
      backend: isOmni ? 'omni' : 'cloud',
      endpoint: isOmni ? (cfg.registry.endpoint ?? DEFAULT_OMNI_ENDPOINT) : null,
      project: isOmni ? null : cfg.project,
      instance: cfg.registry.instance,
      registryDatabase: cfg.registry.database ?? 'codegraph-registry',
      edition: isOmni ? 'OMNI' : null,
      processingUnits: null,
    },
    nowMs: cfg.nowMs,
    listRepos: async () => {
      if (cfg.repoId !== undefined) {
        const row = await registry.getRepo(cfg.repoId);
        return row ? [row] : [];
      }
      if (cfg.limit !== undefined || cfg.after !== undefined) {
        const limit = cfg.limit ?? 100;
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Expected --limit between 1 and 1000');
        const rows = await registry.listStatusPage(cfg.after ?? '', limit + 1);
        page = { limit, nextAfter: rows.length > limit ? rows[limit - 1]!.repo_id : null };
        return rows.slice(0, limit);
      }
      return registry.listRepos(cfg.overview);
    },
    listRecentJobs: (repoId) => registry.listRecentJobs(repoId),
    getJobEvents: (repoId, jobId) => registry.getJobEvents(repoId, jobId),
    sampleGraph: (repo) => sampleGraphDb(repo, cfg.registry),
  };
  try {
    const data = await buildPortalData(sources, !!cfg.overview && cfg.repoId === undefined);
    if (page) data.page = page;
    return data;
  } finally {
    await registry.close().catch(() => {});
  }
}

/** Open one repo's graph DB (same instance, its own database) and pull
 *  the scale/quality/shape sample. Returns null — never throws — so one wedged
 *  repo can't sink the whole portal. */
async function sampleGraphDb(
  repo: RegistryRepoRow,
  reg: RegistryConfig,
): Promise<GraphSample | null> {
  let store: SpannerStore | null = null;
  try {
    store = SpannerStore.open({
      ...fromConnectionProfile(toConnectionProfile(reg)),
      database: repo.graph_database,
      repoId: repo.repo_id,
    });
    const [stats, unresolvedRefs, unresolvedDistinct, topUnresolvedRefs, prov, dominant, indexedAtMs, schemaRaw] = await Promise.all([
      store.getStats(),
      store.getUnresolvedReferencesCount().catch(() => null),
      store.getUnresolvedDistinctCount().catch(() => null),
      store.getTopUnresolvedRefNames(10).catch(() => [] as Array<{ name: string; count: number }>),
      store.getEdgeProvenanceCounts(['calls', 'references']).catch(() => [] as Array<{ provenance: string; count: number }>),
      store.getDominantFile().catch(() => null),
      store.getLastIndexedAt().catch(() => null),
      store.getMetadata('schema_version').catch(() => null),
    ]);
    return {
      stats,
      unresolvedRefs,
      unresolvedDistinct,
      topUnresolvedRefs,
      edgesByProvenance: prov,
      dominantFile: dominant ? { path: dominant.filePath, edgeCount: dominant.edgeCount } : null,
      indexedAtMs,
      schemaVersion: schemaRaw != null ? Number(schemaRaw) || null : null,
    };
  } catch {
    return null;
  } finally {
    if (store) await store.close().catch(() => {});
  }
}
