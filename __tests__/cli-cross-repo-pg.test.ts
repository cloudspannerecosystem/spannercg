/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Cross-repo `--repo` over a REAL PostgreSQL server, driven through the built CLI (port of
 * cli-cross-repo-omni): two repos in one registry. From service-a's checkout, and from a bare directory
 * with no checkout, every read command run with `--repo library-b` answers from library-b's graph
 * including its STORED source bodies. The local (no `--repo`) path keeps answering about service-a.
 * Requires `npm run build`.
 */

import { it, expect, beforeAll, afterAll, describe } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PgPool } from '../src/db/postgres-client';
import { defaultPgSchemaId, quotePgIdent } from '../src/db/pg-config';
import { describePg, pgTestTarget, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const RUN = Date.now().toString(36);
const REG_SCHEMA = uniqueSchema('cgxrcli');
const A = { repoId: `acme/service-a-${RUN}` };
const B = { repoId: `acme/library-b-${RUN}` };
const B_BODY = "  return u + '?retry=1';";
const t = pgTestTarget(REG_SCHEMA);

let dirA = '';
let bareDir = '';
const dirs: string[] = [];
let scratchHome = '';

const PG_KEYS = ['SPANNERCG_PG_URL', 'SPANNERCG_PG_HOST', 'SPANNERCG_PG_DATABASE', 'SPANNERCG_PG_USER', 'SPANNERCG_PG_PORT', 'SPANNERCG_PG_SSLMODE',
  'SPANNERCG_PG_PASSWORD', 'PGPASSWORD', 'SPANNERCG_PG_REGISTRY_SCHEMA', 'SPANNERCG_REGISTRY_REPO_ID', 'SPANNERCG_PG_SCHEMA', 'SPANNERCG_BACKEND',
  'XDG_CONFIG_HOME', 'APPDATA'];

/** Hermetic base: no PostgreSQL or Spanner settings from the developer's machine. */
function baseEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, SPANNERCG_NO_DAEMON: '1', SPANNERCG_NO_WATCHDOG: '1', SPANNERCG_WASM_RELAUNCHED: '1', SPANNERCG_TELEMETRY: '0' };
  for (const k of PG_KEYS) delete e[k];
  for (const k of Object.keys(e)) if (k.startsWith('SPANNERCG_REGISTRY_') || k.startsWith('SPANNERCG_SPANNER_')) delete e[k];
  return e;
}
/** READ-phase env: registry coordinates only (no graph pin, so each repo's schema resolves through the registry). */
const readEnv = (): NodeJS.ProcessEnv => ({ ...baseEnv(), XDG_CONFIG_HOME: scratchHome, APPDATA: scratchHome, SPANNERCG_PG_URL: PG_TEST_URL!, SPANNERCG_PG_REGISTRY_SCHEMA: REG_SCHEMA });

function makeRepo(repoId: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrclipg-'));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId }));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  execFileSync(process.execPath, [CLI, 'index', '--store-source'], {
    cwd: dir, stdio: 'pipe',
    env: { ...readEnv(), SPANNERCG_REGISTRY_REPO_ID: repoId, SPANNERCG_PG_SCHEMA: defaultPgSchemaId(repoId) },
  });
  return dir;
}

/** Run the CLI and return stdout; on non-zero exit throw with stderr attached so a routing failure is legible. */
function cli(cwd: string, args: string[], env: NodeJS.ProcessEnv = readEnv()): string {
  try {
    return execFileSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf-8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; status?: number };
    throw new Error(`spannercg ${args.join(' ')} exited ${e.status}\nstdout:\n${e.stdout}\nstderr:\n${e.stderr}`);
  }
}

