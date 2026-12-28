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

import * as os from 'os';
import { AsyncLocalStorage } from 'async_hooks';
import * as path from 'path';
import type { CodeGraph } from '../index';
import { readGlobalConfig } from '../setup/global-config';
import { LRUCache } from '../resolution/lru-cache';
import type { RegistryBackendConfig, SpannerBackendConfig } from '../db/spanner-config';
import type { RegistryRepoRow } from '../registry/registry-store';
import {
  formatSpannerBackendLabel,
  fromConnectionProfile,
  isOmniConfig,
  toConnectionProfile,
} from '../db/connection-profile';

type Catalog = Omit<RegistryBackendConfig, 'repoId'>;

export interface RepoRouterDeps {
  getRepo?: (id: string, catalog: Catalog) => Promise<RegistryRepoRow | null>;
  listRepos?: () => Promise<RegistryRepoRow[]>;
  openGraph?: (cfg: SpannerBackendConfig, displayRoot: string) => Promise<CodeGraph>;
  /** Override the freshness TTL (ms) before `resolve()` re-queries the catalog
   *  for an already-open repo handle. Defaults to `SPANNERCG_REPO_RESOLVE_TTL_MS` (5,000ms). */
  resolveFreshnessTtlMs?: number;
}

export interface RepoInfo {
  repoId: string;
  /** Only set for explicit alias::id lookups, never inferred from a catalog row. */
  catalog?: string;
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

interface Handle {
  cg: CodeGraph;
  lastUsed: number;
  openedAt: number;
  repo: RepoInfo;
  readers: number;
  retired: boolean;
}

const LIST_TTL_MS = Number(process.env.SPANNERCG_REPO_LIST_TTL_MS ?? 60_000);
const RESOLVE_FRESHNESS_TTL_MS = Number(process.env.SPANNERCG_REPO_RESOLVE_TTL_MS ?? 5_000);
// A frequently used handle must still periodically reopen its pinned snapshot.
const HANDLE_MAX_AGE_MS = 30 * 60_000;
const HANDLE_IDLE_MS = Number(process.env.SPANNERCG_REPO_IDLE_MS ?? 30 * 60_000);
const HANDLE_CEILING = Number(process.env.SPANNERCG_REPO_HANDLE_CEILING ?? 64);
// A registry read that never answers (unreachable endpoint) must NOT hang a
// cross-repo tool call for the 120s Spanner RPC deadline — bound it so the
// call fails fast into success-shaped outage guidance.
const LIST_TIMEOUT_MS = Number(process.env.SPANNERCG_REPO_LIST_TIMEOUT_MS ?? 8_000);

/** Registry read didn't answer in time / at all — surfaced success-shaped by
 *  the tool layer (an environmental condition, not a malfunction). */
export class RegistryUnavailableError extends Error {}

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
  private opening = new Map<string, Promise<Handle>>();
  private readonly requests = new AsyncLocalStorage<Map<string, Handle>>();
  private closed = false;
  private readonly catalogs = new Map(Object.entries(readGlobalConfig().catalogs ?? {}));
  private readonly pointReads = new Map<string, Promise<RepoInfo | null>>();
  private readonly exactCache = new LRUCache<string, { at: number; repo: RepoInfo }>(256);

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
    // Explicit catalogs must never trigger automatic cross-instance discovery.
    if (!this.catalogs.size) this.listRepos().catch(() => undefined);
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

