/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Cross-repo serving FAILURE MATRIX over a real PostgreSQL server (port of cross-repo-failures-omni).
 * Every fixture repo commits ONLY `{ repoId }`; the writer phase pins the graph schema and the shared
 * registry per push via env; readers get coordinates off-repo (an explicit RepoRouter).
 *
 * Adversarial: every degenerate repo state and lifecycle race a cross-repo session can hit. Contract:
 * expected conditions are SUCCESS-shaped (never isError), the local path is never disturbed, secrets
 * never leak, nothing crashes the handler. PostgreSQL-specific mapping: a "graph DB" is a schema; the
 * missing-graph case is a registry row whose schema does not exist; the pre-`file_contents` case drops
 * that table; "unreachable registry" is a closed port. Requires `npm run build`.
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PostgresStore } from '../src/db/postgres-store';
import { PostgresRegistryStore } from '../src/registry/postgres-registry-store';
import { PgPool } from '../src/db/postgres-client';
import { quotePgIdent } from '../src/db/pg-config';
import { RepoRouter } from '../src/mcp/repo-router';
import { ToolHandler } from '../src/mcp/tools';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import CodeGraph from '../src/index';
import { describePg, pgTestTarget, requirePg, PG_TEST_URL } from './helpers/pg-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const SECRET = 'sk-live-XREPO-NOLEAK-9f2c';
const RUN = Date.now().toString(36);
const REG = `cgxrf_reg_${RUN}`;
const t = pgTestTarget(REG);
const regProfile = () => t.profile;

const ENV_KEYS = ['SPANNERCG_PG_URL', 'SPANNERCG_PG_PASSWORD', 'PGPASSWORD', 'SPANNERCG_PG_REGISTRY_SCHEMA', 'SPANNERCG_REGISTRY_REPO_ID',
  'SPANNERCG_PG_SCHEMA', 'SPANNERCG_BACKEND', 'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_DATABASE',
  'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_DATABASE', 'XDG_CONFIG_HOME', 'APPDATA'];

let configHome = '';
function baseEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ENV_KEYS) delete e[k];
  return { ...e, XDG_CONFIG_HOME: configHome, APPDATA: configHome, SPANNERCG_NO_WATCHDOG: '1', SPANNERCG_WASM_RELAUNCHED: '1', SPANNERCG_TELEMETRY: '0' };
}

/** Writer env: graph schema pinned to this repo, registry stage pointed at the shared schema. */
function writerEnv(gdb: string, repoId: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...baseEnv(), SPANNERCG_STORE_SOURCE: '1', SPANNERCG_PG_URL: PG_TEST_URL!, SPANNERCG_PG_REGISTRY_SCHEMA: REG,
    SPANNERCG_REGISTRY_REPO_ID: repoId, SPANNERCG_PG_SCHEMA: gdb, ...extra,
  } as NodeJS.ProcessEnv;
}

/** Local env: no PostgreSQL coordinates anywhere, so `index` builds the local .spannercg/ only. */
const localEnv = (): NodeJS.ProcessEnv => baseEnv();

const dirs: string[] = [];
function makeRepo(gdb: string, repoId: string, files: Record<string, string>, extraEnv: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrfpg-'));
  dirs.push(dir);
  for (const [f, c] of Object.entries(files)) {
    const abs = path.join(dir, f);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, c);
  }
  fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId }));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  try {
    execFileSync(process.execPath, [CLI, 'index'], { cwd: dir, env: writerEnv(gdb, repoId, extraEnv), stdio: 'pipe' });
  } catch (err) {
    const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    throw new Error(`writer index failed for ${repoId}:\n${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`);
  }
  return dir;
}

const graphDbs: string[] = [];

