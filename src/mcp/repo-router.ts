/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * RepoRouter — serves any repo indexed on the Spanner instance by NAME
 * (E3 / task #54, CUJ-B/C). Given a registry, it lists the served repos,
 * resolves a caller's short name to one of them, and opens a read-only
 * SpannerCG bound to that repo's graph database (no checkout required — bodies
 * come from the E3 stored content).
 *
 * Name resolution is lenient and never guesses (maintainer-approved):
 *   1. exact repo_id;
 *   2. unique partial (ends-with / contains) — "intellij" → "jetbrains/intellij";
 *   3. ambiguous → return the candidates, never pick.
 *
 * Handles are cached per repo and evicted when idle (multiplexed sessions make
 * each repo cheap; a hard ceiling bounds the worst case). Read-only by
 * construction: openAttachedFromConfig wires only the query layers.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as os from 'os';
import * as path from 'path';
import type { CodeGraph } from '../index';
import { scopeGraphConfig } from '../db/attach-resolver';
import type { RegistryBackendConfig, SpannerBackendConfig } from '../db/spanner-config';
import type { RegistryRepoRow, RegistryStore } from '../registry/registry-store';
import {
  formatSpannerBackendLabel,
  fromConnectionProfile,
  isOmniConfig,
  toConnectionProfile,
} from '../db/connection-profile';

export interface RepoRouterDeps {
  listRepos?: () => Promise<RegistryRepoRow[]>;
  getRepo?: (repoId: string) => Promise<RegistryRepoRow | null>;
  openGraph?: (cfg: SpannerBackendConfig, displayRoot: string) => Promise<CodeGraph>;
  /** Override the freshness TTL (ms) before `resolve()` re-queries the catalog
   *  for an already-open repo handle. Defaults to `SPANNERCG_REPO_RESOLVE_TTL_MS` (5,000ms). */
  resolveFreshnessTtlMs?: number;
}

export interface RepoInfo {
  repoId: string;
  graphDatabase: string;
  headSha: string | null;
  languages: string[] | null;
  updatedAt: string; // ISO commit timestamp
}

export type RepoResolution =
  | { ok: true; repo: RepoInfo }
  | { ok: false; reason: 'unknown'; candidates: RepoInfo[] }
  | { ok: false; reason: 'ambiguous'; candidates: RepoInfo[] };

/**
 * Pure name → repo resolution over a known repo list. Exposed for direct
 * testing without a registry.
 */
export function resolveRepoName(name: string, repos: RepoInfo[]): RepoResolution {
  const want = name.trim();
  if (!want) return { ok: false, reason: 'unknown', candidates: repos };

  // 1. exact repo_id
  const exact = repos.find((r) => r.repoId === want);
  if (exact) return { ok: true, repo: exact };

  // Case-insensitive comparisons for the partial matches.
  const lw = want.toLowerCase();
  const exactCi = repos.filter((r) => r.repoId.toLowerCase() === lw);
  if (exactCi.length === 1) return { ok: true, repo: exactCi[0]! };

  // 2. unique partial: prefer a segment/suffix match, then a contains match.
  //    "intellij" → "jetbrains/intellij-community" via last-segment/suffix.
  const seg = repos.filter((r) => {
    const id = r.repoId.toLowerCase();
    const last = id.split('/').pop() ?? id;
    return last === lw || last.startsWith(lw) || id.endsWith('/' + lw);
  });
  if (seg.length === 1) return { ok: true, repo: seg[0]! };
  if (seg.length > 1) return { ok: false, reason: 'ambiguous', candidates: seg };

  const contains = repos.filter((r) => r.repoId.toLowerCase().includes(lw));
  if (contains.length === 1) return { ok: true, repo: contains[0]! };
  if (contains.length > 1) return { ok: false, reason: 'ambiguous', candidates: contains };

  return { ok: false, reason: 'unknown', candidates: repos };
}

function repoInfo(row: RegistryRepoRow): RepoInfo {
  return {
    repoId: row.repo_id,
    graphDatabase: row.graph_database,
    headSha: row.head_sha ?? null,
    languages: row.languages ?? null,
    updatedAt: row.updated_at,
  };
}

interface Handle {
  key: string;
  repoId: string;
  graph: Promise<CodeGraph>;
  cg?: CodeGraph;
  lastUsed: number;
  leases: number;
}

const LIST_TTL_MS = Number(process.env.SPANNERCG_REPO_LIST_TTL_MS ?? 60_000);
const RESOLVE_FRESHNESS_TTL_MS = Number(process.env.SPANNERCG_REPO_RESOLVE_TTL_MS ?? 5_000);
const HANDLE_IDLE_MS = Number(process.env.SPANNERCG_REPO_IDLE_MS ?? 30 * 60_000);
const ceiling = Number(process.env.SPANNERCG_REPO_HANDLE_CEILING);
const HANDLE_CEILING = Number.isInteger(ceiling) && ceiling > 0 ? ceiling : 64;
// A registry read that never answers (unreachable endpoint) must NOT hang a
// cross-repo tool call for the 120s Spanner RPC deadline — bound it so the
// call fails fast into success-shaped outage guidance.
const LIST_TIMEOUT_MS = Number(process.env.SPANNERCG_REPO_LIST_TIMEOUT_MS ?? 8_000);

