/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * RepoRouter name resolution (E3 / task #54). Pure matrix: exact → unique
 * suffix → ambiguous → unknown, plus the empty-instance case. No registry, no
 * Spanner — just resolveRepoName against a fixed repo list.
 */

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RepoRouter, resolveRepoName, type RepoInfo } from '../src/mcp/repo-router';
import { MCPEngine } from '../src/mcp/engine';
import { globalConfigPath, writeConnectionProfile } from '../src/setup/global-config';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import type { CodeGraph } from '../src/index';
import type { RegistryRepoRow } from '../src/registry/registry-store';

const repo = (repoId: string): RepoInfo => ({
  repoId, graphDatabase: `cg-${repoId.replace(/\//g, '-')}`, headSha: null, languages: null, updatedAt: new Date(0).toISOString(),
});

const REPOS = [
  repo('jetbrains/intellij-community'),
  repo('spring-projects/spring-framework'),
  repo('acme/service-a'),
  repo('acme/payments'),
  repo('legacy/payments'),
];

describe('resolveRepoName', () => {
  it('exact repo_id wins', () => {
    const r = resolveRepoName('acme/service-a', REPOS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.repo.repoId).toBe('acme/service-a');
  });

  it('unique last-segment prefix resolves ("intellij" → jetbrains/intellij-community)', () => {
    const r = resolveRepoName('intellij', REPOS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.repo.repoId).toBe('jetbrains/intellij-community');
  });

  it('unique suffix resolves ("service-a" → acme/service-a)', () => {
    const r = resolveRepoName('service-a', REPOS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.repo.repoId).toBe('acme/service-a');
  });

  it('case-insensitive', () => {
    const r = resolveRepoName('IntelliJ', REPOS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.repo.repoId).toBe('jetbrains/intellij-community');
  });

  it('ambiguous last-segment returns the candidates, never guesses', () => {
    const r = resolveRepoName('payments', REPOS);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('ambiguous');
      expect(r.candidates.map((c) => c.repoId).sort()).toEqual(['acme/payments', 'legacy/payments']);
    }
  });

  it('unknown name returns the full list to self-heal from', () => {
    const r = resolveRepoName('nonesuch', REPOS);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('unknown');
      expect(r.candidates.length).toBe(REPOS.length);
    }
  });

  it('empty name is unknown (with the full list)', () => {
    const r = resolveRepoName('  ', REPOS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('unknown');
  });

  it('empty instance → unknown with no candidates', () => {
    const r = resolveRepoName('anything', []);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.candidates.length).toBe(0);
  });
});

function fakeRegistryRow(over: Partial<RegistryRepoRow> = {}): RegistryRepoRow {
  return {
    repo_id: 'acme/service-a',
    git_remote: null,
    default_branch: 'main',
    graph_database: 'cg-acme-service-a',
    languages: ['typescript'],
    head_sha: '11111111',
    extractor_version: '25',
    artifact_policy: 'scip',
    writer_epoch: 1,
    active_job_id: null,
    updated_at: '2026-11-05T10:00:00.000Z',
    ...over,
  };
}

