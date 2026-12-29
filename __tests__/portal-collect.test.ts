/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Portal collector — `buildPortalData` assembles a snapshot from injected reads
 * with no Spanner client, so the whole thing is testable with fakes. Covers the
 * status derivation, the instance rollup, the compiler-verified split, and the
 * graceful-degrade path when a repo's graph DB is unreachable.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { encodeStatusSummary } from '../src/registry/status-summary';
import { RegistryStore } from '../src/registry/registry-store';
import { SpannerStore } from '../src/db/spanner-store';
import { instanceStatusJson, renderInstanceStatus } from '../src/portal/text-status';
import { buildPortalData, collectPortalData, type PortalSources, type GraphSample } from '../src/portal/collect';
import type { RegistryRepoRow, RegistryJobRow } from '../src/registry/registry-store';
import type { GraphStats } from '../src/types';

const NOW = Date.parse('2026-08-21T12:00:00.000Z');
const HOUR = 3600_000;

function repoRow(over: Partial<RegistryRepoRow> = {}): RegistryRepoRow {
  return {
    repo_id: 'acme/app',
    git_remote: 'git@github.com:acme/app.git',
    default_branch: 'main',
    graph_database: 'cg-acme-app',
    languages: ['typescript', 'python'],
    head_sha: 'abcdef1234567890deadbeef',
    extractor_version: '25',
    artifact_policy: 'scip',
    writer_epoch: 1,
    active_job_id: null,
    updated_at: '2026-08-21T11:00:00.000Z',
    ...over,
  };
}

function job(over: Partial<RegistryJobRow> = {}): RegistryJobRow {
  return {
    job_id: 'job-1', epoch: 1, kind: 'index', target_sha: 'abcdef1234567890',
    corpus_hash: null, state: 'DONE', stage_detail: null, artifact_uri: 'gs://x',
    error_stage: null, error_message: null, worker: 'w1',
    heartbeat_at: null, created_at: '2026-08-21T11:00:00.000Z',
    finished_at: '2026-08-21T11:04:00.000Z', ...over,
  };
}

function stats(over: Partial<GraphStats> = {}): GraphStats {
  return {
    nodeCount: 1000, edgeCount: 3000, fileCount: 200,
    nodesByKind: { function: 400, class: 100 } as GraphStats['nodesByKind'],
    edgesByKind: { calls: 2000, references: 900, contains: 100 } as GraphStats['edgesByKind'],
    filesByLanguage: { typescript: 150, python: 50 } as GraphStats['filesByLanguage'],
    dbSizeBytes: 0, walSizeBytes: 0, lastUpdated: NOW, ...over,
  };
}

function sample(over: Partial<GraphSample> = {}): GraphSample {
  return {
    stats: stats(),
    unresolvedRefs: 100,
    unresolvedDistinct: 12,
    topUnresolvedRefs: [
      { name: 'ASSERT_EQ', count: 60 },
      { name: 'strcmp', count: 40 },
    ],
    // Scoped to calls (2000) + references (900) = 2900, per the sampler.
    edgesByProvenance: [
      { provenance: 'scip', count: 1800 },
      { provenance: 'tree-sitter', count: 900 },
      { provenance: 'heuristic', count: 200 },
    ],
    dominantFile: { path: 'src/app.ts', edgeCount: 420 },
    indexedAtMs: NOW - HOUR,
    schemaVersion: 25,
    ...over,
  };
}

function sources(over: Partial<PortalSources> = {}): PortalSources {
  return {
    instance: { project: 'acme-prod', instance: 'cg-omni', registryDatabase: 'codegraph-registry' },
    nowMs: NOW,
    listRepos: async () => [repoRow()],
    listRecentJobs: async () => [job()],
    getJobEvents: async () => [],
    sampleGraph: async () => sample(),
    ...over,
  };
}