  private async fetchRepos(): Promise<RepoInfo[]> {
    if (this.deps?.listRepos) {
      try {
        const rows = await withTimeout(this.deps.listRepos(), LIST_TIMEOUT_MS);
        const repos: RepoInfo[] = rows.map((r) => ({
          repoId: r.repo_id,
          graphDatabase: r.graph_database,
          headSha: r.head_sha ?? null,
          languages: r.languages ?? null,
          updatedAt: r.updated_at,
        }));
        this.listCache = { at: nowMs(), repos };
        return repos;
      } catch (err) {
        if (this.listCache && !isOmniConfig(this.reg)) return this.listCache.repos;
        throw new RegistryUnavailableError(
          `The shared instance's registry (${this.instanceLabel}) is unreachable right now: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const { RegistryStore } = await import('../registry/registry-store');
    const store = RegistryStore.open({
      ...fromConnectionProfile(toConnectionProfile(this.reg)),
      database: this.reg.database,
    });
    try {
      // Bound the read so an unreachable registry fails fast instead of hanging
      // the whole tool call for the Spanner RPC deadline.
      const rows = await withTimeout(store.listRepos(), LIST_TIMEOUT_MS);
      const repos: RepoInfo[] = rows.map((r) => ({
        repoId: r.repo_id,
        graphDatabase: r.graph_database,
        headSha: r.head_sha ?? null,
        languages: r.languages ?? null,
        updatedAt: r.updated_at,
      }));
      this.listCache = { at: nowMs(), repos };
      return repos;
    } catch (err) {
      // Serve a stale cache if we have one on Cloud (a transient blip shouldn't
      // drop cross-repo); on local Spanner Omni, a stopped local container must
      // surface immediately rather than masking the outage behind a stale cache.
      if (this.listCache && !isOmniConfig(this.reg)) return this.listCache.repos;
      throw new RegistryUnavailableError(
        `The shared instance's registry (${this.instanceLabel}) is unreachable right now: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      await store.close().catch(() => undefined);
    }
  }

  /**
   * Both lookup and open derive coordinates from the same immutable allowlist.
   * A qualified request can never search other catalogs or accept a suffix.
   */
  private registryForHandle(key: string): { reg: Catalog; repoId: string; alias?: string } {
    const separator = key.indexOf('::');
    if (separator < 0) return { reg: this.reg, repoId: key };
    const alias = key.slice(0, separator);
    const repoId = key.slice(separator + 2);
    const target = this.catalogs.get(alias);
    if (!target || !repoId || repoId !== repoId.trim() || repoId.includes('::') || repoId.length > 128) {
      throw new RegistryUnavailableError('Use a configured catalog alias and an exact repo ID, e.g. team::owner/repo.');
    }
    return {
      reg: { backend: 'cloud', gcpProjectId: target.project, instance: target.instance, database: target.registryDatabase },
      repoId, alias,
    };
  }

  private async readExact(key: string): Promise<RepoInfo | null> {
    const { reg, repoId, alias } = this.registryForHandle(key);
    const pending = this.pointReads.get(key);
    if (pending) return pending;
    const lookup = (async () => {
      let store: import('../registry/registry-store').RegistryStore | undefined;
      try {
        if (!this.deps?.getRepo) {
          const { RegistryStore } = await import('../registry/registry-store');
          store = RegistryStore.open(reg);
        }
        const row = await withTimeout(this.deps?.getRepo
          ? this.deps.getRepo(repoId, reg)
          : store!.getRepo(repoId), LIST_TIMEOUT_MS);
        if (!row) return null;
        if (row.repo_id !== repoId || !/^[a-z][a-z0-9_-]{0,29}$/.test(row.graph_database)) {
          throw new Error('Invalid repository mapping');
        }
        return {
          repoId: key, ...(alias ? { catalog: alias } : {}), graphDatabase: row.graph_database,
          headSha: row.head_sha ?? null, languages: row.languages ?? null, updatedAt: row.updated_at,
        };
      } catch (err) {
        throw new RegistryUnavailableError(
          `Catalog ${alias ?? this.instanceLabel} cannot resolve the repository: ${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        await store?.close().catch(() => undefined);
      }
    })();
    this.pointReads.set(key, lookup);
    try { return await lookup; } finally { this.pointReads.delete(key); }
  }

  /** Resolve a name to a repo, refreshing the list once on an initial miss or
   *  when a handle is already cached for the resolved repo (so a live `sync`
   *  that bumped `repos.updated_at` invalidates the cached handle after the
   *  freshness TTL). */
  async resolve(name: string): Promise<RepoResolution> {
    const freshnessTtlMs = this.deps?.resolveFreshnessTtlMs ?? RESOLVE_FRESHNESS_TTL_MS;
    const key = name.trim();
    const held = this.requests.getStore()?.get(key);
    if (held) return { ok: true, repo: held.repo };
    const qualified = key.includes('::');
    // Explicit destinations always recheck the catalog. The default retains
    // the existing brief freshness window for consecutive tool calls.
    const cached = this.exactCache.get(key);
    if (!qualified && cached && nowMs() - cached.at < freshnessTtlMs) return { ok: true, repo: cached.repo };
    if (qualified || (key && (this.deps?.getRepo || !this.deps?.listRepos))) {
      // A miss can fall back to the default catalog's normal fuzzy matching.
      // A denied or malformed qualified request must never take that path.
      const exact = await this.readExact(key);
      if (exact) {
        if (!qualified) this.exactCache.set(key, { at: nowMs(), repo: exact });
        return { ok: true, repo: exact };
      }
      if (qualified) throw new RegistryUnavailableError('No exact repository match in the selected catalog.');
    }
    // Discard a stale exact hit after the point lookup proved it gone.
    if (this.listCache?.repos.some(r => r.repoId === key) && (this.deps?.getRepo || !this.deps?.listRepos)) {
      this.listCache = null;
    }
    const hadCache = this.listCache !== null;
    const cacheAge = this.listCache ? nowMs() - this.listCache.at : Infinity;
    let res = resolveRepoName(name, await this.listRepos());
    if (!res.ok && res.reason === 'unknown' && hadCache) {
      res = resolveRepoName(name, await this.listRepos(true));
    } else if (res.ok && hadCache && this.handles.has(res.repo.repoId) && cacheAge >= freshnessTtlMs) {
      res = resolveRepoName(name, await this.listRepos(true));
    }
    return res;
  }

  /** Keep each routed graph alive and pinned through the entire MCP call,
   * including a concurrent refresh, eviction or configuration reload. */
  async withRequest<T>(work: () => Promise<T>): Promise<T> {
    const held = new Map<string, Handle>();
    try {
      return await this.requests.run(held, work);
    } finally {
      for (const h of held.values()) {
        if (--h.readers === 0 && h.retired) this.destroy(h);
      }
      held.clear();
    }
  }

  async open(repo: RepoInfo): Promise<CodeGraph> {
    const held = this.requests.getStore();
    const prior = held?.get(repo.repoId);
    if (prior) return prior.cg;
    const handle = await this.openHandle(repo);
    if (handle.retired) throw new RegistryUnavailableError('Repository changed while opening. Retry the query.');
    if (held && !held.has(repo.repoId)) {
      held.set(repo.repoId, handle);
      handle.readers++;
    }
    return held?.get(repo.repoId)?.cg ?? handle.cg;
  }

  private async openHandle(repo: RepoInfo): Promise<Handle> {
    const { reg, alias } = this.registryForHandle(repo.repoId);
    if (repo.catalog !== alias || !/^[a-z][a-z0-9_-]{0,29}$/.test(repo.graphDatabase)) {
      throw new RegistryUnavailableError('Invalid repository mapping for the selected catalog.');
    }
    // Reuse a cached handle ONLY if it still points at the repo's CURRENT graph
    // database AND commit timestamp (`updatedAt`) — a repo rebuilt under a new
    // db name or updated via `spannercg sync` must not keep serving stale
    // in-memory search/graph caches.
    const hit = this.handles.get(repo.repoId);
    if (hit && hit.repo.graphDatabase === repo.graphDatabase && hit.repo.updatedAt === repo.updatedAt &&
        nowMs() - hit.openedAt < HANDLE_MAX_AGE_MS) {
      hit.lastUsed = nowMs();
      return hit;
    }
    if (hit) this.dispose(repo.repoId, hit);

    const openKey = `${repo.repoId}\0${repo.graphDatabase}\0${repo.updatedAt}`;
    const inFlight = this.opening.get(openKey);
    if (inFlight) return inFlight;

    this.evictIdle();
    const cfg: SpannerBackendConfig = {
      ...fromConnectionProfile(toConnectionProfile(reg)),
      database: repo.graphDatabase,
    };
    const displayRoot = path.join(
      os.tmpdir(),
      'spannercg-remote',
      repo.repoId.replace(/[^a-zA-Z0-9_-]/g, '_') || '_'
    );

    const p = (async () => {
      const cg = this.deps?.openGraph
        ? await this.deps.openGraph(cfg, displayRoot)
        : await (await import('../index')).CodeGraph.openAttachedFromConfig(cfg, displayRoot);
      if (this.closed) {
        try { cg.destroy(); } catch { /* best effort */ }
        throw new RegistryUnavailableError('Catalog connection changed while opening.');
      }
      const prev = this.handles.get(repo.repoId);
      if (prev && prev.cg !== cg) {
        this.dispose(repo.repoId, prev);
      }
      const handle: Handle = { cg, repo, lastUsed: nowMs(), openedAt: nowMs(), readers: 0, retired: false };
      this.handles.set(repo.repoId, handle);
      return handle;
    })();

    this.opening.set(openKey, p);
    try {
      return await p;
    } finally {
      if (this.opening.get(openKey) === p) {
        this.opening.delete(openKey);
      }
    }
  }

  async consumers(cg: CodeGraph, roots: { id: string; name: string; filePath: string }[]): Promise<string> {
    const match = [...(this.requests.getStore() ?? this.handles)].find(([, handle]) => handle.cg === cg);
    const snapshot = cg.readBounds;
    if (!match || !snapshot) throw new RegistryUnavailableError('No matching catalog snapshot');
    const { reg, repoId, alias } = this.registryForHandle(match[0]);
    const { RegistryStore } = await import('../registry/registry-store');
    const { renderConsumers } = await import('./consumers');
    const config = fromConnectionProfile(toConnectionProfile(reg));
    const registry = RegistryStore.open({ ...config, database: reg.database });
    try {
      const rows = await withTimeout(registry.consumers(repoId, roots, snapshot), LIST_TIMEOUT_MS);
      if (alias) for (const row of rows) if (row.repo_id) row.repo_id = alias + '::' + row.repo_id;
      // A registry match alone does not grant access to another graph.
      return await withTimeout(renderConsumers(roots, rows, async (database, ids, sha) => {
        if (!/^[a-z][a-z0-9_-]{0,29}$/.test(database)) return new Map();
        const { SpannerStore } = await import('../db/spanner-store');
        const store = SpannerStore.open({ ...config, database });
        try {
          await store.pinPublication(snapshot);
          // A failed writer can leave new per-file receipts with the OLD
          // head SHA. Reject a rewind even if the caller ID still exists.
          if (store.readBounds !== snapshot || !store.publicationId) return new Map();
          if (sha && await store.getMetadata('indexed_commit_sha') !== sha) return new Map();
          return await store.getNodesByIds(ids);
        } finally {
          await store.close().catch(() => undefined);
        }
      }), LIST_TIMEOUT_MS);
    } finally {
      await registry.close().catch(() => undefined);
    }
  }

  private evictIdle(): void {
    const now = nowMs();
    for (const [id, h] of this.handles) {
      if (now - h.lastUsed > HANDLE_IDLE_MS) { this.dispose(id, h); }
    }
    // Ceiling backstop: drop the least-recently-used until under the cap.
    if (this.handles.size >= HANDLE_CEILING) {
      const byAge = [...this.handles.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (const [id, h] of byAge) {
        if (this.handles.size < HANDLE_CEILING) break;
        this.dispose(id, h);
      }
    }
  }

  private dispose(id: string, h: Handle): void {
    this.handles.delete(id);
    h.retired = true;
    if (!h.readers) this.destroy(h);
  }

  private destroy(h: Handle): void {
    try { h.cg.destroy(); } catch { /* best effort */ }
  }

  closeAll(): void {
    this.closed = true;
    this.exactCache.clear();
    for (const [id, h] of this.handles) this.dispose(id, h);
  }
}

// Isolated so the one Date.now() in this module is easy to see (and mock).
function nowMs(): number { return Date.now(); }
