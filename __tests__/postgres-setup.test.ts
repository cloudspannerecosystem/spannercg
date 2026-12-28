/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  pgProbeRemedy, PG_SETUP_CANCEL, runPostgresSetup, validatePgSetupFlags,
  type PgProbeResult, type PgSetupDeps, type PgSetupPrompter,
} from '../src/setup/postgres';
import { globalConfigPath, readGlobalConfig, writeGlobalConfig, writePostgresProfile } from '../src/setup/global-config';
import { isPgSelected, resolvePgProfile } from '../src/db/pg-config';

function fakePrompt(answers: string[] = []) {
  const log: string[] = [];
  const p: PgSetupPrompter = {
    intro: (m) => log.push(`intro:${m}`), outro: (m) => log.push(`outro:${m}`),
    info: (m) => log.push(`info:${m}`), error: (m) => log.push(`error:${m}`),
    text: async () => { const a = answers.shift(); return a === undefined ? PG_SETUP_CANCEL : a; },
    confirm: async () => false,
    task: async (_s, work) => work(),
  };
  return { p, log, text: () => log.join('\n') };
}

const okPre = { checked: true, ok: true, serverVersion: '16.2', canCreateSchema: true, schemaExists: false, hasGraph: false };

describe('validatePgSetupFlags', () => {
  it('is not engaged without PG intent', () => {
    expect(validatePgSetupFlags({})).toEqual({ ok: true, engaged: false });
    expect(validatePgSetupFlags({ backend: 'cloud' })).toEqual({ ok: true, engaged: false });
  });
  it('engages on --backend postgres|postgresql|pg or any --pg flag', () => {
    for (const b of ['postgres', 'PostgreSQL', 'pg']) expect(validatePgSetupFlags({ backend: b })).toEqual({ ok: true, engaged: true });
    expect(validatePgSetupFlags({ pgHost: 'h' })).toEqual({ ok: true, engaged: true });
    expect(validatePgSetupFlags({ createRoles: true })).toEqual({ ok: true, engaged: true });
  });
  it('rejects mixtures and bad values', () => {
    expect(validatePgSetupFlags({ backend: 'omni', pgHost: 'h' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', instance: 'i' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', pgUrl: 'postgres://h/d', pgHost: 'h' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', pgPort: '99999' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', pgSslmode: 'prefer' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', registrySchema: 'bad;name' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', pgUrl: 'not a url' })).toMatchObject({ ok: false });
  });
});

