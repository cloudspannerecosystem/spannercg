/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The coordinate-free config surface — the parts that run WITHOUT a network:
 *
 *   - classifySpannerError: every gRPC/auth failure maps to one actionable
 *     guidance string (the preflight's whole value is these messages).
 *   - writeRepoId: the ONLY thing the bind step commits — a top-level
 *     `repoId`, merged without clobbering sibling keys. No cloud coordinate
 *     ever lands in spannercg.json.
 *   - defaultSpannerDatabaseId: repoId folding (incl. owner/repo slashes) +
 *     Spanner's 30-char limit.
 *   - envSpannerBackendConfig / envRegistryBackendConfig: the env pins that
 *     replace committed blocks for CI and tests.
 *   - CLI: the retired verbs (`init`, `attach`) and flags (`--spanner-*`)
 *     stay retired, and `index` never writes coordinates to spannercg.json.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classifySpannerError } from '../src/db/spanner-preflight';
import {
  envSpannerBackendConfig,
  envRegistryBackendConfig,
  writeRepoId,
  readCommittedStoreSource,
  writeStoreSource,
  shouldStoreSource,
  defaultSpannerDatabaseId,
} from '../src/db/spanner-config';
import { readCommittedRepoId } from '../src/db/attach-resolver';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

describe('classifySpannerError', () => {
  const cfg = { gcpProjectId: 'proj-x', instance: 'inst-y', database: 'db-z' };

  it('UNAUTHENTICATED (16) → gcloud ADC guidance', () => {
    expect(classifySpannerError({ code: 16 }, cfg)).toContain('gcloud auth application-default login');
  });

  it('missing-ADC message text (no code) → gcloud ADC guidance', () => {
    expect(
      classifySpannerError(new Error('Could not load the default credentials'), cfg)
    ).toContain('gcloud auth application-default login');
  });

  it('PERMISSION_DENIED (7) → names the roles and the instance', () => {
    const msg = classifySpannerError({ code: 7 }, cfg);
    expect(msg).toContain('roles/spanner.databaseUser');
    expect(msg).toContain('roles/spanner.databaseAdmin');
    expect(msg).toContain('inst-y');
    expect(msg).toContain('proj-x');
  });

  it('NOT_FOUND (5) → names the instance and the project fallback', () => {
    const msg = classifySpannerError({ code: 5 }, { instance: 'inst-y', database: 'db-z' });
    expect(msg).toContain('inst-y');
    expect(msg).toContain('ADC default project');
  });

  it('connection refused WITH a local endpoint → Omni container guidance', () => {
    const msg = classifySpannerError(new Error('14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:15000'),
      { backend: 'omni', gcpProjectId: 'default', instance: 'default', database: 'db-z', endpoint: 'localhost:15000' });
    expect(msg).toContain('localhost:15000');
    expect(msg).toContain('docker');
  });

  it('anything else → surfaces the raw message', () => {
    expect(classifySpannerError(new Error('DEADLINE_EXCEEDED weirdness'), cfg)).toContain('DEADLINE_EXCEEDED weirdness');
  });
});

describe('writeRepoId / defaultSpannerDatabaseId', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-spanner-init-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates spannercg.json and round-trips through readCommittedRepoId', () => {
    writeRepoId(dir, 'acme/api');
    expect(readCommittedRepoId(dir)).toBe('acme/api');
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'spannercg.json'), 'utf-8'));
    // Identity only — never a coordinate key.
    expect(Object.keys(parsed)).toEqual(['repoId']);
  });

  it('preserves sibling keys and replaces an existing repoId', () => {
    const file = path.join(dir, 'spannercg.json');
    fs.writeFileSync(file, JSON.stringify({ exclude: ['vendor/'], repoId: 'old-name' }, null, 2));
    writeRepoId(dir, 'new-name');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(parsed.exclude).toEqual(['vendor/']);
    expect(parsed.repoId).toBe('new-name');
  });

  it('defaultSpannerDatabaseId folds the repoId and respects the 30-char limit', () => {
    expect(defaultSpannerDatabaseId('My_Big Repo!!')).toBe('cg-my-big-repo');
    expect(defaultSpannerDatabaseId('acme/api')).toBe('cg-acme-api');
    const long = defaultSpannerDatabaseId('a'.repeat(64));
    expect(long.length).toBeLessThanOrEqual(30);
    expect(long.startsWith('cg-')).toBe(true);
    expect(long.endsWith('-')).toBe(false);
  });

  it('gives long repo IDs with the same truncated prefix distinct database IDs (#46)', () => {
    const api = defaultSpannerDatabaseId('example-org/customer-portal-api');
    const dashboard = defaultSpannerDatabaseId('example-org/customer-portal-api-dashboard');

    expect(api).not.toBe(dashboard);
    expect(api.length).toBeLessThanOrEqual(30);
    expect(dashboard.length).toBeLessThanOrEqual(30);
  });

  it('shouldStoreSource defaults to false (opt-in) and respects precedence: explicitOpt > env > spannercg.json', () => {
    expect(readCommittedStoreSource(dir)).toBeUndefined();
    expect(shouldStoreSource(dir, undefined, {})).toBe(false);

    writeStoreSource(dir, true);
    expect(readCommittedStoreSource(dir)).toBe(true);
    expect(shouldStoreSource(dir, undefined, {})).toBe(true);

    // Env overrides spannercg.json
    expect(shouldStoreSource(dir, undefined, { SPANNERCG_STORE_SOURCE: '0' })).toBe(false);
    expect(shouldStoreSource(dir, undefined, { SPANNERCG_STORE_SOURCE: 'false' })).toBe(false);

    writeStoreSource(dir, false);
    expect(readCommittedStoreSource(dir)).toBe(false);
    expect(shouldStoreSource(dir, undefined, {})).toBe(false);
    expect(shouldStoreSource(dir, undefined, { SPANNERCG_STORE_SOURCE: '1' })).toBe(true);
    expect(shouldStoreSource(dir, undefined, { SPANNERCG_STORE_SOURCE: 'true' })).toBe(true);

    // Explicit CLI flag overrides both env and spannercg.json
    expect(shouldStoreSource(dir, true, { SPANNERCG_STORE_SOURCE: '0' })).toBe(true);
    expect(shouldStoreSource(dir, false, { SPANNERCG_STORE_SOURCE: '1' })).toBe(false);
  });
});