describe('buildPortalData', () => {
  it('assembles a healthy repo with real scale + compiler-verified split', async () => {
    const data = await buildPortalData(sources());
    expect(data.repos).toHaveLength(1);
    const r = data.repos[0]!;
    expect(r.status).toBe('healthy');
    expect(r.scale.nodes).toBe(1000);
    expect(r.scale.edges).toBe(3000);
    expect(r.scale.edgesPerNode).toBe(3);
    // SCIP-covered = 1800 scip / 2900 scoped (calls+references) = 62.1% —
    // derived from the SAME scoped provenance rows the ratio bar renders,
    // so the bar's green share always equals this number.
    expect(r.quality.compilerVerifiedPct).toBe(62.1);
    // resolved = all non-`contains` edges (calls 2000 + references 900 = 2900)
    // vs 100 unresolved → 2900/3000 = 96.7%. The OLD calc counted only the 900
    // references and ignored the 2000 resolved calls (would read 90%).
    expect(r.quality.refResolutionPct).toBe(96.7);
    // occurrences vs unique symbols surface both
    expect(r.quality.unresolvedRefs).toBe(100);
    expect(r.quality.unresolvedDistinct).toBe(12);
    // top gaps pass through largest-first
    expect(r.quality.topUnresolvedRefs).toEqual([
      { name: 'ASSERT_EQ', count: 60 },
      { name: 'strcmp', count: 40 },
    ]);
    expect(r.shape.nodesByKind[0]).toEqual({ kind: 'function', count: 400 });
    expect(r.shape.dominantFile).toEqual({ path: 'src/app.ts', edgeCount: 420 });
    expect(r.freshness.headShaShort).toBe('abcdef12');
    expect(r.identity.languages).toEqual(['typescript', 'python']);
  });

  it('rolls the instance summary up from the repos', async () => {
    const data = await buildPortalData(sources({
      listRepos: async () => [repoRow({ repo_id: 'a' }), repoRow({ repo_id: 'b' })],
    }));
    expect(data.instance.repoCount).toBe(2);
    expect(data.instance.totalNodes).toBe(2000);
    expect(data.instance.totalEdges).toBe(6000);
    expect(data.instance.reposByStatus.healthy).toBe(2);
    expect(data.instance.instance).toBe('cg-omni');
  });

  it('degrades gracefully when a repo graph DB is unreachable', async () => {
    const data = await buildPortalData(sources({ sampleGraph: async () => null }));
    const r = data.repos[0]!;
    // Still healthy (committed job), but scale/quality are zero/null, not a crash.
    expect(r.status).toBe('healthy');
    expect(r.scale.nodes).toBe(0);
    expect(r.quality.compilerVerifiedPct).toBeNull();
    expect(r.quality.refResolutionPct).toBeNull();
    expect(r.quality.topUnresolvedRefs).toEqual([]);
    expect(r.quality.unresolvedDistinct).toBeNull();
    expect(r.shape.nodesByKind).toEqual([]);
  });

  it('derives every status from the latest job + heartbeat', async () => {
    const cases: Array<[Partial<RegistryJobRow>, string]> = [
      [{ state: 'FAILED', error_stage: 'PUSH_GRAPH', error_message: 'boom', finished_at: '2026-08-21T11:04:00.000Z' }, 'failed'],
      [{ state: 'PENDING', finished_at: null, heartbeat_at: '2026-08-21T11:59:50.000Z' }, 'indexing'], // 10s ago
      [{ state: 'PUSH_GRAPH', finished_at: null, heartbeat_at: '2026-08-21T11:55:00.000Z' }, 'wedged'], // 5m ago > 90s
      [{ state: 'DONE', finished_at: '2026-07-01T00:00:00.000Z' }, 'stale'], // >14d old
    ];
    for (const [over, expected] of cases) {
      const data = await buildPortalData(sources({ listRecentJobs: async () => [job(over)] }));
      expect(data.repos[0]!.status, JSON.stringify(over)).toBe(expected);
    }
  });

  it('marks a repo with no completed job as never-indexed', async () => {
    const data = await buildPortalData(sources({ listRecentJobs: async () => [] }));
    expect(data.repos[0]!.status).toBe('never');
    expect(data.repos[0]!.freshness.indexedAtMs).toBeNull();
  });

  it('hydrates the active job timeline and tolerates an events failure', async () => {
    const withEvents = await buildPortalData(sources({
      listRecentJobs: async () => [job({ state: 'PUSH_GRAPH', finished_at: null, heartbeat_at: '2026-08-21T11:59:50.000Z' })],
      getJobEvents: async () => [
        { seq: 1, at_time: '2026-08-21T11:58:00.000Z', from_state: null, to_state: 'PENDING', detail: null },
        { seq: 2, at_time: '2026-08-21T11:59:00.000Z', from_state: 'PENDING', to_state: 'PUSH_GRAPH', detail: 'slab 1/3' },
      ],
    }));
    expect(withEvents.repos[0]!.jobs[0]!.timeline?.map((t) => t.toState)).toEqual(['PENDING', 'PUSH_GRAPH']);

    const eventsThrow = await buildPortalData(sources({
      getJobEvents: async () => { throw new Error('registry blip'); },
    }));
    expect(eventsThrow.repos[0]!.status).toBe('healthy'); // did not crash
  });

  it('sets project: null, edition: "OMNI", and processingUnits: null when backend === "omni"', async () => {
    const data = await buildPortalData(
      sources({
        instance: {
          backend: 'omni',
          endpoint: '127.0.0.1:15000',
          project: 'default',
          instance: 'default',
          registryDatabase: 'codegraph-registry',
          processingUnits: 1000,
        },
      })
    );
    expect(data.instance.backend).toBe('omni');
    expect(data.instance.endpoint).toBe('127.0.0.1:15000');
    expect(data.instance.project).toBeNull();
    expect(data.instance.edition).toBe('OMNI');
    expect(data.instance.processingUnits).toBeNull();
  });
});

