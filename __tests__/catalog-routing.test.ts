/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import { RepoRouter, RegistryUnavailableError, type RepoRouterDeps } from '../src/mcp/repo-router';
import { clearAttachCaches, resolveAttachBackend, resolveWriterTarget } from '../src/db/attach-resolver';
import { RegistryStore, type RegistryRepoRow } from '../src/registry/registry-store';
import { writeGlobalConfig } from '../src/setup/global-config';
import { ToolHandler } from '../src/mcp/tools';
import type { CodeGraph } from '../src/index';

const home = { backend: 'cloud', instance: 'primary', gcpProjectId: 'home-prod', database: 'main-reg' } as const;
const row = (id: string, db: string) => ({
  repo_id: id, graph_database: db, updated_at: '2026-12-01T00:00:00Z', languages: ['java'], head_sha: 'abcd',
} as RegistryRepoRow);
const aliases = Array.from({length:10}, (_, i) => ['team' + i, {
  project: 'project-' + i, instance: 'instance-' + i, registryDatabase: 'catalog-' + i,
}] as const);
const fleet = new Map(aliases.map(([, cfg]) => [cfg.instance,
  new Map(Array.from({length:100}, (_, n) => ['org/r' + n, row('org/r' + n, 'cg-r' + n)] as const))]));
const lookup: NonNullable<RepoRouterDeps['getRepo']> = async (id, cfg) => fleet.get(cfg.instance)?.get(id) ?? null;
const fakeGraph = () => ({destroy: vi.fn()} as unknown as CodeGraph);
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fleet-'));
  vi.stubEnv('XDG_CONFIG_HOME', root);
  vi.stubEnv('APPDATA', root);
  writeGlobalConfig({project: home.gcpProjectId, instance: home.instance, registryDatabase: home.database,
    catalogs: Object.fromEntries(aliases)});
  clearAttachCaches();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearAttachCaches();
  fs.rmSync(root, {recursive:true, force:true});
});