describe('RepoRouter handle freshness, single-flight deduplication, and Omni label', () => {
  const cloud = { backend: 'cloud' as const, instance: 'cg-shared', gcpProjectId: 'project' };

  it('coalesces cold and expired exact reads without loading the directory', async () => {
    const id = 'acme/app';
    let version = 'a';
    const point = vi.fn(async (repo_id: string) => fakeRegistryRow({ repo_id, updated_at: version, graph_database: 'cg-app' }));
    const list = vi.fn(async () => []);
    const openGraph = vi.fn(async () => ({ destroy() {} } as CodeGraph));
    const router = new RepoRouter(cloud, { getRepo: point, listRepos: list, openGraph });
    vi.useFakeTimers();
    try {
      for (const value of ['a', 'b']) {
        version = value;
        const burst = await Promise.all(Array.from({ length: 32 }, () => router.resolve(' acme/app ')));
        for (const result of burst) expect(result).toMatchObject({ ok: true, repo: { repoId: id, updatedAt: value } });
        const hit = await router.resolve(id);
        if (!hit.ok) throw new Error('lost exact hit');
        await router.open(hit.repo);
        vi.advanceTimersByTime(61_000);
      }
      expect(point).toHaveBeenCalledTimes(2);
      expect(list).not.toHaveBeenCalled();
      expect(openGraph).toHaveBeenCalledTimes(2);
      expect(openGraph).toHaveBeenCalledWith(expect.objectContaining({ database: 'cg-app' }), expect.any(String));
    } finally {
      vi.useRealTimers();
      router.closeAll();
    }
  });

  it('preserves ambiguity and never resurrects a deleted exact ID from an older list', async () => {
    const rows = ['a/app', 'b/app'].map(repo_id => fakeRegistryRow({ repo_id }));
    const router = new RepoRouter(cloud, {
      getRepo: async (id) => rows.find(r => r.repo_id === id) ?? null,
      listRepos: async () => [...rows],
    });
    expect(await router.resolve('app')).toMatchObject({ ok: false, reason: 'ambiguous' });
    rows.pop();
    expect(await router.resolve('b/app')).toMatchObject({ ok: false, reason: 'unknown' });
    expect(await router.resolve('app')).toMatchObject({ ok: true, repo: { repoId: 'a/app' } });
  });

  it('allows a stale Cloud point on outage and fails closed on Omni', async () => {
    const row = fakeRegistryRow();
    const getRepo = vi.fn(async () => row);
    const deps = { getRepo, resolveFreshnessTtlMs: 0 };
    const omni = new RepoRouter({ backend: 'omni', endpoint: 'localhost:15000', instance: 'default' }, deps);
    const remote = new RepoRouter(cloud, deps);
    const hit = await remote.resolve(row.repo_id);
    await omni.resolve(row.repo_id);
    getRepo.mockRejectedValue(new Error('offline'));
    expect(await remote.resolve(row.repo_id)).toEqual(hit);
    await expect(omni.resolve(row.repo_id)).rejects.toThrow(/offline/);
  });

  it('bounds cold opens and protects leased graphs during eviction and shutdown', async () => {
    const destroy = vi.fn();
    const openGraph = vi.fn(async () => ({ destroy } as unknown as CodeGraph));
    const router = new RepoRouter(cloud, { openGraph });
    await router.withHandles(async () => {
      const burst = await Promise.allSettled(Array.from({ length: 256 }, (_, i) => router.open(repo(String(i)))));
      expect(openGraph).toHaveBeenCalledTimes(64);
      expect(burst.filter(r => r.status === 'fulfilled')).toHaveLength(64);
      await expect(router.open(repo('extra'))).rejects.toThrow(/in use.*Retry/);
      router.closeAll();
      expect(destroy).not.toHaveBeenCalled();
    });
    expect(destroy).toHaveBeenCalledTimes(64);
  });

  it('releases failed reservations and keeps the old generation live for its reader', async () => {
    const destroy = vi.fn();
    const openGraph = vi.fn(async () => ({ destroy } as unknown as CodeGraph)).mockRejectedValueOnce(new Error('failed'));
    const router = new RepoRouter(cloud, { openGraph });
    const first = repo('a/app');
    await expect(router.open(first)).rejects.toThrow(/failed/);
    await router.withHandles(async () => {
      const old = await router.open(first);
      expect(await router.open({ ...first, updatedAt: 'later' })).not.toBe(old);
      expect(destroy).not.toHaveBeenCalled();
    });
    router.closeAll();
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it('formats instanceLabel as "omni @ <endpoint>" on Omni and "<instance>" on Cloud', () => {
    const omniRouter = new RepoRouter({
      backend: 'omni',
      instance: 'default',
      database: 'codegraph-registry',
      endpoint: 'localhost:15000',
    });
    expect(omniRouter.instanceLabel).toBe('omni @ localhost:15000');

    const cloudRouter = new RepoRouter({
      backend: 'cloud',
      gcpProjectId: 'my-proj',
      instance: 'cg-shared',
      database: 'codegraph-registry',
    });
    expect(cloudRouter.instanceLabel).toBe('cg-shared');
  });

  it('reuses handle when updatedAt & graphDatabase match, and disposes + reopens when updatedAt or graphDatabase changes', async () => {
    let currentRow = fakeRegistryRow({ updated_at: '2026-11-05T10:00:00.000Z' });
    let listCalls = 0;
    let openCalls = 0;
    const destroyed: number[] = [];

    const router = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        resolveFreshnessTtlMs: 0,
        listRepos: async () => {
          listCalls++;
          return [currentRow];
        },
        openGraph: async () => {
          const id = ++openCalls;
          return {
            id,
            destroy: () => {
              destroyed.push(id);
            },
          } as unknown as CodeGraph;
        },
      }
    );

    // 1. First resolve + open:
    const r1 = await router.resolve('service-a');
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const cg1 = await router.open(r1.repo);
    expect((cg1 as unknown as { id: number }).id).toBe(1);
    expect(openCalls).toBe(1);
    expect(destroyed).toEqual([]);

    // 2. Second resolve + open with unchanged updated_at reuses cg1:
    const r2 = await router.resolve('service-a');
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    const cg2 = await router.open(r2.repo);
    expect(cg2).toBe(cg1);
    expect(openCalls).toBe(1);
    expect(destroyed).toEqual([]);
    expect(listCalls).toBeGreaterThanOrEqual(2); // resolve refreshed because handle was cached

    // 3. Simulate `spannercg sync` bumping repos.updated_at in the catalog:
    currentRow = fakeRegistryRow({ updated_at: '2026-11-05T10:05:00.000Z', head_sha: '22222222' });
    const r3 = await router.resolve('service-a');
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.repo.updatedAt).toBe('2026-11-05T10:05:00.000Z');
    const cg3 = await router.open(r3.repo);
    expect((cg3 as unknown as { id: number }).id).toBe(2);
    expect(destroyed).toEqual([1]); // stale handle #1 disposed

    // 4. Simulate `drop-repo` + re-index changing graph_database:
    currentRow = fakeRegistryRow({
      updated_at: '2026-11-05T10:05:00.000Z',
      graph_database: 'cg-acme-service-a-v2',
    });
    const r4 = await router.resolve('service-a');
    expect(r4.ok).toBe(true);
    if (!r4.ok) return;
    const cg4 = await router.open(r4.repo);
    expect((cg4 as unknown as { id: number }).id).toBe(3);
    expect(destroyed).toEqual([1, 2]);

    router.closeAll();
    expect(destroyed).toEqual([1, 2, 3]);

    // 5. Verify default 5_000ms resolveFreshnessTtlMs avoids redundant listRepos() within the 5s window:
    let defaultTtlListCalls = 0;
    const defaultTtlRouter = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        listRepos: async () => {
          defaultTtlListCalls++;
          return [currentRow];
        },
        openGraph: async () => ({ id: 99, destroy: () => {} } as unknown as CodeGraph),
      }
    );
    const d1 = await defaultTtlRouter.resolve('service-a');
    expect(d1.ok).toBe(true);
    if (d1.ok) await defaultTtlRouter.open(d1.repo);
    expect(defaultTtlListCalls).toBe(1);
    const d2 = await defaultTtlRouter.resolve('service-a');
    expect(d2.ok).toBe(true);
    expect(defaultTtlListCalls).toBe(1); // Skipped redundant listRepos(true) inside 5s TTL
    defaultTtlRouter.closeAll();
  });

  it('deduplicates concurrent open(repo) calls via single-flight promise', async () => {
    let openCalls = 0;
    const router = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        openGraph: async () => {
          openCalls++;
          await new Promise((r) => setTimeout(r, 25));
          return { id: openCalls, destroy: () => {} } as unknown as CodeGraph;
        },
      }
    );

    const targetRepo: RepoInfo = {
      repoId: 'acme/service-a',
      graphDatabase: 'cg-acme-service-a',
      headSha: '11111111',
      languages: ['typescript'],
      updatedAt: '2026-11-05T10:00:00.000Z',
    };

    const results = await Promise.all(Array.from({ length: 10 }, () => router.open(targetRepo)));
    expect(openCalls).toBe(1);
    for (const cg of results) {
      expect(cg).toBe(results[0]);
    }
    router.closeAll();
  });

  it('on refresh failure with warm listCache, throws RegistryUnavailableError on Omni but serves stale cache on Cloud (R2-2b)', async () => {
    const row = fakeRegistryRow();
    let shouldFail = false;

    const omniRouter = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        listRepos: async () => {
          if (shouldFail) throw new Error('ECONNREFUSED localhost:15000');
          return [row];
        },
      }
    );
    const cloudRouter = new RepoRouter(
      { backend: 'cloud', gcpProjectId: 'p', instance: 'cg-shared', database: 'codegraph-registry' },
      {
        listRepos: async () => {
          if (shouldFail) throw new Error('14 UNAVAILABLE: transient blip');
          return [row];
        },
      }
    );

    // Warm both caches:
    expect(await omniRouter.listRepos()).toHaveLength(1);
    expect(await cloudRouter.listRepos()).toHaveLength(1);

    // Force refresh while backend fails:
    shouldFail = true;
    await expect(omniRouter.listRepos(true)).rejects.toThrow(/omni @ localhost:15000/);
    const staleCloud = await cloudRouter.listRepos(true);
    expect(staleCloud).toHaveLength(1);
    expect(staleCloud[0]?.repoId).toBe('acme/service-a');
  });
});

