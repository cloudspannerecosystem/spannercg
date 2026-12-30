/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Engineer-attach resolution (CUJ J3) — the repo commits only its identity
 * (repoId / git origin); coordinates live off-repo (env or machine config);
 * the graph database comes from a registry lookup. Covers identity sources,
 * coordinate precedence, the sync root-walk gate, and every typed failure of
 * the async resolver — all with fakes, no Spanner.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  readCommittedRepoId,
  gitOriginSlug,
  attachRepoIdentity,
  resolveRegistryCoords,
  hasAttachIdentity,
  resolveAttachBackend,
  resolveWriterTarget,
  __clearAttachCachesForTests,
} from '../src/db/attach-resolver';
import { isSpannerAttachRoot } from '../src/directory';
import type { RegistryRepoRow } from '../src/registry/registry-store';

const ENV_KEYS = [
  'SPANNERCG_REGISTRY_REPO_ID', 'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_PROJECT', 'SPANNERCG_REGISTRY_DATABASE',
  'SPANNERCG_REGISTRY_ENDPOINT', 'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_ENDPOINT',
  'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_DATABASE', 'SPANNERCG_SPANNER_PROJECT',
  'XDG_CONFIG_HOME', 'APPDATA',
];

let dir: string;
let configHome: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-'));
  configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xdg-'));
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  // Point the machine config at an isolated temp dir on every platform.
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.APPDATA = configHome;
  __clearAttachCachesForTests();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(configHome, { recursive: true, force: true });
});

function writeMachineConfig(cfg: object): void {
  const d = path.join(configHome, 'spannercg');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(cfg));
  __clearAttachCachesForTests(); // the coords/result caches must see the new file
}

function writeRepoConfig(cfg: object): void {
  fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify(cfg));
  __clearAttachCachesForTests();
}

function writeGitOrigin(url: string): void {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
}

const row = (repoId: string, db: string): RegistryRepoRow => ({
  repo_id: repoId, git_remote: null, default_branch: 'main', graph_database: db,
  languages: ['go'], head_sha: 'abc', extractor_version: '25', artifact_policy: 'none',
  writer_epoch: 1, active_job_id: null, updated_at: '2026-08-21T00:00:00Z',
});

describe('repo identity', () => {
  it('reads a top-level repoId (the engineer-attach shape)', () => {
    writeRepoConfig({ repoId: 'acme/app', exclude: ['vendor/**'] });
    expect(readCommittedRepoId(dir)).toBe('acme/app');
  });

  it('falls back to registry.repoId (the writer-side shape)', () => {
    writeRepoConfig({ registry: { repoId: 'acme/writer', instance: 'i' } });
    expect(readCommittedRepoId(dir)).toBe('acme/writer');
  });

  it('derives owner/repo from https, scp-like, and ssh git origins', () => {
    for (const [url, want] of [
      ['https://github.com/acme/payments.git', 'acme/payments'],
      ['git@github.com:acme/payments.git', 'acme/payments'],
      ['ssh://git@gitlab.corp/platform/payments', 'platform/payments'],
      ['https://gitlab.corp/group/subgroup/payments.git', 'subgroup/payments'], // last two segments
    ] as const) {
      writeGitOrigin(url);
      expect(gitOriginSlug(dir), url).toBe(want);
    }
  });

  it('yields no identity for a bare dir, and committed repoId beats git origin', () => {
    expect(attachRepoIdentity(dir)).toBeNull();
    writeGitOrigin('https://github.com/from/origin.git');
    writeRepoConfig({ repoId: 'from/config' });
    expect(attachRepoIdentity(dir)).toBe('from/config');
  });
});

describe('registry coordinates (env → machine config)', () => {
  it('returns null when nothing names an instance (fail-closed)', () => {
    expect(resolveRegistryCoords()).toBeNull();
  });

  it('reads the machine config (cloud and omni), and Layer 1 env overrides machine config completely', () => {
    writeMachineConfig({ project: 'p1', instance: 'i1', registryDatabase: 'reg1' });
    expect(resolveRegistryCoords()).toEqual({ backend: 'cloud', gcpProjectId: 'p1', instance: 'i1', database: 'reg1' });

    writeMachineConfig({ backend: 'omni', endpoint: 'localhost:15000', registryDatabase: 'reg1' });
    expect(resolveRegistryCoords()).toEqual({ backend: 'omni', gcpProjectId: 'default', instance: 'default', database: 'reg1', endpoint: 'localhost:15000' });

    process.env.SPANNERCG_SPANNER_BACKEND = 'omni';
    process.env.SPANNERCG_SPANNER_ENDPOINT = 'localhost:9999';
    process.env.SPANNERCG_REGISTRY_DATABASE = 'reg-env';
    __clearAttachCachesForTests(); // coords micro-cache would mask the env change
    expect(resolveRegistryCoords()).toEqual({
      backend: 'omni',
      gcpProjectId: 'default',
      instance: 'default',
      database: 'reg-env',
      endpoint: 'localhost:9999',
    });
  });
});