/** Registry read didn't answer in time / at all — surfaced success-shaped by
 *  the tool layer (an environmental condition, not a malfunction). */
export class RegistryUnavailableError extends Error {}
export class RepoBusyError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (!(ms > 0)) return p;
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new RegistryUnavailableError(`registry read timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export class RepoRouter {
  private listCache: { at: number; repos: RepoInfo[] } | null = null;
  private listInFlight: Promise<RepoInfo[]> | null = null;
  private handles = new Map<string, Handle>();
  private readonly leases = new AsyncLocalStorage<Set<Handle>>();
  private readonly exact = new Map<string, { at: number; repo: RepoInfo }>();
  private readonly resolving = new Map<string, Promise<RepoResolution>>();
  private store?: RegistryStore;
  private closed = false;

  /** @param reg registry coordinates (instance + optional project/db/endpoint).
   *  Only COORDS — a committed `registry` block's `repoId` rides along
   *  harmlessly, and the machine-config path (engineer-attach, CUJ J3) has no
   *  repoId at all: the router serves the whole instance, not one repo. */
  constructor(
    private readonly reg: Omit<RegistryBackendConfig, 'repoId'> & { repoId?: string },
    private readonly deps?: RepoRouterDeps
  ) {}

  /** The instance the router serves, for display (`omni @ <endpoint>` on Omni). */
  get instanceLabel(): string {
    return isOmniConfig(this.reg) ? formatSpannerBackendLabel(this.reg) : this.reg.instance;
  }

  /** Kick off a background list fetch so the served-repo list is warm by the
   *  time `initialize` wants it — WITHOUT blocking anything (respond-fast
   *  contract #172: never make a Spanner read gate startup). Fire-and-forget. */
  warm(): void {
    this.listRepos().catch(() => undefined);
  }

  /** The cached repo list if one is warm, else null. Synchronous — for the
   *  initialize instructions, which must not await a registry read. */
  cachedRepos(): RepoInfo[] | null {
    return this.listCache ? this.listCache.repos : null;
  }

  /** Served repos, newest activity first. Cached briefly so a burst of tool
   *  calls in one session shares one registry round trip; a miss (unknown
   *  repo) or freshness check on an open handle refreshes so a just-added or
   *  just-synced repo self-heals immediately. */
  async listRepos(force = false): Promise<RepoInfo[]> {
    const now = nowMs();
    if (!force && this.listCache && now - this.listCache.at < LIST_TTL_MS) return this.listCache.repos;
    if (this.listInFlight) return this.listInFlight;

    const p = this.fetchRepos();
    this.listInFlight = p;
    try {
      return await p;
    } finally {
      if (this.listInFlight === p) this.listInFlight = null;
    }
  }

  /** Reuse a single client and its sessions for all directory and point reads. */
  private async registry(): Promise<RegistryStore> {
    const { RegistryStore } = await import('../registry/registry-store');
    if (this.closed) throw new RegistryUnavailableError('Registry closed');
    return this.store ??= RegistryStore.open(this.reg);
  }

  private unavailable(err: unknown): RegistryUnavailableError {
    return new RegistryUnavailableError(
      `The shared instance's registry (${this.instanceLabel}) is unreachable right now: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  private async fetchRepos(): Promise<RepoInfo[]> {
    try {
      const request = this.deps?.listRepos?.() ?? (await this.registry()).listRepos();
      const repos = (await withTimeout(request, LIST_TIMEOUT_MS)).map(repoInfo);
      this.listCache = { at: nowMs(), repos };
      this.exact.clear();
      return repos;
    } catch (err) {
      // Cloud can ride out transient outages. A stopped local Omni server
      // must surface immediately rather than serve stale directory entries.
      if (this.listCache && !isOmniConfig(this.reg)) return this.listCache.repos;
      throw this.unavailable(err);
    }
  }

  async resolve(name: string): Promise<RepoResolution> {
    const id = name.trim();
    const pending = this.resolving.get(id);
    if (pending) return pending;
    const request = this.lookup(id);
    this.resolving.set(id, request);
    try { return await request; } finally { this.resolving.delete(id); }
  }

  private async lookup(id: string): Promise<RepoResolution> {
    const ttl = this.deps?.resolveFreshnessTtlMs ?? RESOLVE_FRESHNESS_TTL_MS;
    const cached = this.exact.get(id);
    if (cached && nowMs() - cached.at < ttl) return { ok: true, repo: cached.repo };

    // Production and point-aware adapters resolve canonical IDs without
    // reading the directory. Keep list-only adapters for older clients.
    if (id && (!this.deps?.listRepos || this.deps.getRepo)) {
      let row: RegistryRepoRow | null;
      try {
        const request = this.deps?.getRepo?.(id) ?? (await this.registry()).getRepo(id);
        row = await withTimeout(request, LIST_TIMEOUT_MS);
      } catch (err) {
        if (!isOmniConfig(this.reg)) {
          if (cached) return { ok: true, repo: cached.repo };
          if (this.listCache) return resolveRepoName(id, this.listCache.repos);
        }
        throw this.unavailable(err);
      }
      this.exact.delete(id);
      if (row) {
        const repo = repoInfo(row);
        if (this.exact.size >= HANDLE_CEILING) this.exact.delete(this.exact.keys().next().value!);
        this.exact.set(id, { at: nowMs(), repo });
        return { ok: true, repo };
      }
      // A point miss is authoritative even if the old list still names a
      // deleted repo. Don't resurrect it from the stale Cloud fallback.
      if (this.listCache?.repos.some(r => r.repoId === id)) this.listCache = null;
    }

    const prior = this.listCache;
    const result = resolveRepoName(id, await this.listRepos());
    if (prior && nowMs() - prior.at < LIST_TTL_MS && this.listCache === prior && (
      (!result.ok && result.reason === 'unknown') ||
      (result.ok && nowMs() - prior.at >= ttl && [...this.handles.values()].some(h => h.repoId === result.repo.repoId))
    )) return resolveRepoName(id, await this.listRepos(true));
    return result;
  }

  /** Keep every graph opened by this MCP call alive through its last await. */
  async withHandles<T>(fn: () => Promise<T>): Promise<T> {
    const held = new Set<Handle>();
    try {
      return await this.leases.run(held, fn);
    } finally {
      for (const h of held) {
        h.leases--;
        if (this.closed && !h.leases && h.cg) this.dispose(h);
      }
      held.clear();
    }
  }

  /** Reserve capacity before awaiting a cold open. Concurrent callers for
   * the same generation share both a reservation and a single promise. */
  async open(repo: RepoInfo): Promise<CodeGraph> {
    if (this.closed) throw new Error('Repo router closed');
    const key = JSON.stringify([repo.repoId, repo.graphDatabase, repo.updatedAt]);
    let h = this.handles.get(key);
    if (!h) {
      const now = nowMs();
      let oldest: Handle | undefined;
      for (const candidate of this.handles.values()) {
        if (candidate.leases || !candidate.cg) continue;
        if (candidate.repoId === repo.repoId || now - candidate.lastUsed > HANDLE_IDLE_MS) {
          this.dispose(candidate);
        } else if (!oldest || candidate.lastUsed < oldest.lastUsed) {
          oldest = candidate;
        }
      }
      if (this.handles.size >= HANDLE_CEILING) {
        if (!oldest) throw new RepoBusyError('All graph handles are in use. Retry shortly.');
        this.dispose(oldest);
      }
      h = { key, repoId: repo.repoId, lastUsed: now, leases: 0, graph: this.openGraph(repo) };
      this.handles.set(key, h);
      const handle = h;
      handle.graph.then(cg => {
        handle.cg = cg;
        if (this.closed && !handle.leases) this.dispose(handle);
      }, () => this.handles.delete(key));
    }
    h.lastUsed = nowMs();
    const held = this.leases.getStore();
    if (held && !held.has(h)) {
      held.add(h);
      h.leases++;
    }
    return h.graph;
  }

  private async openGraph(repo: RepoInfo): Promise<CodeGraph> {
    const cfg = scopeGraphConfig({
      ...fromConnectionProfile(toConnectionProfile(this.reg)),
      database: repo.graphDatabase,
    }, repo.repoId);
    const displayRoot = path.join(
      os.tmpdir(),
      'spannercg-remote',
      repo.repoId.replace(/[^a-zA-Z0-9_-]/g, '_') || '_'
    );
    return this.deps?.openGraph
      ? this.deps.openGraph(cfg, displayRoot)
      : (await import('../index')).CodeGraph.openAttachedFromConfig(cfg, displayRoot);
  }

  private dispose(h: Handle): void {
    if (this.handles.get(h.key) !== h) return;
    this.handles.delete(h.key);
    try { h.cg?.destroy(); } catch { /* best effort */ }
  }

  closeAll(): void {
    this.closed = true;
    this.leases.disable();
    for (const h of this.handles.values()) if (!h.leases && h.cg) this.dispose(h);
    this.store?.close().catch(() => undefined);
    this.store = undefined;
  }
}

// Isolated so the one Date.now() in this module is easy to see (and mock).
function nowMs(): number { return Date.now(); }