describe('runPostgresSetup', () => {
  let written: unknown[]; let wrote: number;
  const deps = (over: Partial<PgSetupDeps> & { mode: 'setup' | 'connect' }, pr: PgSetupPrompter): PgSetupDeps => ({
    prompt: pr, readConfig: () => ({}), writePostgres: (pg) => { written.push(pg); wrote++; return '/cfg.json'; },
    env: {}, nonInteractive: true, flags: { backend: 'postgres', pgHost: 'db.example', pgDatabase: 'cg', pgUser: 'alice' },
    preflight: async () => okPre, ...over,
  });
  beforeEach(() => { written = []; wrote = 0; });

  it('connect: probes the real read path, saves coordinates only', async () => {
    const f = fakePrompt();
    const r = await runPostgresSetup(deps({ mode: 'connect', probe: async () => ({ ok: true, repoCount: 3 }) }, f.p));
    expect(r.status).toBe('complete');
    expect(written).toEqual([{ host: 'db.example', port: 5432, database: 'cg', user: 'alice', sslmode: 'require', registrySchema: 'codegraph_registry' }]);
    expect(f.text()).toContain('3 repositories are served');
  });

  it('unreachable server writes nothing and says how to set the password', async () => {
    const f = fakePrompt();
    const r = await runPostgresSetup(deps({ mode: 'connect', preflight: async () => ({ ...okPre, ok: false, error: 'connection refused' }) }, f.p));
    expect(r.status).toBe('unreachable');
    expect(wrote).toBe(0);
    expect(f.text()).toContain('SPANNERCG_PG_PASSWORD');
  });

  it.each([
    ['PERMISSION_DENIED', /GRANT "cg_reader" TO "alice"/],
    ['UNAUTHENTICATED', /SPANNERCG_PG_PASSWORD/],
    ['NOT_FOUND', /setup --backend postgres/],
    ['UNAVAILABLE', /sslmode/],
    ['UNKNOWN', /boom/],
  ] as const)('connect probe failure %s maps to a remedy and writes nothing', async (code, re) => {
    const f = fakePrompt();
    const probe = async (): Promise<PgProbeResult> => ({ ok: false, code, message: 'boom' });
    const r = await runPostgresSetup(deps({ mode: 'connect', probe }, f.p));
    expect(r.status).toBe('probe-failed');
    expect(wrote).toBe(0);
    expect(f.text()).toMatch(re);
  });

  it('a password in the URL is used once, shown as not saved, never persisted or echoed', async () => {
    const f = fakePrompt(); let seen: string | undefined;
    const r = await runPostgresSetup(deps({
      mode: 'connect', flags: { backend: 'postgres', pgUrl: 'postgres://alice:s3cr3tpw@db.example:6543/cg?sslmode=verify-full' },
      probe: async (_p, pw) => { seen = pw; return { ok: true, repoCount: 0 }; },
    }, f.p));
    expect(r.status).toBe('complete');
    expect(seen).toBe('s3cr3tpw');
    expect(JSON.stringify(written)).not.toContain('s3cr3tpw');
    expect(f.text()).not.toContain('s3cr3tpw');
    expect(f.text()).toContain('used for this run only');
    expect(written[0]).toMatchObject({ host: 'db.example', port: 6543, sslmode: 'verify-full' });
  });

  it('env password wins over the URL one and suppresses the notice', async () => {
    const f = fakePrompt(); let seen: string | undefined;
    await runPostgresSetup(deps({
      mode: 'connect', env: { SPANNERCG_PG_PASSWORD: 'envpw' }, flags: { backend: 'postgres', pgUrl: 'postgres://a:urlpw@h/d' },
      probe: async (_p, pw) => { seen = pw; return { ok: true, repoCount: 1 }; },
    }, f.p));
    expect(seen).toBe('envpw');
    expect(f.text()).not.toContain('used for this run only');
  });

  it('setup: blocked when the login cannot create schemas; nothing written', async () => {
    const f = fakePrompt();
    const r = await runPostgresSetup(deps({ mode: 'setup', preflight: async () => ({ ...okPre, canCreateSchema: false }) }, f.p));
    expect(r.status).toBe('blocked');
    expect(wrote).toBe(0);
    expect(f.text()).toContain('GRANT CREATE ON DATABASE');
  });

  it('setup: bootstraps the registry, optionally creates roles, prints membership SQL, saves', async () => {
    const f = fakePrompt(); let boot = 0; let roles = 0;
    const r = await runPostgresSetup(deps({
      mode: 'setup', flags: { backend: 'postgres', pgHost: 'h', pgDatabase: 'd', createRoles: true },
      bootstrapRegistry: async () => { boot++; },
      ensureRoles: async () => { roles++; return { rolesCreated: ['cg_reader', 'cg_writer'], registryGranted: true, graphSchemasGranted: ['a'], ownershipTransferred: true }; },
    }, f.p));
    expect(r.status, f.text()).toBe('complete');
    expect([boot, roles, wrote]).toEqual([1, 1, 1]);
    expect(f.text()).toContain('GRANT cg_reader TO <login>;');
  });

  it('setup without --create-roles never touches roles', async () => {
    const f = fakePrompt(); let roles = 0;
    await runPostgresSetup(deps({ mode: 'setup', bootstrapRegistry: async () => undefined, ensureRoles: async () => { roles++; throw new Error('no'); } }, f.p));
    expect(roles).toBe(0);
  });

  it('setup: a login without CREATEROLE gets a clear message and nothing is saved', async () => {
    const f = fakePrompt();
    const r = await runPostgresSetup(deps({
      mode: 'setup', flags: { backend: 'postgres', pgHost: 'h', pgDatabase: 'd', createRoles: true },
      bootstrapRegistry: async () => undefined,
      ensureRoles: async () => { throw Object.assign(new Error('permission denied to create role'), { sqlstate: '42501' }); },
    }, f.p));
    expect(r.status).toBe('blocked');
    expect(wrote).toBe(0);
    expect(f.text()).toContain('CREATEROLE');
  });

  it('missing coordinates non-interactively is invalid; interactively prompts and can be cancelled', async () => {
    const f = fakePrompt();
    expect((await runPostgresSetup(deps({ mode: 'connect', flags: { backend: 'postgres' } }, f.p))).status).toBe('invalid');
    const g = fakePrompt(['db.x']); // host, then cancel at port
    expect((await runPostgresSetup(deps({ mode: 'connect', nonInteractive: false, flags: { backend: 'postgres' } }, g.p))).status).toBe('cancelled');
    expect(wrote).toBe(0);
  });

  it('interactive prompts fill defaults', async () => {
    const f = fakePrompt(['db.x', '', 'cg', '', '', '']);
    const r = await runPostgresSetup(deps({ mode: 'connect', nonInteractive: false, flags: { backend: 'postgres' }, probe: async () => ({ ok: true, repoCount: 1 }) }, f.p));
    expect(r.status).toBe('complete');
    expect(written[0]).toEqual({ host: 'db.x', port: 5432, database: 'cg', user: 'postgres', sslmode: 'require', registrySchema: 'codegraph_registry' });
  });

  it('pgProbeRemedy is exhaustive on codes', () => {
    const prof = { host: 'h', port: 5432, database: 'd', user: 'u', sslmode: 'require', registrySchema: 's' } as const;
    expect(pgProbeRemedy({ ok: false, code: 'PERMISSION_DENIED', message: '' }, { ...prof })).toContain('"u" cannot read');
  });
});

