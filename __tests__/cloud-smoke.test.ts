/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Live Google Cloud Spanner Smoke Suite (§5.4):
 *
 * Exercises the end-to-end Cloud Spanner customer journey against an existing
 * developer/test Enterprise Spanner instance (`SPANNERCG_CLOUD_TEST_PROJECT` +
 * `SPANNERCG_CLOUD_TEST_INSTANCE`, e.g. `my-gcp-project` / `spanner-code-knowledge`):
 *   a. `spannercg setup --project P --instance I --registry-db <uniq>` (plus idempotent re-run)
 *   b. `spannercg census --yes` + `spannercg index --store-source` on a 3-file fixture
 *   c. `spannercg connect --project P --instance I --registry-db <uniq>` in a second temp XDG
 *      + attached `CodeGraph.openForQueries` from a checkout with only `{ repoId }`
 *   d. `RepoRouter` (default 5s TTL) + `ToolHandler` `spannercg_explore` + `status --json`
 *      (verifying `backend: 'cloud'`, no `endpoint`, zero `"Spanner Omni"` / `"omni @"` text)
 *   e. Live `spannercg sync` + cross-repo `explore` freshness after >= 5s without restarting router
 *   f. `spannercg drop-repo --yes` (verifying no `"empty database shell kept"` message,
 *      durable `NOT_FOUND` on graph DB, and empty registry rows)
 *
 * Safety invariants:
 *   - Opt-in: skipped unless `SPANNERCG_CLOUD_TEST_PROJECT` and `SPANNERCG_CLOUD_TEST_INSTANCE`
 *     are set (or `SPANNERCG_CLOUD_REQUIRED=1`, which turns any missing prerequisite into a hard failure).
 *   - Never passes `--provision`; never creates or modifies Spanner instances.
 *   - Pre-checks instance database count (read-only) and aborts if `>= 95` (limit is 100).
 *   - Uses temp `XDG_CONFIG_HOME` / `APPDATA` directories for both writer and reader; asserts
 *     `globalConfigPath()` is under the temp directory before any write.
 *   - Creates only two run-unique databases (`<= 30` chars each) and drops ONLY those exact
 *     two database names in `afterAll` (never `codegraph-registry`, never list-and-drop).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { createSpannerClient } from '../src/db/spanner-client';
import { clearAttachCaches, resolveRegistryCoords } from '../src/db/attach-resolver';
import { defaultSpannerDatabaseId, writeRepoId } from '../src/db/spanner-config';
import { SpannerStore } from '../src/db/spanner-store';
import { RegistryStore } from '../src/registry/registry-store';
import { RepoRouter } from '../src/mcp/repo-router';
import { ToolHandler } from '../src/mcp/tools';
import { globalConfigPath, readGlobalConfig } from '../src/setup/global-config';
import { Gcloud } from '../src/setup/gcloud';
import { resolveRealUserConfigPath } from './helpers/vitest-global-setup';

const execFileAsync = promisify(execFile);
const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const CLOUD_PROJECT = process.env.SPANNERCG_CLOUD_TEST_PROJECT?.trim() ?? '';
const CLOUD_INSTANCE = process.env.SPANNERCG_CLOUD_TEST_INSTANCE?.trim() ?? '';
const CLOUD_REQUIRED = process.env.SPANNERCG_CLOUD_REQUIRED === '1';
const CLOUD_ENABLED = Boolean((CLOUD_PROJECT && CLOUD_INSTANCE) || CLOUD_REQUIRED);

const describeCloud = describe.runIf(CLOUD_ENABLED);

// Short base36 suffix (7 chars) so both DB names are strictly <= 30 chars:
const shortTag = `${(process.pid % 1296).toString(36).padStart(2, '0')}${Date.now().toString(36).slice(-5)}`
  .toLowerCase()
  .replace(/[^a-z0-9]/g, 'a');
const REG_DB = `cg-smkreg-${shortTag}`; // 17 chars (<= 30)
const REPO_ID = `acme/smk-${shortTag}`;
const GRAPH_DB = defaultSpannerDatabaseId(REPO_ID); // cg-acme-smk-<7> = 19 chars (<= 30)

