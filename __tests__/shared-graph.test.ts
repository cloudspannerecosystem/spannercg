/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, expect, it, vi } from 'vitest';
import { graphPlacement, graphTables, sharedGraphDDL, sharedMutations, sharedQuery } from '../src/db/shared-graph';
import { getSpannerSchemaDDL, SpannerStore } from '../src/db/spanner-store';
import { executeDropRepo } from '../src/registry/drop-repo';
import { JobLedger, SHARED_PURGE } from '../src/registry/job-ledger';
import type { RegistryStore } from '../src/registry/registry-store';

describe('shared graph storage', () => {
  it('scopes every primary key, index and reference, including future schema changes', () => {
    const ddl = sharedGraphDDL(getSpannerSchemaDDL());
    const tables = ddl.filter(s => s.startsWith('CREATE TABLE'));
    expect(tables.map(s => s.split(' ')[2].slice(5)).sort()).toEqual([...graphTables].sort());
    for (const s of tables) expect(s).toMatch(/repo_id STRING\(128\) NOT NULL[\s\S]*PRIMARY KEY \(repo_id, /);
    for (const s of ddl.filter(s => s.startsWith('CREATE INDEX'))) expect(s).toMatch(/ ON pool_\w+\(repo_id, /);
    const all = ddl.join('\n');
    expect(all).toContain('PARTITION BY repo_id');
    expect(all.match(/REFERENCES pool_nodes \(repo_id, id\)/g)).toHaveLength(3);
    expect(all).toContain('DESTINATION KEY (repo_id, target)');
    expect(() => sharedGraphDDL(['CREATE VIEW x'])).toThrow();
  });

  it('cannot open an unscoped pool or accept a physical table in a logical query', () => {
    expect(graphPlacement('cg-a', 'acme/a')).toEqual({ database: 'cg-a', repoId: undefined });
    expect(graphPlacement('shared:pool-a', 'acme/a')).toEqual({ database: 'pool-a', repoId: 'acme/a' });
    expect(() => graphPlacement('shared:pool-a-', 'acme/a')).toThrow();
    for (const id of ['pool-a', 'shared:pool-a', 'shared:cg-a']) expect(() => graphPlacement(id)).toThrow();
    expect(() => sharedQuery('x', 'SELECT * FROM pool_nodes')).toThrow();
    expect(() => sharedQuery('x', 'GRAPH cg_graph MATCH (x:Symbol) RETURN x')).toThrow();
    const q = sharedQuery("org/a'", 'SELECT n.id FROM nodes n JOIN edges e ON n.id=e.id', { cg_repo: 'b' });
    expect(q.params.cg_repo).toBe("org/a'");
    expect(q.sql).not.toContain("org/a'");
    expect(sharedQuery('a', 'GRAPH cg_graph MATCH (a:Symbol WHERE a.id = @id) RETURN a').sql)
      .toContain('a.repo_id = @cg_repo AND a.id = @id');
    expect(sharedQuery('a', 'SELECT id FROM nodes WHERE (SEARCH(name_tokens, @q))').sql)
      .toContain('FROM pool_nodes WHERE repo_id = @cg_repo AND (SEARCH');
    expect(q.sql.match(/WHERE repo_id = @cg_repo/g)).toHaveLength(2);
  });

  it('binds the repo to scalar keys, compound keys and every row before byte metering', () => {
    const g = { insert: vi.fn(), upsert: vi.fn(), update: vi.fn(), deleteRows: vi.fn() };
    const bound = sharedMutations('a', g);
    bound.deleteRows('files', ['x']);
    bound.deleteRows('edges', [['x', 'y', 'calls', 1, 2]]);
    bound.upsert('nodes', [{ id: 'x', repo_id: 'b' }, { id: 'y' }]);
    expect(g.deleteRows.mock.calls).toEqual([['pool_files', [['a','x']]], ['pool_edges', [['a','x','y','calls',1,2]]]]);
    expect(g.upsert).toHaveBeenCalledWith('pool_nodes', [{ id: 'x', repo_id: 'a' }, { id: 'y', repo_id: 'a' }]);
  });

  it('rejects a writer during a purge or after a placement change', async () => {
    const row = { graph_database: 'shared:pool-a', active_job_id: SHARED_PURGE, head_sha: null };
    const txn = { run: async () => [[row]], rollback: vi.fn() };
    const ledger = new JobLedger({
      runTransaction: (f: (t: typeof txn) => Promise<void>) => f(txn),
    } as unknown as RegistryStore);
    const claim = { repoId: 'a', jobId: 'x', kind: 'sync' as const, targetSha: null, artifactCarried: false };
    expect(await ledger.claim(claim)).toEqual({ claimed: false, reason: 'writer-active' });
    await expect(ledger.claim({ ...claim, expected: { database: 'cg-a', head: null } })).rejects.toThrow('changed');
    expect(txn.rollback).toHaveBeenCalledTimes(2);
  });

  it('keeps the directory entry on interruption, retries the same repo, never drops the pool', async () => {
    const purgeRepo = vi.fn(), dropDatabase = vi.fn();
    const purgeSharedGraph = vi.fn().mockRejectedValueOnce(new Error('interrupted')).mockResolvedValue(undefined);
    const row = { graph_database: 'shared:pool-a', writer_epoch: 1, active_job_id: null };
    const txn = { run: async () => [[row]], update: vi.fn(), end: vi.fn(), commit: vi.fn() };
    const deps = {
      plan: { repoId: 'a', writerEpoch: 1, graphDatabase: 'shared:pool-a', liveWriter: null, headSha: null,
        repoRowExists: true, counts: { files: 0, defs: 0, refs: 0, jobs: 0 } },
      reg: { purgeRepo, runTransaction: (f: (t: typeof txn) => Promise<void>) => f(txn) } as unknown as RegistryStore,
      unbindRoot: null,
      openGraph: async () => ({ purgeSharedGraph, dropDatabase, close: async () => {} } as unknown as SpannerStore),
    };
    await expect(executeDropRepo({ ...deps, plan: { ...deps.plan, graphDatabase: 'cg-a' } }))
      .rejects.toThrow('writer changed');
    expect(purgeRepo).not.toHaveBeenCalled();
    row.writer_epoch++;
    await expect(executeDropRepo(deps)).rejects.toThrow('writer changed');
    expect(purgeSharedGraph).not.toHaveBeenCalled();
    deps.plan.writerEpoch++;
    await expect(executeDropRepo(deps)).rejects.toThrow('interrupted');
    expect(purgeRepo).not.toHaveBeenCalled();
    expect((await executeDropRepo(deps)).graphDatabase).toBe('purged');
    expect(purgeSharedGraph.mock.calls).toEqual([['a'], ['a']]);
    expect(dropDatabase).not.toHaveBeenCalled();
  });
});

// The emulator owns this throwaway pool. A shared store must never issue DropDatabase.
const local = /^127\.0\.0\.1:\d+$/.test(process.env.SPANNER_EMULATOR_HOST ?? '');
it.runIf(local && !!process.env.SPANNERCG_SPANNER_TEST_INSTANCE)('preserves colliding graph keys through a neighbor purge', async () => {
  const cfg = {
    gcpProjectId: process.env.SPANNERCG_SPANNER_TEST_PROJECT,
    instance: process.env.SPANNERCG_SPANNER_TEST_INSTANCE!,
    database: `shared:pool-${Date.now().toString(36)}`,
  };
  const a = await SpannerStore.create({ ...cfg, repoId: 'org/a' });
  const b = SpannerStore.open({ ...cfg, repoId: 'org/b' });
  try {
    const path = 'same.ts';
    for (const [store, name] of [[a, 'Alpha'], [b, 'Beta']] as const) {
      const node = { kind: 'function', language: 'typescript', filePath: path, startLine: 1, endLine: 1,
        startColumn: 0, endColumn: 1, updatedAt: 1 } as const;
      await store.storeFileBundles([{
        file: { path, contentHash: name, language: 'typescript', size: name.length, modifiedAt: 1, indexedAt: 1, nodeCount: 2 },
        nodes: [{ ...node, id: 'root', name, qualifiedName: name }, { ...node, id: name, name, qualifiedName: name }],
        edges: [{ source: 'root', target: name, kind: 'calls' }], refs: [],
      }]);
      await store.putFileContents([{ path, contentHash: name, content: name }]);
      expect(await store.casMetadata('head', name, value => value === null)).toBe(true);
    }
    expect(await a.gqlDirectedClosureIds('root', 'outgoing', ['calls'], 1)).toEqual(['Alpha']);
    expect(await b.gqlDirectedClosureIds('root', 'outgoing', ['calls'], 1)).toEqual(['Beta']);
    expect(await b.getNodesByName('Alpha')).toEqual([]);
    await expect(a.dropDatabase()).rejects.toThrow(/shared/);
    await expect(a.purgeSharedGraph('org/b')).rejects.toThrow(/scope/);
    await a.deleteFiles([path]);
    await a.purgeSharedGraph('org/a');
    expect(await a.getMetadata('head')).toBeNull();
    expect(await b.getMetadata('head')).toBe('Beta');
    expect((await b.getFileContents([path])).get(path)).toBe('Beta');
    expect((await b.getNodeById('root'))?.name).toBe('Beta');
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}, 60_000);

it('scopes all cleanup ranges and falls back to scoped SQL for a missing index', async () => {
  const read = vi.fn()
    .mockResolvedValueOnce([[{ id: 'same' }]])
    .mockResolvedValueOnce([[]])
    .mockRejectedValueOnce(Object.assign(new Error('missing index'), { code: 5 }));
  const table = vi.fn(() => ({ read }));
  const run = vi.fn(async (_query: { sql: string; params: object }) => [[]]);
  const positions = new Map([['same.ts', []]]), covered = new Set(['out:same']);
  const store: SpannerStore = Object.assign(Object.create(SpannerStore.prototype), {
    positions, covered, repoId: 'org/a', db: { table, run }, profile: { backend: 'cloud' },
    group: vi.fn(), batchWrite: vi.fn(),
  });
  await store.deleteFiles(['same.ts']);
  expect(positions.has('same.ts')).toBe(false);
  expect(covered.size).toBe(0);
  expect(table.mock.calls.flat()).toEqual(['pool_nodes', 'pool_edges', 'pool_unresolved_refs']);
  expect(read.mock.calls.map(([q]) => [q.index, q.ranges])).toEqual([
    ['idx_nodes_file_line', 'same.ts'],
    ['idx_edges_target_kind', 'same'],
    ['idx_unresolved_file_path', 'same.ts'],
  ].map(([index, key]) => [index, [{ startClosed: ['org/a', key], endClosed: ['org/a', key] }]]));
  const [fallback] = run.mock.calls[0]!;
  expect(fallback.sql).toContain('FROM pool_unresolved_refs WHERE repo_id = @cg_repo');
  expect(fallback.params).toEqual({ cg_repo: 'org/a', keys: ['same.ts'] });
});
