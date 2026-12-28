/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Real-CLI setup/connect journey on PostgreSQL (built `dist/bin/codegraph.js`):
 *  - an admin runs `setup --backend postgres --create-roles` (password from the environment only);
 *  - the machine config holds coordinates, mode 0600, never a password;
 *  - `connect` as a login with no role is refused with the GRANT remedy and writes nothing;
 *  - after the membership grant `connect` succeeds;
 *  - a writer indexes using ONLY the machine config + SPANNERCG_PG_PASSWORD (no SPANNERCG_PG_URL, no pins);
 *  - the password never appears in any CLI output.
 * Logins other than the admin cannot authenticate through the test PgBouncer, so this uses
 * SPANNERCG_PG_TEST_DIRECT_URL (fallback SPANNERCG_PG_TEST_URL). Requires `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PgPool } from '../src/db/postgres-client';
import { defaultPgSchemaId, parsePgUrl, quotePgIdent, type PgConnectionProfile } from '../src/db/pg-config';
import { PostgresRegistryStore } from '../src/registry/postgres-registry-store';
import { describePg, requirePg, uniqueSchema } from './helpers/pg-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const URL_ = process.env.SPANNERCG_PG_TEST_DIRECT_URL?.trim() || process.env.SPANNERCG_PG_TEST_URL?.trim() || '';
const ENV_DROP = ['SPANNERCG_PG_URL', 'SPANNERCG_PG_HOST', 'SPANNERCG_PG_DATABASE', 'SPANNERCG_PG_USER', 'SPANNERCG_PG_PORT', 'SPANNERCG_PG_SSLMODE',
  'SPANNERCG_PG_PASSWORD', 'PGPASSWORD', 'SPANNERCG_PG_REGISTRY_SCHEMA', 'SPANNERCG_REGISTRY_REPO_ID', 'SPANNERCG_PG_SCHEMA', 'SPANNERCG_BACKEND',
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_DATABASE', 'XDG_CONFIG_HOME', 'APPDATA'];
const LIB = `export function alpha(x: string): string {\n  return beta(x);\n}\nexport function beta(x: string): string {\n  return x.trim();\n}\n`;

function env(xdg: string, password: string): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ENV_DROP) delete e[k];
  return { ...e, XDG_CONFIG_HOME: xdg, APPDATA: xdg, SPANNERCG_PG_PASSWORD: password,
    SPANNERCG_NO_WATCHDOG: '1', SPANNERCG_WASM_RELAUNCHED: '1', SPANNERCG_TELEMETRY: '0' };
}
function runCli(cwd: string, args: string[], e: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  try {
    return { ok: true, out: execFileSync(process.execPath, [CLI, ...args], { cwd, env: e, stdio: 'pipe', timeout: 120_000 }).toString() };
  } catch (err) {
    const x = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    return { ok: false, out: `${x.stdout ?? ''}${x.stderr ?? ''}${x.message ?? ''}` };
  }
}

describePg('real CLI setup/connect on PostgreSQL', () => {
  const tag = randomBytes(4).toString('hex');
  const regSchema = uniqueSchema('cgsu');
  const repoId = `acme/pgsetup-${tag}`;
  const logins = { writer: `cgt_sw_${tag}`, reader: `cgt_sr_${tag}`, nobody: `cgt_sn_${tag}` };
  const loginPw = `Pw-${tag}-secret`;
  const dirs: string[] = [];
  let base: PgConnectionProfile; let adminPw: string | undefined; let admin: PgPool;
  const mk = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
  const flags = (user: string) => ['--backend', 'postgres', '--pg-host', base.host, '--pg-port', String(base.port), '--pg-database', base.database,
    '--pg-user', user, '--pg-sslmode', base.sslmode, '--registry-schema', regSchema];
  const configOf = (xdg: string) => path.join(xdg, 'spannercg', 'config.json');

  beforeAll(async () => {
    await requirePg();
    expect(fs.existsSync(CLI), 'dist CLI missing — run `npm run build`').toBe(true);
    const parsed = parsePgUrl(URL_); base = parsed.profile; adminPw = parsed.password;
    admin = new PgPool({ ...base, registrySchema: regSchema }, { password: adminPw, max: 1 });
    for (const l of Object.values(logins)) await admin.query(`CREATE ROLE ${quotePgIdent(l)} LOGIN PASSWORD '${loginPw}'`);
  }, 60_000);

  afterAll(async () => {
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(defaultPgSchemaId(repoId))} CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(regSchema)} CASCADE`);
      for (const l of Object.values(logins)) {
        await admin.query(`DROP OWNED BY ${quotePgIdent(l)}`).catch(() => undefined);
        await admin.query(`DROP ROLE IF EXISTS ${quotePgIdent(l)}`).catch(() => undefined);
      }
    } finally { await admin.end().catch(() => undefined); }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }, 60_000);

  it('admin setup creates the registry and roles; config has coordinates, mode 0600, no password', () => {
    const xdg = mk('cg-su-admin-');
    const r = runCli(xdg, ['setup', ...flags(base.user), '--create-roles'], env(xdg, adminPw ?? ''));
    expect(r.ok, r.out).toBe(true);
    expect(r.out).toContain('cg_reader');
    expect(adminPw === undefined || !r.out.includes(adminPw)).toBe(true);
    const raw = fs.readFileSync(configOf(xdg), 'utf8');
    expect(JSON.parse(raw)).toMatchObject({ engine: 'postgres', postgres: { host: base.host, database: base.database, user: base.user, registrySchema: regSchema } });
    expect(raw).not.toMatch(/password/i);
    if (process.platform !== 'win32') expect(fs.statSync(configOf(xdg)).mode & 0o777).toBe(0o600);
  }, 120_000);

  it('connect as a login with no role is refused with the GRANT remedy and saves nothing', () => {
    const xdg = mk('cg-su-nobody-');
    const r = runCli(xdg, ['connect', ...flags(logins.nobody)], env(xdg, loginPw));
    expect(r.ok).toBe(false);
    expect(r.out).toContain(`GRANT "cg_reader" TO "${logins.nobody}"`);
    expect(fs.existsSync(configOf(xdg))).toBe(false);
    expect(r.out).not.toContain(loginPw);
  }, 120_000);

  it('after the membership grant, connect succeeds as a reader', async () => {
    await admin.query(`GRANT cg_reader TO ${quotePgIdent(logins.reader)}`);
    const xdg = mk('cg-su-reader-');
    const r = runCli(xdg, ['connect', ...flags(logins.reader)], env(xdg, loginPw));
    expect(r.ok, r.out).toBe(true);
    expect(JSON.parse(fs.readFileSync(configOf(xdg), 'utf8')).engine).toBe('postgres');
    expect(fs.readFileSync(configOf(xdg), 'utf8')).not.toContain(loginPw);
    expect(r.out).not.toContain(loginPw);
  }, 120_000);

  it('a wrong password on connect points at SPANNERCG_PG_PASSWORD and leaks nothing', () => {
    const xdg = mk('cg-su-badpw-');
    const r = runCli(xdg, ['connect', ...flags(logins.reader)], env(xdg, 'definitely-wrong-pw'));
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/SPANNERCG_PG_PASSWORD|password/i);
    expect(r.out).not.toContain('definitely-wrong-pw');
    expect(fs.existsSync(configOf(xdg))).toBe(false);
  }, 120_000);

  it('a writer indexes with ONLY machine config + SPANNERCG_PG_PASSWORD; a reader then sees the repo', async () => {
    await admin.query(`GRANT cg_writer TO ${quotePgIdent(logins.writer)}`);
    const xdg = mk('cg-su-writer-');
    expect(runCli(xdg, ['connect', ...flags(logins.writer)], env(xdg, loginPw)).ok).toBe(true);
    const repo = mk('cg-su-repo-');
    fs.writeFileSync(path.join(repo, 'lib.ts'), LIB);
    fs.writeFileSync(path.join(repo, 'spannercg.json'), JSON.stringify({ repoId }));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
    git('init', '-q'); git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    const r = runCli(repo, ['index', '--quiet', '--no-local-state'], env(xdg, loginPw));
    expect(r.ok, r.out).toBe(true);
    expect(r.out).not.toContain(loginPw);

    const reader = PostgresRegistryStore.open({ ...base, user: logins.reader, registrySchema: regSchema }, { password: loginPw, max: 1 });
    try {
      const row = (await reader.listRepos()).find((x) => x.repo_id === repoId);
      expect(row?.graph_database).toBe(defaultPgSchemaId(repoId));
    } finally { await reader.close(); }
  }, 180_000);
});