describe('MCPEngine config.json mtimeMs hot-reload', () => {
  it('re-binds RepoRouter and resets an attached default CodeGraph when config.json mtimeMs changes (R2-2c)', async () => {
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-engine-mtime-'));
    const emptyWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-engine-ws-'));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedAppData = process.env.APPDATA;
    process.env.XDG_CONFIG_HOME = tmpXdg;
    process.env.APPDATA = tmpXdg;
    __clearAttachCachesForTests();

    const warmSpy = vi.spyOn(RepoRouter.prototype, 'warm').mockImplementation(() => {});
    const engine = new MCPEngine({ watch: false, queryPool: false });
    try {
      // 1. Initial Cloud config:
      writeConnectionProfile(
        { backend: 'cloud', project: 'acme-prod', instance: 'cg-cloud-1' },
        { registryDatabase: 'codegraph-registry' }
      );
      __clearAttachCachesForTests();
      await engine.ensureInitialized(emptyWorkspace);

      // Attach a fake default CodeGraph (`isAttached() === true`) onto the engine + toolHandler:
      let attachedClosed = 0;
      const fakeAttachedCg = {
        isAttached: () => true,
        close: () => {
          attachedClosed++;
        },
      } as unknown as CodeGraph;
      (engine as unknown as { cg: CodeGraph | null }).cg = fakeAttachedCg;
      engine.getToolHandler().setDefaultCodeGraph(fakeAttachedCg);
      expect(engine.hasDefaultCodeGraph()).toBe(true);

      const handler = engine.getToolHandler() as unknown as { repoRouter: RepoRouter | null };
      const firstRouter = handler.repoRouter;
      expect(firstRouter).not.toBeNull();
      expect(firstRouter!.instanceLabel).toBe('cg-cloud-1');

      // 2. Calling getToolHandler() when mtimeMs is unchanged keeps the exact same RepoRouter and attached CodeGraph:
      expect((engine.getToolHandler() as unknown as { repoRouter: RepoRouter | null }).repoRouter).toBe(firstRouter);
      expect(engine.hasDefaultCodeGraph()).toBe(true);
      expect(attachedClosed).toBe(0);

      // 3. Rewrite config.json to switch to local Spanner Omni and bump mtime:
      writeConnectionProfile(
        { backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' },
        { registryDatabase: 'codegraph-registry' }
      );
      const cfgFile = globalConfigPath();
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(cfgFile, future, future);
      __clearAttachCachesForTests();

      // 4. Next getToolHandler() detects the mtimeMs change, closes & clears the attached CodeGraph, and re-binds RepoRouter to Omni:
      const secondRouter = (engine.getToolHandler() as unknown as { repoRouter: RepoRouter | null }).repoRouter;
      expect(warmSpy).not.toHaveBeenCalled();
      expect(secondRouter).not.toBeNull();
      expect(secondRouter).not.toBe(firstRouter);
      expect(secondRouter!.instanceLabel).toBe('omni @ 127.0.0.1:15000');
      expect(attachedClosed).toBe(1);
      expect(engine.hasDefaultCodeGraph()).toBe(false);
    } finally {
      warmSpy.mockRestore();
      engine.stop();
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = savedAppData;
      __clearAttachCachesForTests();
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      fs.rmSync(emptyWorkspace, { recursive: true, force: true });
    }
  });
});