describe('machine config: engine field and engine selection', () => {
  let xdg: string; let env: NodeJS.ProcessEnv;
  beforeEach(() => { xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgsetup-')); env = { XDG_CONFIG_HOME: xdg, APPDATA: xdg }; });
  afterEach(() => fs.rmSync(xdg, { recursive: true, force: true }));
  const pg = { host: 'db.x', port: 5432, database: 'cg', user: 'alice', sslmode: 'require' as const, registrySchema: 'reg' };

  it('writes 0600, no password, and reads back', () => {
    const file = writePostgresProfile({ ...pg, password: 'nope' } as never, env);
    expect(file).toBe(globalConfigPath(env));
    expect(fs.readFileSync(file, 'utf8')).not.toContain('nope');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readGlobalConfig(env)).toMatchObject({ engine: 'postgres', postgres: pg });
  });

  it('a hand-edited password key is ignored on read', () => {
    fs.mkdirSync(path.dirname(globalConfigPath(env)), { recursive: true });
    fs.writeFileSync(globalConfigPath(env), JSON.stringify({ engine: 'postgres', postgres: { ...pg, password: 'x' } }));
    expect(readGlobalConfig(env).postgres).not.toHaveProperty('password');
  });

  it('malformed postgres block (no host) is dropped', () => {
    fs.mkdirSync(path.dirname(globalConfigPath(env)), { recursive: true });
    fs.writeFileSync(globalConfigPath(env), JSON.stringify({ engine: 'postgres', postgres: { database: 'x' } }));
    expect(readGlobalConfig(env).postgres).toBeUndefined();
  });

  it('switching engines clears the other engine’s keys', () => {
    writeGlobalConfig({ backend: 'omni', endpoint: 'localhost:15432', instance: 'i' }, env);
    writePostgresProfile(pg, env);
    const a = readGlobalConfig(env);
    expect(a.backend).toBeUndefined(); expect(a.instance).toBeUndefined(); expect(a.endpoint).toBeUndefined();
    writeGlobalConfig({ backend: 'omni', endpoint: 'localhost:15432', instance: 'i' }, env);
    const b = readGlobalConfig(env);
    expect(b.engine).toBeUndefined(); expect(b.postgres).toBeUndefined(); expect(b.backend).toBe('omni');
  });

  it('isPgSelected/resolvePgProfile precedence', () => {
    writePostgresProfile(pg, env);
    expect(isPgSelected(env)).toBe(true);                                             // machine config alone
    expect(isPgSelected({ ...env, SPANNERCG_BACKEND: 'omni' })).toBe(false);           // explicit backend wins
    expect(isPgSelected({ ...env, SPANNERCG_SPANNER_INSTANCE: 'i' })).toBe(false);     // Spanner env wins over config
    expect(isPgSelected({ ...env, SPANNERCG_PG_HOST: 'other' })).toBe(true);
    const p = resolvePgProfile({ ...env, SPANNERCG_PG_HOST: 'other' });
    expect(p?.profile.host).toBe('other');                                                      // env overrides config
    expect(resolvePgProfile(env)?.profile.host).toBe('db.x');
    expect(isPgSelected({})).toBe(false);                                              // synthetic env stays hermetic
  });
});