describe('machine allowlisted catalog reads', () => {
  it('addresses all 1,000 isolated repositories with one point read per key and zero directory lists', async () => {
    const getRepo = vi.fn(lookup), listRepos = vi.fn(async () => []), openGraph = vi.fn(async () => fakeGraph());
    const router = new RepoRouter(home, {getRepo, listRepos, openGraph});
    router.warm();
    for (const [alias, cfg] of aliases) {
      for (const [id, r] of fleet.get(cfg.instance)!) {
        const result = await router.resolve(alias + '::' + id);
        if (!result.ok) throw new Error('unresolved');
        expect(result.repo.repoId).toEqual(alias + '::' + id);
        await router.open(result.repo);
        expect(openGraph).toHaveBeenLastCalledWith({
          backend: 'cloud', instance: cfg.instance, gcpProjectId: cfg.project, database: r.graph_database,
        }, expect.any(String));
      }
    }
    expect(getRepo).toHaveBeenCalledTimes(1000);
    expect(openGraph).toHaveBeenCalledTimes(1000);
    expect(listRepos).not.toHaveBeenCalled();
    router.closeAll();
    for (const result of openGraph.mock.results) expect((await result.value).destroy).toHaveBeenCalledTimes(1);
  });

  it('keeps same-named repositories separate and coalesces concurrent exact reads', async () => {
    const getRepo = vi.fn(lookup), openGraph = vi.fn(async () => fakeGraph());
    const router = new RepoRouter(home, {getRepo, openGraph});
    const select = async (id: string) => {
      const r = await router.resolve(id);
      if (!r.ok) throw new Error('unresolved');
      return router.open(r.repo);
    };
    const graphs = await Promise.all(Array.from({length:32}, () => select('team0::org/r1')));
    expect(new Set(graphs).size).toBe(1);
    expect(getRepo).toHaveBeenCalledTimes(1);
    expect(await select('team1::org/r1')).not.toBe(graphs[0]);
    expect(await select('team0::org/r1')).toBe(graphs[0]);
    expect(openGraph).toHaveBeenCalledTimes(2);
    router.closeAll();
  });

  it('denied access, aliases from checkout, invalid coordinates and missing IDs never redirect', async () => {
    fs.writeFileSync(path.join(root,'spannercg.json'), JSON.stringify({catalogs: {injected: aliases[0]![1]}}));
    writeGlobalConfig({catalogs: {
      ...Object.fromEntries(aliases), broken: {project:'bad/path', instance: 'i', registryDatabase: 'r'},
    }});
    const listRepos = vi.fn(async () => [row('org/r1','cg-r1')]);
    const getRepo = vi.fn(lookup), openGraph = vi.fn(async () => fakeGraph());
    const router = new RepoRouter(home, {getRepo, listRepos, openGraph});
    for (const key of ['injected::org/r1','broken::org/r1','constructor::org/r1','team0::','team0::team1::org/r1']) {
      await expect(router.resolve(key)).rejects.toThrow(RegistryUnavailableError);
    }
    expect(getRepo).not.toHaveBeenCalled();
    for (const key of ['team0::r1','team0::Org/r1','team0::org/r999']) {
      await expect(router.resolve(key)).rejects.toThrow(/exact repository/);
    }
    const r = await router.resolve('team0::org/r1');
    if (!r.ok) throw new Error('unresolved');
    await router.open(r.repo);
    getRepo.mockRejectedValueOnce(new Error('denied'));
    await expect(router.resolve('team0::org/r1')).rejects.toThrow(/denied/);
    getRepo.mockResolvedValueOnce(row('org/r1', 'projects/other/instances/private/databases/app'));
    await expect(router.resolve('team0::org/r1')).rejects.toThrow(/Invalid repository mapping/);
    await expect(router.open({...r.repo, catalog:undefined})).rejects.toThrow(/Invalid repository mapping/);
    expect(openGraph).toHaveBeenCalledTimes(1);
    expect(listRepos).not.toHaveBeenCalled();
    router.closeAll();
  });

  it('does not retry a rejected lookup during the same MCP call or inspect an unrelated checkout', async () => {
    const getRepo = vi.fn(lookup).mockRejectedValueOnce(new Error('denied'));
    const beginRequest = vi.fn();
    const searchNodes = vi.fn(async () => []);
    const graph = Object.assign(fakeGraph(), { getRemoteGraphOps: () => ({ beginRequest }), searchNodes });
    const local = Object.assign(fakeGraph(), { getProjectRoot: vi.fn(() => root) });
    const router = new RepoRouter(home, { getRepo, openGraph: async () => graph });
    const handler = new ToolHandler(local);
    handler.setRepoRouter(router);
    const run = () => handler.execute('spannercg_search', { repo: 'team0::org/r1', query: 'charge' });
    try {
      expect((await run()).content[0]!.text).toContain('denied');
      expect(getRepo).toHaveBeenCalledTimes(1);
      expect(searchNodes).not.toHaveBeenCalled();
      expect((await run()).content[0]!.text).toContain('No results found');
      expect(searchNodes).toHaveBeenCalledTimes(1);
      expect(beginRequest).toHaveBeenCalledTimes(1);
      expect(getRepo).toHaveBeenCalledTimes(2);
      expect(local.getProjectRoot).not.toHaveBeenCalled();
    } finally { router.closeAll(); }
  });

  it('reports Spanner status without inheriting the local checkout or its SQLite journal', async () => {
    const graph = Object.assign(fakeGraph(), {
      isAttached: () => true, isWatcherDegraded: () => false, getPendingFiles: () => [],
      getStats: async () => ({ fileCount: 3, nodeCount: 7, edgeCount: 2, dbSizeBytes: 0, nodesByKind: {}, filesByLanguage: {} }),
      getPendingReferenceCount: async () => 0,
    });
    const local = Object.assign(fakeGraph(), { getProjectRoot: vi.fn(() => root) });
    const handler = new ToolHandler(local);
    handler.setRepoRouter(new RepoRouter(home, { getRepo: lookup, openGraph: async () => graph }));
    try {
      const result = await handler.execute('spannercg_status', { repo: 'team0::org/r1' });
      expect(result.content[0]!.text).toContain('Spanner (read-only)');
      expect(result.content[0]!.text).not.toMatch(/sqlite|WAL/i);
      expect(local.getProjectRoot).not.toHaveBeenCalled();
    } finally { handler.setRepoRouter(null); }
  });

  it('keeps an in-flight search on the original catalog while the machine config reloads', async () => {
    const handler = new ToolHandler(null);
    const reload = new RepoRouter(home, { getRepo: vi.fn(lookup), openGraph: async () => fakeGraph() });
    const graph = Object.assign(fakeGraph(), {
      getRemoteGraphOps: () => ({ beginRequest: () => handler.setRepoRouter(reload) }),
      searchNodes: vi.fn(async () => {
        expect(graph.destroy).not.toHaveBeenCalled();
        return [];
      }),
    });
    handler.setRepoRouter(new RepoRouter(home, { getRepo: lookup, openGraph: async () => graph }));
    try {
      const result = await handler.execute('spannercg_search', { repo: 'team0::org/r1', query: 'charge' });
      expect(result.content[0]!.text).toContain('No results found');
      expect(graph.searchNodes).toHaveBeenCalledTimes(1);
      expect(graph.destroy).toHaveBeenCalledTimes(1);
    } finally { handler.setRepoRouter(null); }
  });

  it('bare exact matches do not scan, and an ambiguous suffix is confined to the default catalog', async () => {
    const catalog = [row('org/pay','cg-pay'),row('older/pay','cg-old')];
    const listRepos = vi.fn(async () => catalog);
    const getRepo = vi.fn(async (id:string) => catalog.find(r => r.repo_id === id) ?? null);
    const router = new RepoRouter(home,{getRepo,listRepos});
    expect((await router.resolve('org/pay')).ok).toBe(true);
    expect((await router.resolve('org/pay')).ok).toBe(true);
    expect(getRepo).toHaveBeenCalledTimes(1);
    expect(listRepos).not.toHaveBeenCalled();
    expect(await router.resolve('pay')).toMatchObject({ok:false,reason:'ambiguous'});
    expect(listRepos).toHaveBeenCalledTimes(1);
  });

  it('reopens a continuously accessed snapshot at 30 minutes', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const router = new RepoRouter(home,{getRepo:lookup, openGraph:async () => fakeGraph()});
    const result = await router.resolve('team0::org/r1');
    if (!result.ok) throw new Error('unresolved');
    const cg = await router.open(result.repo);
    now.mockReturnValue(29*60_000);
    expect(await router.open(result.repo)).toBe(cg);
    now.mockReturnValue(30*60_000);
    expect(await router.open(result.repo)).not.toBe(cg);
    expect(cg.destroy).toHaveBeenCalledTimes(1);
    router.closeAll();
  });

  it('holds one snapshot until the calling tool finishes across a concurrent refresh', async () => {
    const getRepo = vi.fn(lookup);
    const router = new RepoRouter(home,{getRepo, openGraph:async () => fakeGraph()});
    let release!: () => void, active!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { active = resolve; });
    let first!: CodeGraph;
    const key = 'team0::org/r1';
    const run = router.withRequest(async () => {
      const r = await router.resolve(key);
      if (!r.ok) throw new Error('unresolved');
      first = await router.open(r.repo);
      active();
      await wait;
      const again = await router.resolve(key);
      if (!again.ok) throw new Error('unresolved');
      expect(await router.open(again.repo)).toBe(first);
      expect(first.destroy).not.toHaveBeenCalled();
    });
    await started;
    getRepo.mockResolvedValueOnce(row('org/r1', 'cg-rebuilt'));
    const fresh = await router.resolve(key);
    if (!fresh.ok) throw new Error('unresolved');
    const newer = await router.open(fresh.repo);
    expect(newer).not.toBe(first);
    expect(first.destroy).not.toHaveBeenCalled();
    release();
    await run;
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(getRepo).toHaveBeenCalledTimes(2);
    router.closeAll();
  });

  it('checkout and writer resolution use the default catalog by key with no list on hit', async () => {
    fs.writeFileSync(path.join(root,'spannercg.json'), JSON.stringify({repoId:'org/r1'}));
    const getRepo = vi.fn(async () => row('org/r1','cg-r1')), listRepos = vi.fn(async () => []);
    const open = vi.spyOn(RegistryStore,'open').mockReturnValue({getRepo,listRepos,close:async () => {}} as unknown as RegistryStore);
    const env = {XDG_CONFIG_HOME:root, APPDATA:root};
    expect(await resolveAttachBackend(root, {env})).toMatchObject({ok:true,cfg:{instance:'primary', database:'cg-r1'}});
    expect(await resolveWriterTarget(root, {env})).toMatchObject({cfg:{instance:'primary',database:'cg-r1'}});
    expect(getRepo).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith(home);
    expect(listRepos).not.toHaveBeenCalled();
  });
});