describePg('cross-repo serving failure matrix (PostgreSQL)', () => {
  let handler: ToolHandler;
  let localCg: CodeGraph;
  let router: RepoRouter;
  let admin: PgPool;
  const saved: Record<string, string | undefined> = {};

  const GOOD = { gdb: `cgxrf_good_${RUN}`, repoId: 'acme/good-lib' };
  const LOCAL = { gdb: `cgxrf_local_${RUN}`, repoId: 'acme/local-svc' };
  const SECRETREPO = { gdb: `cgxrf_secret_${RUN}`, repoId: 'acme/secret-cfg' };
  const GHOST = { gdb: `cgxrf_ghost_${RUN}`, repoId: 'acme/ghost' }; // registry row, NO graph schema
  const DUPE1 = 'acme/team-a/payments';
  const DUPE2 = 'acme/team-b/payments';

  beforeAll(async () => {
    await requirePg();
    expect(fs.existsSync(CLI), 'dist CLI missing — run `npm run build`').toBe(true);
    admin = new PgPool(regProfile(), { password: t.password, max: 2 });
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-xrfpg-xdg-'));
    process.env.XDG_CONFIG_HOME = configHome;
    process.env.APPDATA = configHome;
    if (t.password !== undefined) process.env.SPANNERCG_PG_PASSWORD = t.password; // in-process graph opens read it, as production does
    __clearAttachCachesForTests();

    makeRepo(GOOD.gdb, GOOD.repoId, {
      'lib.ts': `export function goodFn(x: string): string {\n  return helperFn(x);\n}\nexport function helperFn(s: string): string {\n  return s.trim() + '!';\n}\n`,
    });
    makeRepo(LOCAL.gdb, LOCAL.repoId, {
      'main.ts': `export function localFn(id: string): string {\n  return id.toUpperCase();\n}\n`,
    });
    makeRepo(SECRETREPO.gdb, SECRETREPO.repoId, {
      'pom.xml': '<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId></dependency></dependencies></project>\n',
      'src/main/resources/application.properties': `server.port=8080\nspring.datasource.password=${SECRET}\n`,
      'src/main/java/com/example/DataConfig.java': 'package com.example;\nimport org.springframework.beans.factory.annotation.Value;\npublic class DataConfig {\n  @Value("${spring.datasource.password}") private String dbPass;\n}\n',
    });
    makeRepo(`cgxrf_d1_${RUN}`, DUPE1, { 'a.ts': 'export function payFn(): number { return 1; }\n' });
    makeRepo(`cgxrf_d2_${RUN}`, DUPE2, { 'b.ts': 'export function payFn(): number { return 2; }\n' });
    graphDbs.push(GOOD.gdb, LOCAL.gdb, SECRETREPO.gdb, `cgxrf_d1_${RUN}`, `cgxrf_d2_${RUN}`);

    // local-svc doubles as the LOCAL project: a purely local workbench (no coordinates in the env).
    execFileSync(process.execPath, [CLI, 'index'], { cwd: dirs[1]!, env: localEnv(), stdio: 'pipe' });

    // GHOST: a registry row pointing at a graph schema that was NEVER created.
    const reg = await PostgresRegistryStore.openOrCreate(regProfile(), { password: t.password });
    try { await reg.ensureRepo(GHOST.repoId, { graphDatabase: GHOST.gdb }); }
    finally { await reg.close().catch(() => undefined); }

    localCg = await CodeGraph.open(dirs[1]!); // local-svc
    handler = new ToolHandler(localCg);
    router = new RepoRouter({ engine: 'postgres', conn: regProfile(), ...(t.password !== undefined ? { password: t.password } : {}), repoId: '' });
    handler.setRepoRouter(router);
  }, 300_000);

  afterAll(async () => {
    try { router?.closeAll(); } catch { /* ignore */ }
    try { localCg?.destroy(); } catch { /* ignore */ }
    try {
      for (const db of [...graphDbs, REG]) await admin?.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(db)} CASCADE`).catch(() => undefined);
    } finally { await admin?.end().catch(() => undefined); }
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __clearAttachCachesForTests();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    if (configHome) fs.rmSync(configHome, { recursive: true, force: true });
  }, 120_000);

  const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n');
  const call = (name: string, args: Record<string, unknown>) => handler.execute(name, args);

  // ── F1: unknown repo → success-shaped list ──
  it('F1: unknown repo name → success-shaped served list, never isError', async () => {
    const r = await call('spannercg_explore', { query: 'x', repo: 'does-not-exist' });
    expect(r.isError).not.toBe(true);
    expect(text(r)).toContain('acme/good-lib');
  });

  // ── F2: ambiguous short name → candidates ──
  it('F2: ambiguous short name → candidates listed, never guesses', async () => {
    const r = await call('spannercg_explore', { query: 'payFn', repo: 'payments' });
    expect(r.isError).not.toBe(true);
    const out = text(r);
    expect(out).toContain(DUPE1);
    expect(out).toContain(DUPE2);
  });

  // ── F3: whitespace repo → treated as local ──
  it('F3: whitespace `repo` falls back to the local project', async () => {
    const r = await call('spannercg_node', { symbol: 'localFn', includeCode: true, repo: '   ' });
    expect(text(r)).toContain('localFn');
    expect(text(r)).toContain('toUpperCase');
  });

  // ── F4: repo naming another repo resolves; local still separate ──
  it('F4: exact repo id resolves and serves that repo', async () => {
    const r = await call('spannercg_node', { symbol: 'goodFn', includeCode: true, repo: 'acme/good-lib' });
    expect(text(r)).toContain('goodFn');
    expect(text(r)).toContain('helperFn');
  });

  // ── F5: registry row but graph DB never created → success-shaped, no crash ──
  it('F5: repo whose graph database does not exist → success-shaped guidance, never isError/crash', async () => {
    const r = await call('spannercg_explore', { query: 'anything', repo: 'ghost' });
    expect(r.isError).not.toBe(true);
    // Should steer, not dump a raw gRPC/stack error.
    expect(text(r).toLowerCase()).not.toContain('schema_version');
    expect(text(r)).not.toMatch(/at .*\(.*:\d+:\d+\)/); // no stack frame
  });

  // ── F6: config-leaf secret via CROSS-REPO node → redacted ──
  it('F6: cross-repo spannercg_node on a config-leaf never leaks the secret value', async () => {
    for (const args of [
      { symbol: 'password', includeCode: true, repo: 'secret-cfg' },
      { symbol: 'password', file: 'application.properties', includeCode: true, repo: 'secret-cfg' },
      { file: 'application.properties', repo: 'secret-cfg' },
    ]) {
      const r = await call('spannercg_node', args);
      expect(text(r), JSON.stringify(args)).not.toContain(SECRET);
    }
  });

  // ── F7: repo dropped mid-session (warm handle) → self-heals, no raw crash ──
  it('F7: a repo dropped mid-session self-heals on the next call (no cached-handle crash)', async () => {
    const gdb = `cgxrf_ephemeral_${RUN}`;
    makeRepo(gdb, 'acme/ephemeral', { 'e.ts': 'export function ephFn(): number { return 7; }\n' });
    graphDbs.push(gdb);
    // Warm the handle.
    const warm = await call('spannercg_search', { query: 'ephFn', repo: 'ephemeral' });
    expect(text(warm)).toContain('ephFn');
    // Drop the graph DB out from under the cached handle + purge the registry row.
    await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(gdb)} CASCADE`);
    const reg = PostgresRegistryStore.open(regProfile(), { password: t.password, max: 1 });
    await reg.purgeRepo('acme/ephemeral').catch(() => undefined);
    await reg.close().catch(() => undefined);
    // Next call must NOT throw a raw SpannerBackendError; it self-heals to a
    // success-shaped response (the repo is gone → unknown-repo list, or an
    // outage-style guidance) and NEVER crashes the handler.
    const after = await call('spannercg_explore', { query: 'ephFn', repo: 'ephemeral' });
    expect(after.isError, text(after)).not.toBe(true);
  }, 120_000);

  // ── F8: local path unaffected by cross-repo failures in the same session ──
  it('F8: the local (no-repo) path keeps working after cross-repo failures', async () => {
    const r = await call('spannercg_node', { symbol: 'localFn', includeCode: true });
    expect(text(r)).toContain('localFn');
    expect(text(r)).toContain('toUpperCase');
  });

  // ── F9: registry unreachable → cross-repo degrades, local intact ──
  it('F9: a router pointed at an unreachable registry fails cross-repo gracefully, never isError', async () => {
    const badHandler = new ToolHandler(localCg);
    badHandler.setRepoRouter(new RepoRouter({ engine: 'postgres', conn: { ...regProfile(), host: '127.0.0.1', port: 1 }, ...(t.password !== undefined ? { password: t.password } : {}), repoId: '' }));
    const t0 = Date.now();
    const r = await badHandler.execute('spannercg_explore', { query: 'x', repo: 'good-lib' });
    expect(r.isError).not.toBe(true); // outage is environmental, success-shaped
    // Fails FAST (bounded registry read), not after the 120s RPC deadline.
    expect(Date.now() - t0).toBeLessThan(30_000);
    // and the local path on the same handler still answers
    const local = await badHandler.execute('spannercg_node', { symbol: 'localFn', includeCode: true });
    expect(text(local)).toContain('localFn');
  }, 45_000);

  // ── F10: read-only — a cross-repo attached graph exposes no writes ──
  it('F10: a cross-repo target is attach mode (read-only); indexing is refused', async () => {
    const res = await router.resolve('good-lib');
    expect(res.ok).toBe(true);
    if (res.ok) {
      const cg = await router.open(res.repo);
      expect(cg.isAttached()).toBe(true);
      // The write path is stubbed: indexAll refuses (throws or returns
      // success:false) — either way NO write reaches the shared graph.
      const result = await cg.indexAll().catch(() => ({ success: false }));
      expect(result.success).toBe(false);
      // And reads still work afterwards (the store wasn't disturbed).
      expect((await cg.getStats()).nodeCount).toBeGreaterThan(0);
    }
  });

  // ── F11: a repo with NO stored bodies → skeleton, graceful, no crash ──
  it('F11: cross-repo explore of a repo with no stored source degrades to a skeleton, never isError', async () => {
    const gdb = `cgxrf_nobody_${RUN}`;
    // Index with default source-body storage OFF — the graph exists, bodies do not.
    makeRepo(gdb, 'acme/no-body', {
      'n.ts': 'export function noBodyFn(x: number): number {\n  return x * 2;\n}\n',
    }, { SPANNERCG_STORE_SOURCE: '' });
    graphDbs.push(gdb);
    await router.listRepos(true); // refresh so the new repo resolves
    const r = await call('spannercg_explore', { query: 'noBodyFn', repo: 'no-body' });
    expect(r.isError).not.toBe(true);
    const out = text(r);
    expect(out).toContain('Symbols & Signatures');
    expect(out).toContain('n.ts');
    expect(out).toContain('noBodyFn');          // structure + signature present (from the graph)
    expect(out).not.toContain('return x * 2');  // no body — honestly absent, not fabricated

    const nodeRes = await call('spannercg_node', { symbol: 'noBodyFn', includeCode: true, repo: 'no-body' });
    expect(nodeRes.isError).not.toBe(true);
    expect(text(nodeRes)).toContain('noBodyFn');
    expect(text(nodeRes)).toContain('Source code is not stored');
    expect(text(nodeRes)).not.toContain('return x * 2');
  }, 120_000);

  // ── F12: two remote repos in one session return their OWN content ──
  it('F12: two different remote repos in one session stay isolated', async () => {
    const a = await call('spannercg_node', { symbol: 'goodFn', includeCode: true, repo: 'good-lib' });
    const b = await call('spannercg_search', { query: 'payFn', repo: 'team-a/payments' });
    expect(text(a)).toContain('helperFn');   // good-lib's content
    expect(text(a)).not.toContain('payFn');
    expect(text(b)).toContain('payFn');       // payments' content
    expect(text(b)).not.toContain('goodFn');
  });

  // ── F13: addressing the local repo by its own name via the router ──
  it('F13: repo naming the local project resolves through the router and serves it', async () => {
    const r = await call('spannercg_node', { symbol: 'localFn', includeCode: true, repo: 'local-svc' });
    expect(r.isError).not.toBe(true);
    expect(text(r)).toContain('localFn');
    expect(text(r)).toContain('toUpperCase');
  });

  // ── F14: concurrent cross-repo calls don't corrupt each other ──
  it('F14: concurrent cross-repo calls to different repos each return the right repo', async () => {
    const [good, pay, local] = await Promise.all([
      call('spannercg_search', { query: 'goodFn', repo: 'good-lib' }),
      call('spannercg_search', { query: 'payFn', repo: 'team-b/payments' }),
      call('spannercg_search', { query: 'localFn' }), // local, no repo
    ]);
    expect(text(good)).toContain('goodFn');
    expect(text(pay)).toContain('payFn');
    expect(text(local)).toContain('localFn');
  });

  // ── F15: a sync that changes a body is reflected cross-repo ──
  it('F15: an incremental sync updates the cross-repo stored body', async () => {
    const gdb = `cgxrf_upd_${RUN}`;
    const dir = makeRepo(gdb, 'acme/updrepo', {
      'u.ts': 'export function updFn(): string {\n  return "ORIGINAL_BODY";\n}\n',
    });
    graphDbs.push(gdb);
    // Edit + sync (stateless: same env pin, no local .spannercg/ → the sync
    // hydrates from the remote, applies the delta, and pushes it back).
    fs.writeFileSync(path.join(dir, 'u.ts'), 'export function updFn(): string {\n  return "UPDATED_BODY";\n}\n');
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'edit');
    execFileSync(process.execPath, [CLI, 'sync'], { cwd: dir, env: writerEnv(gdb, 'acme/updrepo'), stdio: 'pipe' });
    await router.listRepos(true);
    const r = await call('spannercg_node', { symbol: 'updFn', includeCode: true, repo: 'updrepo' });
    expect(text(r)).toContain('UPDATED_BODY');       // the new stored body
    expect(text(r)).not.toContain('ORIGINAL_BODY');  // not the stale one (hash-join guards it)
  }, 120_000);

  // ── F16: hostile / malformed repo names never escape or crash ──
  it('F16: traversal / injection repo names resolve to unknown, never crash or escape', async () => {
    for (const name of ['../../etc/passwd', 'acme/good-lib; DROP TABLE repos', '%00', "a' OR '1'='1"]) {
      const r = await call('spannercg_search', { query: 'x', repo: name });
      expect(r.isError, name).not.toBe(true);       // success-shaped guidance
      expect(text(r), name).not.toContain('root:');  // no /etc/passwd contents
    }
  });

  // ── F17: list_repos during a registry outage → success-shaped (doctrine) ──
  it('F17: spannercg_list_repos during a registry outage is success-shaped, never isError', async () => {
    const badHandler = new ToolHandler(localCg);
    badHandler.setRepoRouter(new RepoRouter({ engine: 'postgres', conn: { ...regProfile(), host: '127.0.0.1', port: 1 }, ...(t.password !== undefined ? { password: t.password } : {}), repoId: '' }));
    const r = await badHandler.execute('spannercg_list_repos', {});
    expect(r.isError).not.toBe(true); // NOT an "internal error"
    expect(text(r).toLowerCase()).toMatch(/unreachable|unavailable|retry/);
  }, 45_000);

  // ── F18: a repo whose graph DB exists but is unstamped → success-shaped ──
  it('F18: a listed repo that is not servable yet → success-shaped guidance, never isError', async () => {
    // A graph DB with the schema but NO schema_version metadata (mid-first-push
    // window): create it, register it, do NOT stamp.
    const gdb = `cgxrf_unstamped_${RUN}`;
    const unstamped = await PostgresStore.create({ engine: 'postgres', conn: regProfile(), schema: gdb }, { password: t.password });
    await unstamped.close().catch(() => undefined);
    await admin.query(`DELETE FROM ${quotePgIdent(gdb)}.project_metadata WHERE key = 'schema_version'`);
    graphDbs.push(gdb);
    const reg = await PostgresRegistryStore.openOrCreate(regProfile(), { password: t.password });
    try { await reg.ensureRepo('acme/unstamped', { graphDatabase: gdb }); }
    finally { await reg.close().catch(() => undefined); }
    await router.listRepos(true);
    const r = await call('spannercg_explore', { query: 'x', repo: 'unstamped' });
    expect(r.isError).not.toBe(true);
    expect(text(r).toLowerCase()).not.toContain('internal spannercg error');
    expect(text(r)).not.toMatch(/at .*\(.*:\d+:\d+\)/); // no stack frame
  }, 60_000);

  // ── F19 (Omni: a pre-file_contents Spanner schema) does not apply: PostgreSQL has no legacy schema, the
  //    bootstrap always creates the table. Its PostgreSQL counterpart: a vanished table is an environmental,
  //    success-shaped condition rather than a crash (covered by F7 for the schema, here for one table). ──
  it('F19: a graph that lost a table mid-session answers success-shaped, never isError', async () => {
    const gdb = `cgxrf_notable_${RUN}`;
    makeRepo(gdb, 'acme/notable', { 'lib.ts': 'export function tblFn(): number { return 1; }\n' });
    graphDbs.push(gdb);
    await router.listRepos(true);
    const warm = await call('spannercg_search', { query: 'tblFn', repo: 'notable' });
    expect(text(warm)).toContain('tblFn');
    await admin.query(`DROP TABLE ${quotePgIdent(gdb)}.nodes CASCADE`);
    const after = await call('spannercg_search', { query: 'tblFn', repo: 'notable' });
    expect(after.isError, text(after)).not.toBe(true);
    expect(text(after)).not.toMatch(/at .*\(.*:\d+:\d+\)/);
  }, 60_000);

  // ── F20: a hostile repoId can't make the synthetic root escape to disk ──
  it('F20: the synthetic display root is a flattened non-existent path (no traversal)', async () => {
    const cg = await router.open({ repoId: '../../etc', graphDatabase: GOOD.gdb, headSha: null, languages: null, updatedAt: new Date(0).toISOString() });
    const root = cg.getProjectRoot();
    expect(root).not.toContain('..');           // repoId `..` segments were flattened
    expect(fs.existsSync(root)).toBe(false);      // resolves to nothing on disk
  });
});