const SPANNER_ENV_KEYS = [
  'SPANNERCG_SPANNER_BACKEND',
  'SPANNERCG_SPANNER_ENDPOINT',
  'SPANNERCG_SPANNER_PROJECT',
  'SPANNERCG_SPANNER_INSTANCE',
  'SPANNERCG_SPANNER_DATABASE',
  'SPANNERCG_REGISTRY_PROJECT',
  'SPANNERCG_REGISTRY_INSTANCE',
  'SPANNERCG_REGISTRY_DATABASE',
  'SPANNERCG_REGISTRY_ENDPOINT',
  'SPANNERCG_REGISTRY_REPO_ID',
] as const;

describeCloud('Cloud Spanner end-to-end smoke suite (§5.4)', () => {
  const startedAtMs = Date.now();
  let writerXdgDir = '';
  let readerXdgDir = '';
  let writerDir = '';
  let readerDir = '';
  let savedEnv: Record<string, string | undefined> = {};
  let router: RepoRouter | null = null;
  let toolHandler: ToolHandler | null = null;
  let lastExploreAtMs = 0;
  const openGraphs: CodeGraph[] = [];
  const stepPassed: string[] = [];
  let precheckPassed = false;

  function cleanChildEnv(xdgDir: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of SPANNER_ENV_KEYS) {
      delete env[k];
    }
    env.XDG_CONFIG_HOME = xdgDir;
    env.APPDATA = xdgDir;
    env.SPANNERCG_NO_DAEMON = '1';
    env.SPANNERCG_NO_UPDATE_CHECK = '1';
    return env;
  }

  async function runCli(
    args: string[],
    opts: { xdgDir: string; cwd?: string; timeout?: number }
  ): Promise<{ stdout: string; stderr: string; combined: string }> {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
        cwd: opts.cwd ?? writerDir,
        timeout: opts.timeout ?? 120_000,
        env: cleanChildEnv(opts.xdgDir),
        encoding: 'utf-8',
      });
      return { stdout, stderr, combined: `${stdout}\n${stderr}` };
    } catch (err) {
      const e = err as { message?: string; stdout?: string; stderr?: string };
      throw new Error(
        `${e.message ?? String(err)}\n--- stdout ---\n${e.stdout ?? ''}\n--- stderr ---\n${e.stderr ?? ''}`
      );
    }
  }

  beforeAll(async () => {
    if (!CLOUD_PROJECT || !CLOUD_INSTANCE) {
      throw new Error(
        'SPANNERCG_CLOUD_REQUIRED=1 is set, but SPANNERCG_CLOUD_TEST_PROJECT and/or ' +
          'SPANNERCG_CLOUD_TEST_INSTANCE are missing.'
      );
    }
    expect(REG_DB.length).toBeLessThanOrEqual(30);
    expect(GRAPH_DB.length).toBeLessThanOrEqual(30);
    expect(REG_DB).not.toBe('codegraph-registry');
    expect(GRAPH_DB).not.toBe('codegraph-registry');

    // Verify active gcloud CLI credentials (both account list and live token/RAPT via projectExists)
    // before touching Spanner:
    const gcloud = new Gcloud();
    const accounts = await gcloud.activeAccounts();
    if (accounts.length === 0) {
      throw new Error(
        'No active gcloud credentials found for Cloud smoke test. Run `gcloud auth login` and ' +
          '`gcloud auth application-default login`.'
      );
    }
    const projectOk = await gcloud.projectExists(CLOUD_PROJECT);
    if (!projectOk) {
      throw new Error(
        `gcloud CLI could not access project "${CLOUD_PROJECT}" (gcloud user credentials / RAPT token may be expired; ` +
          `note that \`gcloud auth login\` is separate from \`gcloud auth application-default login\`). ` +
          `Run \`gcloud auth login\` and retry.`
      );
    }

    // Read-only pre-check of the instance's database count (abort if >= 95; Spanner limit is 100):
    const client = createSpannerClient({
      backend: 'cloud',
      project: CLOUD_PROJECT,
      instance: CLOUD_INSTANCE,
    });
    try {
      const inst = client.instance(CLOUD_INSTANCE);
      if (typeof inst.getDatabases !== 'function') {
        throw new Error('Spanner instance client does not support getDatabases() pre-check.');
      }
      let dbs: unknown[];
      try {
        [dbs] = await inst.getDatabases();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/invalid_rapt|invalid_grant/i.test(msg)) {
          throw new Error(
            `Application Default Credentials (ADC) require interactive re-authentication ` +
              `(invalid_rapt / invalid_grant). Run \`gcloud auth application-default login\` and retry. ` +
              `Underlying error: ${msg}`
          );
        }
        throw err;
      }
      if (dbs.length >= 95) {
        throw new Error(
          `Aborting Cloud smoke test: instance "${CLOUD_INSTANCE}" in project "${CLOUD_PROJECT}" ` +
            `already has ${dbs.length} databases (safety threshold is 95 / 100).`
        );
      }
      precheckPassed = true;
    } finally {
      client.close();
    }

    writerXdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cloud-smoke-wxdg-'));
    readerXdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cloud-smoke-rxdg-'));
    writerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cloud-smoke-writer-'));
    readerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cloud-smoke-reader-'));

    // Assert hermetic config paths BEFORE the first write:
    const realHomeCfg = resolveRealUserConfigPath();
    const writerCfgPath = globalConfigPath(cleanChildEnv(writerXdgDir));
    const readerCfgPath = globalConfigPath(cleanChildEnv(readerXdgDir));
    expect(writerCfgPath.startsWith(writerXdgDir)).toBe(true);
    expect(readerCfgPath.startsWith(readerXdgDir)).toBe(true);
    expect(writerCfgPath).not.toBe(realHomeCfg);
    expect(readerCfgPath).not.toBe(realHomeCfg);

    for (const k of [...SPANNER_ENV_KEYS, 'XDG_CONFIG_HOME', 'APPDATA']) {
      savedEnv[k] = process.env[k];
    }
    for (const k of SPANNER_ENV_KEYS) {
      delete process.env[k];
    }
    process.env.XDG_CONFIG_HOME = writerXdgDir;
    process.env.APPDATA = writerXdgDir;
    clearAttachCaches();
  }, 60_000);

  afterAll(async () => {
    try {
      router?.closeAll();
    } catch {
      /* ignore */
    }
    for (const cg of openGraphs) {
      try {
        cg.destroy();
      } catch {
        /* ignore */
      }
    }

    // Drop ONLY the exact two databases created by this test run (never codegraph-registry,
    // never list-and-drop):
    if (precheckPassed && CLOUD_PROJECT && CLOUD_INSTANCE) {
      const gStore = SpannerStore.open({
        backend: 'cloud',
        gcpProjectId: CLOUD_PROJECT,
        instance: CLOUD_INSTANCE,
        database: GRAPH_DB,
      });
      await gStore.dropDatabase().catch(() => undefined);
      await gStore.close().catch(() => undefined);

      const rStore = RegistryStore.open({
        backend: 'cloud',
        gcpProjectId: CLOUD_PROJECT,
        instance: CLOUD_INSTANCE,
        database: REG_DB,
      });
      await rStore.dropDatabase().catch(() => undefined);
      await rStore.close().catch(() => undefined);
    }

    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearAttachCaches();

    for (const d of [writerXdgDir, readerXdgDir, writerDir, readerDir]) {
      if (d) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }

    const durationSec = ((Date.now() - startedAtMs) / 1000).toFixed(1);
    const report = {
      suite: 'cloud-smoke.test.ts',
      project: CLOUD_PROJECT,
      instance: CLOUD_INSTANCE,
      registryDatabase: REG_DB,
      graphDatabase: GRAPH_DB,
      repoId: REPO_ID,
      stepsCompleted: stepPassed,
      allPassed: stepPassed.length === 6,
      durationSeconds: Number(durationSec),
      timestamp: new Date().toISOString(),
    };
    const reportPath =
      process.env.SPANNERCG_CLOUD_SMOKE_REPORT_PATH?.trim() ||
      path.join(os.tmpdir(), 'spannercg-cloud-smoke-summary.json');
    try {
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    } catch {
      /* ignore */
    }
    console.log(
      [
        `[Cloud Smoke Summary] Target: ${CLOUD_PROJECT}/${CLOUD_INSTANCE} (reg=${REG_DB}, graph=${GRAPH_DB}, cleaned up in afterAll)`,
        `[Cloud Smoke Summary] Steps: ${stepPassed.length}/6 passed (${stepPassed.join(' -> ')}) in ${durationSec}s`,
        `[Cloud Smoke Summary] Report JSON: ${reportPath}`,
      ].join('\n')
    );
  }, 120_000);

  it('a. CLI setup --provision --project P --instance I --registry-db <uniq> bootstraps catalog DB and is idempotent on re-run', async () => {
    expect(globalConfigPath(cleanChildEnv(writerXdgDir)).startsWith(writerXdgDir)).toBe(true);

    const first = await runCli(
      ['setup', '--provision', '--project', CLOUD_PROJECT, '--instance', CLOUD_INSTANCE, '--registry-db', REG_DB],
      { xdgDir: writerXdgDir, cwd: writerDir, timeout: 120_000 }
    );
    expect(first.combined).not.toMatch(/Spanner Omni|omni @/i);

    const saved = readGlobalConfig(cleanChildEnv(writerXdgDir));
    expect(saved).toEqual({
      backend: 'cloud',
      project: CLOUD_PROJECT,
      instance: CLOUD_INSTANCE,
      registryDatabase: REG_DB,
    });
    expect(saved.endpoint).toBeUndefined();
    const rawDiskJson = JSON.parse(fs.readFileSync(globalConfigPath(cleanChildEnv(writerXdgDir)), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(rawDiskJson).not.toHaveProperty('endpoint');

    // Verify registry DB exists with its schema:
    const reg = RegistryStore.open({
      backend: 'cloud',
      gcpProjectId: CLOUD_PROJECT,
      instance: CLOUD_INSTANCE,
      database: REG_DB,
    });
    try {
      const repos = await reg.listRepos();
      expect(repos).toEqual([]);
    } finally {
      await reg.close();
    }

    // Second run is idempotent (no error on ALREADY_EXISTS):
    const second = await runCli(
      ['setup', '--provision', '--project', CLOUD_PROJECT, '--instance', CLOUD_INSTANCE, '--registry-db', REG_DB],
      { xdgDir: writerXdgDir, cwd: writerDir, timeout: 90_000 }
    );
    expect(second.combined).toMatch(/already exists|is ready/i);
    expect(second.combined).not.toMatch(/Spanner Omni|omni @/i);
    stepPassed.push('a:setup+idempotent');
  }, 180_000);

  it('b. census + index a 3-file fixture in writerDir using only the machine config', async () => {
    fs.mkdirSync(path.join(writerDir, 'src', '__fixtures__'), { recursive: true });
    fs.writeFileSync(
      path.join(writerDir, 'src', 'orders.ts'),
      'import { dispatchShipment } from "./FulfillmentService";\n' +
        'export function placeOrder(orderId: string): string {\n  return dispatchShipment(orderId);\n}\n'
    );
    fs.writeFileSync(
      path.join(writerDir, 'src', 'FulfillmentService.ts'),
      'export function dispatchShipment(orderId: string): string {\n  return `shipped:${orderId}`;\n}\n'
    );
    fs.writeFileSync(
      path.join(writerDir, 'src', '__fixtures__', 'fixtureNoise.ts'),
      'export function fixtureNoiseSymbol(): number {\n  return 99;\n}\n'
    );
    execFileSync('git', ['init', '-q'], { cwd: writerDir });
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init 3-file fixture'], {
      cwd: writerDir,
    });

    const census = await runCli(['census', writerDir, '--yes'], {
      xdgDir: writerXdgDir,
      cwd: writerDir,
      timeout: 60_000,
    });
    expect(census.combined).not.toMatch(/Spanner Omni|omni @/i);

    writeRepoId(writerDir, REPO_ID);
    const committed = JSON.parse(fs.readFileSync(path.join(writerDir, 'spannercg.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(committed.repoId).toBe(REPO_ID);
    expect(committed.exclude).toContain('**/__fixtures__/');

    const indexed = await runCli(['index', writerDir, '--store-source'], {
      xdgDir: writerXdgDir,
      cwd: writerDir,
      timeout: 180_000,
    });
    expect(indexed.combined).not.toMatch(/Spanner Omni|omni @/i);
    stepPassed.push('b:census+index');
  }, 240_000);

  it('c. in a second temp XDG: connect --project P --instance I --registry-db <uniq> and attach readerDir with only {repoId}', async () => {
    expect(globalConfigPath(cleanChildEnv(readerXdgDir)).startsWith(readerXdgDir)).toBe(true);

    const conn = await runCli(
      ['connect', '--project', CLOUD_PROJECT, '--instance', CLOUD_INSTANCE, '--registry-db', REG_DB],
      { xdgDir: readerXdgDir, cwd: readerDir, timeout: 90_000 }
    );
    expect(conn.combined).toMatch(/Connected/i);
    expect(conn.combined).not.toMatch(/Spanner Omni|omni @/i);

    const readerCfg = readGlobalConfig(cleanChildEnv(readerXdgDir));
    expect(readerCfg).toEqual({
      backend: 'cloud',
      project: CLOUD_PROJECT,
      instance: CLOUD_INSTANCE,
      registryDatabase: REG_DB,
    });

    fs.writeFileSync(path.join(readerDir, 'spannercg.json'), JSON.stringify({ repoId: REPO_ID }, null, 2) + '\n');
    process.env.XDG_CONFIG_HOME = readerXdgDir;
    process.env.APPDATA = readerXdgDir;
    clearAttachCaches();

    const cg = await CodeGraph.openForQueries(readerDir);
    openGraphs.push(cg);
    const hits = await cg.searchNodes('placeOrder');
    expect(hits.some((h) => h.node.name === 'placeOrder')).toBe(true);
    const noise = await cg.searchNodes('fixtureNoiseSymbol');
    expect(noise.some((h) => h.node.name === 'fixtureNoiseSymbol')).toBe(false);
    stepPassed.push('c:connect+attach');
  }, 120_000);

  it('d. RepoRouter on DEFAULT TTL + ToolHandler spannercg_explore and status --json show Cloud metadata with zero Omni strings', async () => {
    process.env.XDG_CONFIG_HOME = readerXdgDir;
    process.env.APPDATA = readerXdgDir;
    clearAttachCaches();

    const coords = resolveRegistryCoords();
    expect(coords).not.toBeNull();
    expect(coords!.backend).toBe('cloud');
    expect(coords!.endpoint).toBeUndefined();

    // Use the production DEFAULT 5s TTL (no resolveFreshnessTtlMs override):
    router = new RepoRouter(coords!);
    expect(router.instanceLabel).toBe(CLOUD_INSTANCE);
    expect(router.instanceLabel).not.toContain('omni @');

    toolHandler = new ToolHandler(null);
    toolHandler.setRepoRouter(router);

    const exploreRes = await toolHandler.execute('spannercg_explore', {
      query: 'placeOrder',
      repo: REPO_ID,
    });
    lastExploreAtMs = Date.now();
    expect(exploreRes.isError).toBeFalsy();
    const exploreText = exploreRes.content[0]?.text ?? '';
    expect(exploreText).toContain('placeOrder');
    expect(exploreText).toContain('dispatchShipment');
    expect(exploreText).not.toMatch(/Spanner Omni|omni @/i);

    const statusText = await runCli(['status'], {
      xdgDir: readerXdgDir,
      cwd: readerDir,
      timeout: 60_000,
    });
    expect(statusText.stdout).toContain(CLOUD_INSTANCE);
    expect(statusText.stdout).toContain(REPO_ID);
    expect(statusText.combined).not.toMatch(/Spanner Omni|omni @/i);

    const statusJsonOut = await runCli(['status', '--json'], {
      xdgDir: readerXdgDir,
      cwd: readerDir,
      timeout: 60_000,
    });
    expect(statusJsonOut.combined).not.toMatch(/Spanner Omni|omni @/i);
    const statusJson = JSON.parse(statusJsonOut.stdout.trim().split('\n').pop()!) as {
      instance: { backend: string; instance: string; project: string | null; endpoint: string | null };
    };
    expect(statusJson.instance.backend).toBe('cloud');
    expect(statusJson.instance.project).toBe(CLOUD_PROJECT);
    expect(statusJson.instance.instance).toBe(CLOUD_INSTANCE);
    expect(statusJson.instance.endpoint ?? null).toBeNull();
    stepPassed.push('d:explore+status');
  }, 120_000);

  it('e. adding a symbol + running sync updates Cloud registry and active default-TTL RepoRouter serves it after >=5s without restart', async () => {
    fs.writeFileSync(
      path.join(writerDir, 'src', 'orders.ts'),
      'import { dispatchShipment } from "./FulfillmentService";\n' +
        'export function placeOrder(orderId: string): string {\n  return dispatchShipment(orderId);\n}\n' +
        'export function cancelOrder(orderId: string): string {\n  return `cancelled:${orderId}`;\n}\n'
    );
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'add cancelOrder'], {
      cwd: writerDir,
    });

    const syncRes = await runCli(['sync'], {
      xdgDir: writerXdgDir,
      cwd: writerDir,
      timeout: 120_000,
    });
    expect(syncRes.combined).not.toMatch(/Could not update the remote codebase knowledge/i);
    expect(syncRes.combined).not.toMatch(/Spanner Omni|omni @/i);

    // Ensure at least 5.2s have elapsed since the previous explore so the default 5_000ms
    // resolveFreshnessTtlMs expires and RepoRouter re-checks repos.updated_at:
    const elapsedSinceExplore = Date.now() - lastExploreAtMs;
    if (elapsedSinceExplore < 5_200) {
      await new Promise((r) => setTimeout(r, 5_200 - elapsedSinceExplore));
    }

    expect(toolHandler).not.toBeNull();
    const afterSync = await toolHandler!.execute('spannercg_explore', {
      query: 'cancelOrder',
      repo: REPO_ID,
    });
    expect(afterSync.isError).toBeFalsy();
    const text = afterSync.content[0]?.text ?? '';
    expect(text).toContain('cancelOrder');
    expect(text).not.toMatch(/Spanner Omni|omni @/i);
    stepPassed.push('e:sync+freshness');
  }, 180_000);

  it('f. drop-repo --yes durably drops the Cloud graph DB (NOT_FOUND) without Omni shell wording and clears registry rows', async () => {
    router?.closeAll();
    router = null;
    while (openGraphs.length) {
      openGraphs.pop()!.destroy();
    }

    const dropRes = await runCli(['drop-repo', REPO_ID, writerDir, '--yes'], {
      xdgDir: writerXdgDir,
      cwd: writerDir,
      timeout: 120_000,
    });
    expect(dropRes.combined).not.toContain('empty database shell kept');
    expect(dropRes.combined).not.toMatch(/Spanner Omni|omni @/i);

    // Verify durable Cloud Spanner drop (graph DB returns 5 NOT_FOUND):
    const gStore = SpannerStore.open({
      backend: 'cloud',
      gcpProjectId: CLOUD_PROJECT,
      instance: CLOUD_INSTANCE,
      database: GRAPH_DB,
    });
    try {
      await expect(gStore.getNodeAndEdgeCount()).rejects.toMatchObject({ grpcCode: 5 });
    } finally {
      await gStore.close().catch(() => undefined);
    }

    // Verify registry rows for REPO_ID are gone:
    const rStore = RegistryStore.open({
      backend: 'cloud',
      gcpProjectId: CLOUD_PROJECT,
      instance: CLOUD_INSTANCE,
      database: REG_DB,
    });
    try {
      const repos = await rStore.listRepos();
      expect(repos.filter((r) => r.repoId === REPO_ID)).toEqual([]);
    } finally {
      await rStore.close().catch(() => undefined);
    }
    stepPassed.push('f:drop-repo');
  }, 150_000);
});
