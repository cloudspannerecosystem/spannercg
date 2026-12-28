/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Real-CLI journey on PostgreSQL (the built `dist/bin/codegraph.js`):
 * `index --store-source` publishes a repo; a reader with NO checkout attaches
 * through the registry and reads byte-identical bodies; default `index` stores
 * symbols only; `sync` after an edit updates the remote; a second `index` is
 * refused by the registry gate. Port of stored-source-omni plus the CLI path.
 * Requires `npm run build`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PostgresStore } from '../src/db/postgres-store';
import { PostgresRegistryStore } from '../src/registry/postgres-registry-store';
import { clearAttachCaches } from '../src/db/attach-resolver';
import { defaultPgSchemaId, quotePgIdent } from '../src/db/pg-config';
import { PgPool } from '../src/db/postgres-client';
import { describePg, pgTestTarget, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const RUN = Date.now().toString(36);
const REPO = `acme/pgcli-${RUN}`;
const REPO_DEF = `acme/pgcli-def-${RUN}`;
const REG_SCHEMA = uniqueSchema('cgcli');
const LIB = `export function fetchUser(id: string): string {\n  return decorate(id);\n}\nexport function decorate(s: string): string {\n  return validate(s) + '!';\n}\nexport function validate(s: string): string {\n  return s.trim();\n}\n`;

const ENV_KEYS = ['SPANNERCG_PG_URL', 'SPANNERCG_PG_REGISTRY_SCHEMA', 'SPANNERCG_REGISTRY_REPO_ID', 'SPANNERCG_PG_SCHEMA', 'SPANNERCG_BACKEND',
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_DATABASE', 'XDG_CONFIG_HOME', 'APPDATA'] as const;

function cliEnv(xdg: string, repoId: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ENV_KEYS) delete env[k];
  return {
    ...env, XDG_CONFIG_HOME: xdg, APPDATA: xdg,
    SPANNERCG_NO_WATCHDOG: '1', SPANNERCG_WASM_RELAUNCHED: '1', SPANNERCG_TELEMETRY: '0',
    // the writer is pinned like the Omni suite's (graph name + registry + repo id): that selects the stateless CI-writer default
    SPANNERCG_PG_URL: PG_TEST_URL!, SPANNERCG_PG_REGISTRY_SCHEMA: REG_SCHEMA, SPANNERCG_REGISTRY_REPO_ID: repoId,
    SPANNERCG_PG_SCHEMA: defaultPgSchemaId(repoId),
  };
}

function gitInit(dir: string): void {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
}

function runCli(cwd: string, args: string[], env: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], { cwd, env, stdio: 'pipe', timeout: 120_000 }).toString();
    return { ok: true, out };
  } catch (err) {
    const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}` };
  }
}

describePg('real CLI journey on PostgreSQL', () => {
  const saved: Record<string, string | undefined> = {};
  const t = pgTestTarget(REG_SCHEMA);
  let dir: string; let xdg: string;

  beforeAll(async () => {
    await requirePg();
    expect(fs.existsSync(CLI), 'dist CLI missing — run `npm run build`').toBe(true);
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgcli-xdg-'));
    process.env.XDG_CONFIG_HOME = xdg; process.env.APPDATA = xdg;
    process.env.SPANNERCG_PG_URL = PG_TEST_URL!; process.env.SPANNERCG_PG_REGISTRY_SCHEMA = REG_SCHEMA;
    clearAttachCaches();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgcli-'));
    fs.writeFileSync(path.join(dir, 'lib.ts'), LIB);
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
    gitInit(dir);
  }, 60_000);

  afterAll(async () => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    clearAttachCaches();
    const pool = new PgPool(t.profile, { password: t.password, max: 1 });
    try {
      for (const id of [REPO, REPO_DEF]) await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(defaultPgSchemaId(id))} CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(REG_SCHEMA)} CASCADE`);
    } finally { await pool.end().catch(() => undefined); }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (xdg) fs.rmSync(xdg, { recursive: true, force: true });
  }, 60_000);

  const graph = () => PostgresStore.open({ engine: 'postgres', conn: t.profile, schema: defaultPgSchemaId(REPO) }, { password: t.password });

  it('index --store-source publishes through the registry; the committed spannercg.json keeps only identity', () => {
    const r = runCli(dir, ['index', '--quiet', '--store-source'], cliEnv(xdg, REPO));
    expect(r.ok, r.out).toBe(true);
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'spannercg.json'), 'utf8'))).sort()).toEqual(['repoId']);
  }, 150_000);

  it('the registry records the repo and a DONE job; the graph holds the stored body byte-for-byte', async () => {
    const reg = PostgresRegistryStore.open(t.profile, { password: t.password });
    try {
      expect((await reg.listRepos()).find((x) => x.repo_id === REPO)?.graph_database).toBe(defaultPgSchemaId(REPO));
      expect((await reg.listRecentJobs(REPO, 1))[0]?.state).toBe('DONE');
    } finally { await reg.close(); }
    const g = graph();
    try {
      const got = await g.getFileContents(['lib.ts', 'does-not-exist.ts']);
      expect([...got.keys()]).toEqual(['lib.ts']);
      expect(got.get('lib.ts')).toBe(LIB);
    } finally { await g.close(); }
  });

  it('a consumer with NO checkout attaches through the registry and reads the full body', async () => {
    const reader = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgcli-reader-'));
    fs.writeFileSync(path.join(reader, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
    clearAttachCaches();
    try {
      const { default: CodeGraph } = await import('../src/index');
      const cg = await CodeGraph.openForQueries(reader);
      try {
        expect(cg.isAttached()).toBe(true);
        const { createSourceProvider } = await import('../src/mcp/source-provider');
        const src = createSourceProvider(cg);
        expect(await src.text('lib.ts')).toBe(LIB);
        expect(await src.freshness('lib.ts')).toBe('as-built');
      } finally { cg.destroy(); }
    } finally { fs.rmSync(reader, { recursive: true, force: true }); }
  }, 60_000);

  it('a second `index` is refused by the registry gate (use sync to update)', () => {
    const r = runCli(dir, ['index', '--quiet'], cliEnv(xdg, REPO));
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/already has remote codebase knowledge|spannercg sync/);
  }, 150_000);

  it('sync after an edit pushes the change to PostgreSQL', async () => {
    fs.writeFileSync(path.join(dir, 'lib.ts'), LIB + `export function extra(): number {\n  return 1;\n}\n`);
    const r = runCli(dir, ['sync', '--quiet', '--store-source'], cliEnv(xdg, REPO)) // storing bodies is opt-in on every run;
    expect(r.ok, r.out).toBe(true);
    const g = graph();
    try {
      expect((await g.getNodesByName('extra')).length).toBe(1);
      expect((await g.getFileContents(['lib.ts'])).get('lib.ts')).toContain('function extra');
      expect((await g.getNodesByName('fetchUser')).length).toBe(1); // untouched symbols survive the stateless sync
    } finally { await g.close(); }
  }, 150_000);

  it('default index (no opt-in) stores symbols only', async () => {
    const defDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgcli-def-'));
    try {
      fs.writeFileSync(path.join(defDir, 'lib.ts'), LIB);
      fs.writeFileSync(path.join(defDir, 'spannercg.json'), JSON.stringify({ repoId: REPO_DEF }));
      gitInit(defDir);
      const r = runCli(defDir, ['index', '--quiet'], cliEnv(xdg, REPO_DEF));
      expect(r.ok, r.out).toBe(true);
      const s = PostgresStore.open({ engine: 'postgres', conn: t.profile, schema: defaultPgSchemaId(REPO_DEF) }, { password: t.password });
      try {
        expect((await s.getFileContents(['lib.ts'])).size).toBe(0);
        expect(await s.getMetadata('store_source')).toBe('0');
        expect((await s.getNodesByName('fetchUser')).length).toBe(1);
      } finally { await s.close(); }
    } finally { fs.rmSync(defDir, { recursive: true, force: true }); }
  }, 150_000);
});