describePg('cross-repo --repo over PostgreSQL (CLI)', () => {
  beforeAll(async () => {
    await requirePg();
    expect(fs.existsSync(CLI), 'dist CLI missing — run `npm run build`').toBe(true);
    scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrclipg-home-'));
    dirs.push(scratchHome);
    const dirB = makeRepo(B.repoId, {
      'builder.ts':
        `export function buildRequest(url: string): string {\n  return retryHook(url);\n}\n` +
        `export function retryHook(u: string): string {\n${B_BODY}\n}\n`,
      'builder.test.ts':
        `import { buildRequest } from './builder';\n` +
        `export function checks() { return buildRequest('u'); }\n`,
    });
    dirA = makeRepo(A.repoId, {
      'main.ts': `export function handleOrder(id: string): string {\n  return id.toUpperCase();\n}\n`,
    });
    // service-a also needs a LOCAL index for the no---repo test: a coordinate-free run builds .spannercg/ only.
    execFileSync(process.execPath, [CLI, 'index'], { cwd: dirA, env: { ...baseEnv(), XDG_CONFIG_HOME: scratchHome, APPDATA: scratchHome }, stdio: 'pipe' });
    bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrclipg-bare-')); // no checkout, no spannercg.json
    dirs.push(dirA, dirB, bareDir);
  }, 240_000);

  afterAll(async () => {
    const pool = new PgPool(t.profile, { password: t.password, max: 1 });
    try {
      for (const id of [A.repoId, B.repoId]) await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(defaultPgSchemaId(id))} CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(REG_SCHEMA)} CASCADE`);
    } finally { await pool.end().catch(() => undefined); }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }, 60_000);

  it('query --repo library-b finds library-b symbols (from service-a checkout)', () => {
    expect(cli(dirA, ['query', 'buildRequest', '--repo', `library-b-${RUN}`])).toContain('buildRequest');
  }, 60_000);

  it('node --repo library-b returns the STORED body (library-b never checked out)', () => {
    const t0 = Date.now();
    const out = cli(dirA, ['node', 'retryHook', '--repo', `library-b-${RUN}`]);
    // Regression: idle pooled connections once kept the CLI alive for the 30 s pool idle timeout after printing.
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(out).toContain('retryHook');
    expect(out).toContain("u + '?retry=1'");
  }, 60_000);

  it('callers --repo library-b finds the caller of retryHook', () => {
    expect(cli(dirA, ['callers', 'retryHook', '--repo', `library-b-${RUN}`])).toContain('buildRequest');
  }, 60_000);

  it('callees --repo library-b finds what buildRequest calls', () => {
    expect(cli(dirA, ['callees', 'buildRequest', '--repo', `library-b-${RUN}`])).toContain('retryHook');
  }, 60_000);

  it('impact --repo library-b reports buildRequest as a dependent of retryHook', () => {
    expect(cli(dirA, ['impact', 'retryHook', '--repo', `library-b-${RUN}`])).toContain('buildRequest');
  }, 60_000);

  it('files --repo library-b lists library-b files', () => {
    expect(cli(dirA, ['files', '--repo', `library-b-${RUN}`])).toContain('builder.ts');
  }, 60_000);

  it('affected --repo library-b traces the test that depends on builder.ts', () => {
    expect(cli(dirA, ['affected', 'builder.ts', '--repo', `library-b-${RUN}`])).toContain('builder.test.ts');
  }, 60_000);

  it('the local path (no --repo) still answers about service-a', () => {
    expect(cli(dirA, ['node', 'handleOrder'])).toContain('handleOrder');
  }, 60_000);

  it('an unknown --repo name lists the servable repos and exits non-zero', () => {
    let msg = '';
    try { cli(dirA, ['query', 'x', '--repo', 'nonesuch']); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain(B.repoId);
  }, 60_000);

  it('--repo works with NO local checkout: the machine config + SPANNERCG_PG_PASSWORD alone (no PG env pins)', () => {
    // `connect` writes coordinates only; the bare directory then resolves the registry from the config.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrclipg-bare-home-'));
    dirs.push(home);
    const env = { ...baseEnv(), XDG_CONFIG_HOME: home, APPDATA: home, SPANNERCG_PG_PASSWORD: t.password ?? '' };
    cli(bareDir, ['connect', '--backend', 'postgres', '--pg-host', t.profile.host, '--pg-port', String(t.profile.port), '--pg-database', t.profile.database,
      '--pg-user', t.profile.user, '--pg-sslmode', t.profile.sslmode, '--registry-schema', REG_SCHEMA], env);
    expect(cli(bareDir, ['query', 'buildRequest', '--repo', `library-b-${RUN}`], env)).toContain('buildRequest');
  }, 90_000);
});