describe('hasAttachIdentity + isSpannerAttachRoot (sync gate)', () => {
  it('true only when BOTH a COMMITTED repoId and coordinates exist', () => {
    expect(hasAttachIdentity(dir)).toBe(false);           // neither
    writeRepoConfig({ repoId: 'acme/app' });
    expect(hasAttachIdentity(dir)).toBe(false);           // identity, no coords
    writeMachineConfig({ instance: 'i1' });
    expect(hasAttachIdentity(dir)).toBe(true);            // both
  });

  it('a git origin alone does NOT gate the walk — explicit opt-in only', () => {
    // Without this, every cloned repo on a configured machine became a
    // spannercg root: daemons + .spannercg/ in unrelated repos, and nested
    // clones shadowing their initialized ancestor.
    writeMachineConfig({ instance: 'i1' });
    writeGitOrigin('https://github.com/acme/app.git');
    expect(hasAttachIdentity(dir)).toBe(false);
    expect(isSpannerAttachRoot(dir)).toBe(false);
    // The origin still works as identity at explicit open time.
    expect(attachRepoIdentity(dir)).toBe('acme/app');
  });

  it('a whitespace-stuffed .git/config cannot wedge the gate (ReDoS guard)', () => {
    writeMachineConfig({ instance: 'i1' });
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    // 4MB of newlines inside the origin section — the old regex went quadratic.
    fs.writeFileSync(path.join(dir, '.git', 'config'),
      '[remote "origin"]\n' + '\n'.repeat(4 * 1024 * 1024) + '\turl = x\n');
    const t0 = Date.now();
    expect(gitOriginSlug(dir)).toBeNull(); // over the size cap → no identity
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('isSpannerAttachRoot: identity gate only — a legacy spanner block no longer counts', () => {
    writeRepoConfig({ spanner: { instance: 'i', database: 'd' } });
    expect(isSpannerAttachRoot(dir)).toBe(false);         // coordinates in the repo are dead
    writeRepoConfig({ repoId: 'acme/app' });
    expect(isSpannerAttachRoot(dir)).toBe(false);         // no coords on this machine
    writeMachineConfig({ instance: 'i1' });
    expect(isSpannerAttachRoot(dir)).toBe(true);          // engineer-attach shape
  });
});

/** Test wrapper: the production result cache (60s fail TTL) would replay the
 *  first answer when only the injected lister changes — clear per call. */
async function resolveFresh(...args: Parameters<typeof resolveAttachBackend>) {
  __clearAttachCachesForTests();
  return resolveAttachBackend(...args);
}

describe('resolveAttachBackend', () => {
  it('uses point reads for shared readers and writers and isolates changed checkout identities', async () => {
    writeMachineConfig({ instance: 'i1' });
    writeRepoConfig({ repoId: 'acme/app' });
    let reads = 0;
    const deps = {
      getRepo: async (_coords: unknown, id: string) => { reads++; return row(id, 'cg-' + id.split('/').pop()); },
      listRepos: async () => { throw new Error('should not scan'); },
    };
    const cfg = { database: 'cg-app' };
    for (const res of await Promise.all(Array.from({ length: 10 }, () => resolveAttachBackend(dir, deps)))) {
      expect(res).toMatchObject({ ok: true, cfg });
    }
    expect(reads).toBe(1);
    expect(await resolveWriterTarget(dir, deps)).toMatchObject({ cfg });
    expect(reads).toBe(2);
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/other' }));
    expect(await resolveAttachBackend(dir, deps)).toMatchObject({ cfg: { database: 'cg-other' } });
  });

  it('never guesses the writer database on an outage', async () => {
    writeMachineConfig({ instance: 'i1' });
    writeRepoConfig({ repoId: 'acme/app' });
    await expect(resolveWriterTarget(dir, { getRepo: async () => { throw new Error('offline'); } })).rejects.toThrow(/offline/);
    const first = await resolveWriterTarget(dir, { getRepo: async () => null });
    expect(first?.cfg.database).toBe('cg-acme-app');
  });

  it('short-circuits on the env pin (SPANNERCG_SPANNER_*); a committed spanner block is ignored', async () => {
    // A legacy committed block must NOT resolve — coordinates live off-repo.
    writeRepoConfig({ spanner: { instance: 'i', database: 'd', endpoint: 'localhost:15000' } });
    const dead = await resolveFresh(dir, { listRepos: async () => { throw new Error('must not be called'); } });
    expect(dead).toMatchObject({ ok: false, reason: 'no-identity' });
    process.env.SPANNERCG_SPANNER_INSTANCE = 'i';
    process.env.SPANNERCG_SPANNER_DATABASE = 'd';
    const res = await resolveFresh(dir, { listRepos: async () => { throw new Error('must not be called'); } });
    expect(res).toMatchObject({ ok: true, source: 'env', cfg: { instance: 'i', database: 'd' } });
  });

  it('resolves repoId → registry → graph_database for both cloud and omni profiles', async () => {
    writeRepoConfig({ repoId: 'acme/app' });
    writeMachineConfig({ project: 'p', instance: 'i1', registryDatabase: 'reg' });
    const res = await resolveFresh(dir, {
      listRepos: async (coords) => {
        expect(coords).toMatchObject({ instance: 'i1', database: 'reg', gcpProjectId: 'p' });
        return [row('other/repo', 'cg-other'), row('acme/app', 'cg-acme-app')];
      },
    });
    expect(res).toMatchObject({
      ok: true, source: 'registry', repoId: 'acme/app',
      cfg: { backend: 'cloud', instance: 'i1', database: 'cg-acme-app', gcpProjectId: 'p' },
    });

    writeMachineConfig({ backend: 'omni', endpoint: 'localhost:15000', registryDatabase: 'reg' });
    const omniRes = await resolveFresh(dir, {
      listRepos: async (coords) => {
        expect(coords).toMatchObject({ instance: 'default', database: 'reg', endpoint: 'localhost:15000' });
        return [row('acme/app', 'cg-acme-app')];
      },
    });
    expect(omniRes).toMatchObject({
      ok: true, source: 'registry', repoId: 'acme/app',
      cfg: { backend: 'omni', instance: 'default', database: 'cg-acme-app', endpoint: 'localhost:15000', gcpProjectId: 'default' },
    });
  });

  it('binds both readers and writers to the canonical repo in a shared database', async () => {
    const env = { SPANNERCG_SPANNER_INSTANCE: 'i', SPANNERCG_SPANNER_DATABASE: 'shared:pool-a' };
    await expect(resolveWriterTarget(dir, { env })).rejects.toThrow(/repository ID/);
    await expect(resolveFresh(dir, { env })).rejects.toThrow(/repository ID/);
    writeRepoConfig({ repoId: 'acme/app' });
    const cfg = { database: 'shared:pool-a', repoId: 'acme/app' };
    expect(await resolveWriterTarget(dir, { env })).toMatchObject({ cfg });
    expect(await resolveFresh(dir, { env })).toMatchObject({ cfg });
    writeMachineConfig({ instance: 'i' });
    const deps = { listRepos: async () => [row('acme/app', cfg.database), row('acme/other', cfg.database)] };
    expect(await resolveFresh(dir, deps)).toMatchObject({ cfg });
    expect(await resolveWriterTarget(dir, deps)).toMatchObject({ cfg });
    writeRepoConfig({ repoId: 'ACME/Other' });
    expect(await resolveAttachBackend(dir, deps)).toMatchObject({ cfg: { ...cfg, repoId: 'acme/other' } });
    await expect(resolveWriterTarget(dir, { listRepos: async () => { throw new Error('offline'); } })).rejects.toThrow(/offline/);
  });

  it('matches case-insensitively only when unambiguous, never fuzzy', async () => {
    writeRepoConfig({ repoId: 'ACME/App' });
    writeMachineConfig({ instance: 'i1' });
    const ci = await resolveFresh(dir, { listRepos: async () => [row('acme/app', 'cg-a')] });
    expect(ci).toMatchObject({ ok: true, repoId: 'acme/app' });
    // Two case-variants → ambiguous → not registered (no guessing on attach).
    const ambiguous = await resolveFresh(dir, {
      listRepos: async () => [row('acme/app', 'cg-a'), row('Acme/App', 'cg-b')],
    });
    expect(ambiguous).toMatchObject({ ok: false, reason: 'repo-not-registered' });
    // A suffix match is NOT attachment-worthy either.
    writeRepoConfig({ repoId: 'app' });
    const suffix = await resolveFresh(dir, { listRepos: async () => [row('acme/app', 'cg-a')] });
    expect(suffix).toMatchObject({ ok: false, reason: 'repo-not-registered' });
  });

  it('returns each typed failure with actionable detail', async () => {
    // no identity
    let res = await resolveFresh(dir, { listRepos: async () => [] });
    expect(res).toMatchObject({ ok: false, reason: 'no-identity' });
    // identity, no coords
    writeRepoConfig({ repoId: 'acme/app' });
    res = await resolveFresh(dir, { listRepos: async () => [] });
    expect(res).toMatchObject({ ok: false, reason: 'no-coords' });
    if (!res.ok) expect(res.detail).toContain('spannercg setup');
    // coords, repo not in the phone book
    writeMachineConfig({ instance: 'i1' });
    res = await resolveFresh(dir, { listRepos: async () => [row('other/repo', 'cg-o')] });
    expect(res).toMatchObject({ ok: false, reason: 'repo-not-registered' });
    // registry read blows up
    res = await resolveFresh(dir, { listRepos: async () => { throw new Error('ECONNREFUSED'); } });
    expect(res).toMatchObject({ ok: false, reason: 'registry-unreachable' });
    if (!res.ok) expect(res.detail).toContain('acme/app');
  });
});
