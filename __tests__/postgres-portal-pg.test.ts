/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * `status` (instance text, `--json`, `--repo`) and `drop-repo` on PostgreSQL through the real built CLI,
 * configured only by the machine config + SPANNERCG_PG_PASSWORD. Also `collectPortalDataPg` directly.
 * Requires `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PgPool } from '../src/db/postgres-client';
import { defaultPgSchemaId, parsePgUrl, quotePgIdent, type PgConnectionProfile } from '../src/db/pg-config';
import { collectPortalDataPg } from '../src/portal/collect';
import { PostgresRegistryStore } from '../src/registry/postgres-registry-store';
import { describePg, requirePg, uniqueSchema } from './helpers/pg-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const URL_ = process.env.SPANNERCG_PG_TEST_DIRECT_URL?.trim() || process.env.SPANNERCG_PG_TEST_URL?.trim() || '';
const ENV_DROP = ['SPANNERCG_PG_URL', 'SPANNERCG_PG_HOST', 'SPANNERCG_PG_DATABASE', 'SPANNERCG_PG_USER', 'SPANNERCG_PG_PORT', 'SPANNERCG_PG_SSLMODE',
  'SPANNERCG_PG_PASSWORD', 'PGPASSWORD', 'SPANNERCG_PG_REGISTRY_SCHEMA', 'SPANNERCG_REGISTRY_REPO_ID', 'SPANNERCG_PG_SCHEMA', 'SPANNERCG_BACKEND',
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_DATABASE', 'XDG_CONFIG_HOME', 'APPDATA'];
const LIB = `export function alpha(x: string): string {\n  return beta(x);\n}\nexport function beta(x: string): string {\n  return x.trim();\n}\n`;

function runCli(cwd: string, args: string[], e: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  try {
    return { ok: true, out: execFileSync(process.execPath, [CLI, ...args], { cwd, env: e, stdio: 'pipe', timeout: 120_000 }).toString() };
  } catch (err) {
    const x = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    return { ok: false, out: `${x.stdout ?? ''}${x.stderr ?? ''}${x.message ?? ''}` };
  }
}

describePg('status and drop-repo on PostgreSQL', () => {
  const tag = randomBytes(4).toString('hex');
  const regSchema = uniqueSchema('cgpo');
  const repoId = `acme/pgportal-${tag}`;
  const graph = defaultPgSchemaId(repoId);
  const dirs: string[] = [];
  let base: PgConnectionProfile; let pw: string | undefined; let admin: PgPool; let xdg: string; let repo: string;
  const mk = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
  const env = (): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ENV_DROP) delete e[k];
    return { ...e, XDG_CONFIG_HOME: xdg, APPDATA: xdg, SPANNERCG_PG_PASSWORD: pw ?? '',
      SPANNERCG_NO_WATCHDOG: '1', SPANNERCG_WASM_RELAUNCHED: '1', SPANNERCG_TELEMETRY: '0' };
  };
  const schemaExists = async (s: string) => (await admin.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [s])).rows.length > 0;

  beforeAll(async () => {
    await requirePg();
    expect(fs.existsSync(CLI), 'dist CLI missing — run `npm run build`').toBe(true);
    const parsed = parsePgUrl(URL_); base = parsed.profile; pw = parsed.password;
    admin = new PgPool({ ...base, registrySchema: regSchema }, { password: pw, max: 1 });
    xdg = mk('cg-po-xdg-');
    const r = runCli(xdg, ['setup', '--backend', 'postgres', '--pg-host', base.host, '--pg-port', String(base.port), '--pg-database', base.database,
      '--pg-user', base.user, '--pg-sslmode', base.sslmode, '--registry-schema', regSchema], env());
    expect(r.ok, r.out).toBe(true);
    repo = mk('cg-po-repo-');
    fs.writeFileSync(path.join(repo, 'lib.ts'), LIB);
    fs.writeFileSync(path.join(repo, 'spannercg.json'), JSON.stringify({ repoId }));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
    git('init', '-q'); git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    const i = runCli(repo, ['index', '--quiet', '--no-local-state'], env());
    expect(i.ok, i.out).toBe(true);
  }, 180_000);

  afterAll(async () => {
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(graph)} CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(regSchema)} CASCADE`);
    } finally { await admin.end().catch(() => undefined); }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }, 60_000);

  it('collectPortalDataPg samples scale, jobs and status from the registry and graph', async () => {
    const data = await collectPortalDataPg({ profile: { ...base, registrySchema: regSchema }, password: pw, nowMs: Date.now() });
    expect(data.instance.backend).toBe('postgres');
    expect(data.instance.repoCount).toBe(1);
    const r = data.repos[0];
    expect(r.identity.repoId).toBe(repoId);
    expect(r.scale.nodes).toBeGreaterThan(0);
    expect(r.scale.files).toBe(1);
    expect(r.jobs[0]?.state).toBe('DONE');
    expect(r.status).toBe('healthy');
  }, 60_000);

  it('status --json from any directory uses the machine config', () => {
    const r = runCli(os.tmpdir(), ['status', '--json'], env());
    expect(r.ok, r.out).toBe(true);
    const j = JSON.parse(r.out);
    expect(j.instance.backend).toBe('postgres');
    expect(j.repos.map((x: { repoId?: string; name?: string }) => x.repoId ?? x.name)).toContain(repoId);
    expect(pw === undefined || !r.out.includes(pw)).toBe(true);
  }, 60_000);

  it('status text and --repo name the PostgreSQL location', () => {
    const t = runCli(os.tmpdir(), ['status'], env());
    expect(t.ok, t.out).toBe(true);
    expect(t.out).toContain(repoId);
    expect(t.out).toContain(regSchema);
    const d = runCli(os.tmpdir(), ['status', '--repo', repoId], env());
    expect(d.ok, d.out).toBe(true);
    expect(d.out).toContain('PostgreSQL:');
    expect(d.out).not.toContain('Spanner instance');
  }, 60_000);

  it('status --repo with an unknown name lists what exists', () => {
    const r = runCli(os.tmpdir(), ['status', '--repo', 'nope/nothing'], env());
    expect(r.ok).toBe(false);
    expect(r.out).toContain(repoId);
  }, 60_000);

  it('drop-repo refuses without --yes in a non-interactive run and drops nothing', async () => {
    const r = runCli(repo, ['drop-repo', repoId], env());
    expect(r.ok).toBe(false);
    expect(await schemaExists(graph)).toBe(true);
  }, 60_000);

  it('drop-repo --yes removes the graph schema and the registry rows', async () => {
    const r = runCli(repo, ['drop-repo', repoId, '--yes'], env());
    expect(r.ok, r.out).toBe(true);
    expect(await schemaExists(graph)).toBe(false);
    const reg = PostgresRegistryStore.open({ ...base, registrySchema: regSchema }, { password: pw, max: 1 });
    try { expect((await reg.listRepos()).find((x) => x.repo_id === repoId)).toBeUndefined(); } finally { await reg.close(); }
    const again = runCli(repo, ['drop-repo', repoId, '--yes'], env());
    expect(again.ok, again.out).toBe(true); // idempotent: the derived graph name is dropped if it exists, nothing fails
    expect(await schemaExists(graph)).toBe(false);
  }, 120_000);
});