describe('env pins (the only per-repo coordinate override left)', () => {
  const KEYS = [
    'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_PROJECT', 'SPANNERCG_SPANNER_INSTANCE',
    'SPANNERCG_SPANNER_DATABASE', 'SPANNERCG_SPANNER_ENDPOINT',
    'SPANNERCG_REGISTRY_PROJECT', 'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_DATABASE',
    'SPANNERCG_REGISTRY_ENDPOINT', 'SPANNERCG_REGISTRY_REPO_ID',
  ];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('envSpannerBackendConfig needs Layer 1 (cloud instance or omni backend) AND database', () => {
    expect(envSpannerBackendConfig()).toBeNull();
    process.env.SPANNERCG_SPANNER_INSTANCE = 'i';
    expect(envSpannerBackendConfig()).toBeNull();
    process.env.SPANNERCG_SPANNER_DATABASE = 'd';
    expect(envSpannerBackendConfig()).toEqual({ backend: 'cloud', instance: 'i', database: 'd' });

    delete process.env.SPANNERCG_SPANNER_INSTANCE;
    process.env.SPANNERCG_SPANNER_BACKEND = 'omni';
    process.env.SPANNERCG_SPANNER_ENDPOINT = 'localhost:15000';
    expect(envSpannerBackendConfig()).toEqual({
      backend: 'omni',
      gcpProjectId: 'default',
      instance: 'default',
      database: 'd',
      endpoint: 'localhost:15000',
    });
  });

  it('envRegistryBackendConfig shares Layer 1 with the spanner profile AND requires SPANNERCG_REGISTRY_REPO_ID', () => {
    expect(envRegistryBackendConfig()).toBeNull();
    process.env.SPANNERCG_SPANNER_BACKEND = 'omni';
    process.env.SPANNERCG_SPANNER_ENDPOINT = 'localhost:15000';
    expect(envRegistryBackendConfig()).toBeNull();
    process.env.SPANNERCG_REGISTRY_REPO_ID = 'acme/api';
    expect(envRegistryBackendConfig()).toMatchObject({
      gcpProjectId: 'default',
      instance: 'default',
      repoId: 'acme/api',
      endpoint: 'localhost:15000',
    });
  });
});

describe('CLI: coordinates never touch spannercg.json', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-spanner-cli-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function alpha() { return 1; }\n');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (args: string[], extraEnv: Record<string, string> = {}): { out: string; code: number } => {
    try {
      const out = execFileSync(process.execPath, [CLI, ...args], {
        env: { ...process.env, SPANNERCG_SKIP_SPANNER_PREFLIGHT: '1', NO_COLOR: '1', SPANNERCG_TELEMETRY: '0', ...extraEnv },
        encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { out, code: 0 };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number };
      return { out: `${err.stdout ?? ''}${err.stderr ?? ''}`, code: err.status ?? 1 };
    }
  };

  it('plain local index writes no spannercg.json at all', () => {
    const { code } = run(['index', dir]);
    expect(code).toBe(0);
    expect(fs.existsSync(path.join(dir, '.spannercg'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'spannercg.json'))).toBe(false);
  });

  it('env-pinned index defaults to ephemeral (CI signature) and still writes no config file', () => {
    // Non-TTY + resolvable publish target + no .spannercg/ = stateless CI
    // default. The push fails against these fake coordinates (exit != 0) —
    // the pin here is what lands on DISK: no committed coordinates, and no
    // leftover workspace.
    const { code } = run(['index', dir], {
      SPANNERCG_SPANNER_BACKEND: 'omni', SPANNERCG_SPANNER_DATABASE: 'db-1', SPANNERCG_SPANNER_ENDPOINT: 'localhost:1',
    });
    expect(code).not.toBe(0);
    expect(fs.existsSync(path.join(dir, 'spannercg.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.spannercg'))).toBe(false);
  });

  it('the retired `--spanner-instance` flag is an unknown option', () => {
    const { out, code } = run(['index', dir, '--spanner-instance', 'inst-1']);
    expect(code).not.toBe(0);
    expect(out).toContain("unknown option '--spanner-instance'");
  });

  it('the retired `attach` verb is an unknown command', () => {
    const { out, code } = run(['attach', dir]);
    expect(code).not.toBe(0);
    expect(out).toContain("unknown command 'attach'");
  });

  it('the retired `init` verb is an unknown command', () => {
    const { out, code } = run(['init', dir]);
    expect(code).not.toBe(0);
    expect(out).toContain("unknown command 'init'");
  });

  it('index and sync advertise --store-source and --no-store-source', () => {
    const indexHelp = run(['index', '--help']);
    expect(indexHelp.code).toBe(0);
    expect(indexHelp.out).toContain('--store-source');
    expect(indexHelp.out).toContain('--no-store-source');

    const syncHelp = run(['sync', '--help']);
    expect(syncHelp.code).toBe(0);
    expect(syncHelp.out).toContain('--store-source');
    expect(syncHelp.out).toContain('--no-store-source');
  });
});