describe('registry-backed status', () => {
  const cfg = { registry: { backend: 'cloud' as const, instance: 'fake', gcpProjectId: 'fake' }, project: 'fake', nowMs: NOW };
  afterEach(() => { vi.restoreAllMocks(); });

  function published(over: Partial<RegistryRepoRow> = {}) {
    const row = repoRow();
    const status_summary = encodeStatusSummary({ prepare: () => ({ all: () => [{ n: 1800 }] }) },
      stats(), row.writer_epoch, row.head_sha, row.graph_database, row.repo_id);
    return { ...row, status_summary, status_published_at: job().finished_at, ...over };
  }

  it('renders the same instance JSON as live detail without a graph, job or timeline read', async () => {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE edges (kind TEXT, provenance TEXT);
      INSERT INTO edges VALUES ('calls','scip'), ('references','scip'), ('contains','scip'), ('calls',NULL);`);
    const row = repoRow();
    const graph = stats({ edgesByKind: { calls: 2, references: 1, contains: 1 } as GraphStats['edgesByKind'] });
    const summary = encodeStatusSummary(db, graph, row.writer_epoch, row.head_sha, row.graph_database, row.repo_id);
    db.close();
    expect(JSON.parse(summary).verified).toBe(66.7); // two SCIP edges out of three calls and references
    const sampleGraph = vi.fn(), listRecentJobs = vi.fn(), getJobEvents = vi.fn();
    const data = await buildPortalData(sources({
      listRepos: async () => [published()], sampleGraph, listRecentJobs, getJobEvents,
    }), true);
    const live = await buildPortalData(sources());
    expect(instanceStatusJson(data, '1')).toEqual(instanceStatusJson(live, '1'));
    expect(renderInstanceStatus(data)).toEqual(renderInstanceStatus(live));
    for (const read of [sampleGraph, listRecentJobs, getJobEvents]) expect(read).not.toHaveBeenCalled();
  });

  it('falls back to live reads for stale, uncommitted and legacy rows with at most eight graph clients', async () => {
    const rows = [repoRow(), published({ writer_epoch: 2 }), published({ active_job_id: 'next' }),
      published({ repo_id: 'different' }), published({ head_sha: 'new' }), published({ graph_database: 'moved' }), published({ status_summary: '{' }),
      published({ status_published_at: null }), ...Array.from({ length: 10 }, () => repoRow())];
    let open = 0, peak = 0;
    const sampleGraph = vi.fn(async () => {
      peak = Math.max(peak, ++open);
      await Promise.resolve();
      open--;
      return sample();
    });
    const data = await buildPortalData(sources({ listRepos: async () => rows, sampleGraph,
      listRecentJobs: async () => [job({ state: 'FAILED' }), job()] }), true);
    expect(data.instance.reposByStatus.failed).toBe(rows.length);
    expect(sampleGraph).toHaveBeenCalledTimes(rows.length);
    expect(peak).toBe(8);
  });

  it('reads only the requested card and never redirects a missing ID to another repo', async () => {
    const getRepo = vi.fn(async (name: string) => name === 'acme/app' ? published() : null);
    const listRecentJobs = vi.fn(async () => [job()]);
    vi.spyOn(RegistryStore, 'open').mockReturnValue({
      getRepo, listRecentJobs, getJobEvents: async () => [], close: async () => {},
    } as unknown as RegistryStore);
    const graph = vi.spyOn(SpannerStore, 'open').mockImplementation(() => { throw new Error('offline'); });
    const data = await collectPortalData({ ...cfg, repoId: 'acme/app', overview: true });
    expect(data.repos[0]!.jobs).toHaveLength(1);
    expect((await collectPortalData({ ...cfg, repoId: 'app' })).repos).toEqual([]);
    expect(listRecentJobs.mock.calls).toEqual([['acme/app']]);
    expect(graph).toHaveBeenCalledTimes(1);
  });

  it('retries a legacy registry without summary columns and propagates unrelated errors', async () => {
    const read = vi.fn().mockRejectedValueOnce({ code: 5, message: 'Column not found: status_summary' })
      .mockResolvedValueOnce([[repoRow()]]).mockRejectedValueOnce({ code: 7, message: 'denied' });
    const store = Object.assign(Object.create(RegistryStore.prototype), {
      profile: cfg.registry, db: { table: () => ({ read }) },
    }) as RegistryStore;
    await expect(store.listStatusPage('a', 3)).resolves.toEqual([repoRow()]);
    expect(read.mock.calls[0]![0]).toMatchObject({ limit: 3, ranges: [{ startOpen: ['a'], endClosed: [] }] });
    expect(read.mock.calls[0]![0].columns).toContain('status_summary');
    expect(read.mock.calls[1]![0].columns).not.toContain('status_summary');
    await expect(store.listStatusPage('a', 3)).rejects.toMatchObject({ code: 7 });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('uses one extra row for the next-page cursor, never in the totals', async () => {
    const listStatusPage = vi.fn(async () => [published(), published({ repo_id: 'beta/app' })]);
    vi.spyOn(RegistryStore, 'open').mockReturnValue({ listStatusPage, close: async () => {} } as unknown as RegistryStore);
    const data = await collectPortalData({ ...cfg, overview: true, limit: 1, after: 'aaa' });
    expect(listStatusPage).toHaveBeenCalledWith('aaa', 2);
    expect(instanceStatusJson(data, '1')).toMatchObject({
      page: { limit: 1, nextAfter: 'acme/app' }, instance: { totalNodes: 1000, repoCount: 1 },
    });
    expect(renderInstanceStatus(data)).toContain('--limit 1 --after acme/app');
  });

  it('uses the default page size for a cursor, and no page metadata without one', async () => {
    const listStatusPage = vi.fn(async () => []);
    const listRepos = vi.fn(async () => [published()]);
    vi.spyOn(RegistryStore, 'open').mockReturnValue({ listStatusPage, listRepos, close: async () => {} } as unknown as RegistryStore);
    const data = await collectPortalData({ ...cfg, overview: true, after: 'z' });
    expect(listStatusPage).toHaveBeenCalledWith('z', 101);
    expect(data.page).toEqual({ limit: 100, nextAfter: null });
    expect(renderInstanceStatus(data)).toContain('No more repos.');
    const all = await collectPortalData({ ...cfg, overview: true });
    expect(listRepos).toHaveBeenCalledWith(true);
    expect(instanceStatusJson(all, '1')).not.toHaveProperty('page');
    expect(all.instance.totalNodes).toBe(1000);
  });
});
