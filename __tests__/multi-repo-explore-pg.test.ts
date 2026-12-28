/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Multi-repo explore over live PostgreSQL (port of multi-repo-explore-omni): THREE small codebases
 * indexed through the real CLI into one registry, then `spannercg_explore` used the way an agent (MCP)
 * and a human (CLI) use it: no `repo` answers about the LOCAL repo, `repo: <name>` about a REMOTE one
 * checkout-free, unique-suffix names resolve, `list_repos` shows all three, and the CLI equals MCP.
 * Contamination is asserted both ways. Requires `npm run build`.
 */
import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { RepoRouter } from '../src/mcp/repo-router';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import { PgPool } from '../src/db/postgres-client';
import { defaultPgSchemaId, quotePgIdent } from '../src/db/pg-config';
import { describePg, pgTestTarget, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const uniq = `${process.pid % 100000}-${Date.now().toString(36)}`;
const REG_SCHEMA = uniqueSchema('cgmr');

/** Three mini-codebases with DISTINCT cross-file flows, so each answer is attributable to one repo. */
const REPOS = [
  {
    repoId: `acme/payments-${uniq}`, db: defaultPgSchemaId(`acme/payments-${uniq}`),
    files: {
      'src/charge.ts':
        "import { validateCard } from './validate';\nimport { receiptFor } from './receipt';\n" +
        'export function chargeCard(card: string, amount: number): string {\n' +
        '  if (!validateCard(card)) throw new Error("bad card");\n  return receiptFor(amount);\n}\n',
      'src/validate.ts': 'export function validateCard(card: string): boolean {\n  return card.length === 16;\n}\n',
      'src/receipt.ts': 'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n',
    },
    flowQuery: 'how does chargeCard validate and produce a receipt? chargeCard validateCard receiptFor',
    ownSymbols: ['chargeCard', 'validateCard', 'receiptFor'],
  },
  {
    repoId: `acme/inventory-${uniq}`, db: defaultPgSchemaId(`acme/inventory-${uniq}`),
    files: {
      'src/reserve.ts':
        "import { checkWarehouse } from './warehouse';\nimport { auditLog } from './audit';\n" +
        'export function reserveStock(sku: string, qty: number): boolean {\n' +
        '  const ok = checkWarehouse(sku) >= qty;\n  auditLog(`reserve ${sku}`);\n  return ok;\n}\n',
      'src/warehouse.ts': 'export function checkWarehouse(sku: string): number {\n  return sku.length * 7;\n}\n',
      'src/audit.ts': 'export function auditLog(entry: string): void {\n  console.log(entry);\n}\n',
    },
    flowQuery: 'how does reserveStock check the warehouse? reserveStock checkWarehouse',
    ownSymbols: ['reserveStock', 'checkWarehouse', 'auditLog'],
  },
  {
    repoId: `acme/gateway-${uniq}`, db: defaultPgSchemaId(`acme/gateway-${uniq}`),
    files: {
      'src/route.ts':
        "import { authenticate } from './auth';\nimport { forwardToService } from './forward';\n" +
        'export function routeRequest(token: string, target: string): string {\n' +
        '  if (!authenticate(token)) return "401";\n  return forwardToService(target);\n}\n',
      'src/auth.ts': 'export function authenticate(token: string): boolean {\n  return token.startsWith("v1.");\n}\n',
      'src/forward.ts': 'export function forwardToService(target: string): string {\n  return `sent:${target}`;\n}\n',
    },
    flowQuery: 'how does routeRequest authenticate? routeRequest authenticate forwardToService',
    ownSymbols: ['routeRequest', 'authenticate', 'forwardToService'],
  },
] as const;

const LOCAL = REPOS[0];   // payments doubles as the LOCAL project
const REMOTE = REPOS[1];  // inventory queried by repoId
const REMOTE2 = REPOS[2]; // gateway queried by a unique suffix

const ENV_KEYS = ['SPANNERCG_PG_URL', 'SPANNERCG_PG_PASSWORD', 'PGPASSWORD', 'SPANNERCG_PG_REGISTRY_SCHEMA', 'SPANNERCG_REGISTRY_REPO_ID',
  'SPANNERCG_PG_SCHEMA', 'SPANNERCG_BACKEND', 'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_DATABASE',
  'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_DATABASE', 'XDG_CONFIG_HOME', 'APPDATA'];

describePg('multi-repo explore (PostgreSQL): local + remote repo param, MCP then CLI', () => {
  const dirs = new Map<string, string>();
  const saved: Record<string, string | undefined> = {};
  const t = pgTestTarget(REG_SCHEMA);
  let configHome: string;
  let handler: ToolHandler | null = null;
  let localCg: CodeGraph | null = null;
  let router: RepoRouter | null = null;
  const mcpText = new Map<string, string>();

  const base = (): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ENV_KEYS) delete e[k];
    return { ...e, XDG_CONFIG_HOME: configHome, APPDATA: configHome, SPANNERCG_TELEMETRY: '0', SPANNERCG_NO_WATCH: '1' };
  };
  /** CI-writer signature: graph schema pinned to this repo, registry schema + repo id named. */
  const writerEnv = (r: { repoId: string; db: string }): NodeJS.ProcessEnv => ({
    ...base(), SPANNERCG_STORE_SOURCE: '1', SPANNERCG_PG_URL: PG_TEST_URL!, SPANNERCG_PG_REGISTRY_SCHEMA: REG_SCHEMA,
    SPANNERCG_REGISTRY_REPO_ID: r.repoId, SPANNERCG_PG_SCHEMA: r.db,
  });
  /** Reader env: registry coordinates ONLY, never the per-graph pin (that would pin every repo to one schema). */
  const readerEnv = (): NodeJS.ProcessEnv => ({ ...base(), SPANNERCG_PG_URL: PG_TEST_URL!, SPANNERCG_PG_REGISTRY_SCHEMA: REG_SCHEMA });

  beforeAll(async () => {
    await requirePg();
    expect(fs.existsSync(CLI), 'dist CLI missing — run `npm run build`').toBe(true);
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mrpg-xdg-'));
    process.env.XDG_CONFIG_HOME = configHome; process.env.APPDATA = configHome;
    // In-process graph opens take the password from the environment (as production does).
    if (t.password !== undefined) process.env.SPANNERCG_PG_PASSWORD = t.password;
    __clearAttachCachesForTests();

    for (const r of REPOS) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cg-mrpg-${r.repoId.split('/')[1]}-`));
      dirs.set(r.repoId, dir);
      for (const [rel, body] of Object.entries(r.files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
      }
      fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: r.repoId }, null, 2));
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['add', '-A'], { cwd: dir });
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture'], { cwd: dir });
      try {
        execFileSync(process.execPath, [CLI, 'index', dir], { stdio: 'pipe', timeout: 120_000, env: writerEnv(r) });
      } catch (err) {
        const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
        throw new Error(`writer index failed for ${r.repoId}:\n${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`);
      }
    }

    // payments doubles as the LOCAL project: a purely local workbench (no coordinates in the env).
    execFileSync(process.execPath, [CLI, 'index', dirs.get(LOCAL.repoId)!], { stdio: 'pipe', timeout: 120_000, env: base() });

    localCg = await CodeGraph.openForQueries(dirs.get(LOCAL.repoId)!);
    handler = new ToolHandler(localCg);
    router = new RepoRouter({ engine: 'postgres', conn: t.profile, ...(t.password !== undefined ? { password: t.password } : {}), repoId: LOCAL.repoId });
    handler.setRepoRouter(router);
  }, 300_000);

  afterAll(async () => {
    try { handler?.setRepoRouter(null); } catch { /* teardown */ }
    try { await localCg?.close(); } catch { /* teardown */ }
    const { getDaemonPidPath, getDaemonRuntimeDir } = await import('../src/mcp/daemon-paths');
    for (const dir of dirs.values()) {
      const canonical = (() => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } })();
      try {
        const rec = JSON.parse(fs.readFileSync(getDaemonPidPath(canonical), 'utf8')) as { pid?: number };
        if (rec.pid) process.kill(rec.pid);
      } catch { /* none */ }
      fs.rmSync(getDaemonRuntimeDir(canonical), { recursive: true, force: true });
    }
    const pool = new PgPool(t.profile, { password: t.password, max: 1 });
    try {
      for (const r of REPOS) await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(r.db)} CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(REG_SCHEMA)} CASCADE`);
    } finally { await pool.end().catch(() => undefined); }
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    __clearAttachCachesForTests();
    for (const dir of dirs.values()) fs.rmSync(dir, { recursive: true, force: true });
    if (configHome) fs.rmSync(configHome, { recursive: true, force: true });
  });

  // ── MCP: the agent's surface ──

  it('MCP explore, no repo param → the LOCAL repo answers, uncontaminated', async () => {
    const res = await handler!.execute('spannercg_explore', { query: LOCAL.flowQuery });
    expect(res.isError).toBeUndefined();
    const text = res.content[0]!.text;
    mcpText.set('local', text);
    for (const sym of LOCAL.ownSymbols) expect(text).toContain(sym);
    expect(text).toContain('chargeCard(card: string, amount: number)'); // real source, not just names
    for (const sym of REMOTE.ownSymbols) expect(text).not.toContain(sym);
  }, 60_000);

  it('MCP explore, repo: inventory → the REMOTE repo answers, checkout-free', async () => {
    const res = await handler!.execute('spannercg_explore', { query: REMOTE.flowQuery, repo: REMOTE.repoId });
    expect(res.isError).toBeUndefined();
    const text = res.content[0]!.text;
    mcpText.set('remote', text);
    for (const sym of REMOTE.ownSymbols) expect(text).toContain(sym);
    expect(text).toContain('checkWarehouse(sku)');                       // real remote source
    for (const sym of LOCAL.ownSymbols) expect(text).not.toContain(sym); // no bleed-through
  }, 60_000);

  it('MCP explore, repo: gateway (unique-suffix name) → resolves and answers', async () => {
    // The router resolves unique suffixes — agents pass short names.
    const res = await handler!.execute('spannercg_explore', { query: REMOTE2.flowQuery, repo: `gateway-${uniq}` });
    expect(res.isError).toBeUndefined();
    const text = res.content[0]!.text;
    for (const sym of REMOTE2.ownSymbols) expect(text).toContain(sym);
  }, 60_000);

  it('MCP list_repos shows all three', async () => {
    const res = await handler!.execute('spannercg_list_repos', {});
    expect(res.isError).toBeUndefined();
    for (const r of REPOS) expect(res.content[0]!.text).toContain(r.repoId);
  }, 60_000);

  // ── CLI: the human's surface (rides the daemon) ──

  it('CLI explore in the local repo → local answer', () => {
    const out = execFileSync(process.execPath,
      [CLI, 'explore', LOCAL.flowQuery, '-p', dirs.get(LOCAL.repoId)!],
      { encoding: 'utf8', timeout: 120_000, env: readerEnv() });
    for (const sym of LOCAL.ownSymbols) expect(out).toContain(sym);
    for (const sym of REMOTE.ownSymbols) expect(out).not.toContain(sym);
    // PARITY: the CLI (via the daemon) and the MCP tool are the same handler
    // over the same graph — same query must produce the same text.
    expect(out.trim()).toBe(mcpText.get('local')!.trim());
  }, 130_000);

  it('CLI explore --repo inventory from the payments checkout → remote answer', () => {
    const out = execFileSync(process.execPath,
      [CLI, 'explore', REMOTE.flowQuery, '-p', dirs.get(LOCAL.repoId)!, '--repo', REMOTE.repoId],
      { encoding: 'utf8', timeout: 120_000, env: readerEnv() });
    for (const sym of REMOTE.ownSymbols) expect(out).toContain(sym);
    for (const sym of LOCAL.ownSymbols) expect(out).not.toContain(sym);
    // PARITY, remote form: CLI --repo equals the MCP repo: param answer.
    expect(out.trim()).toBe(mcpText.get('remote')!.trim());
  }, 130_000);
});
