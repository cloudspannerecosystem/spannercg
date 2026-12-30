/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * spannercg pipeline end-to-end (docs/design/spanner-backend.md §3.2):
 * LOCAL INDEX → PUSH → ATTACH.
 *
 * A writer clone indexes into its local SQLite as always, pushes the graph
 * to the shared Spanner database, then a second clone with the same committed
 * spannercg.json but NO local index opens in attach mode and serves identical
 * reads straight from Spanner. Also pins: incremental push moves only changed
 * files, attach clones refuse writes, and a local uninitialize never touches
 * the shared database.
 *
 * Config model: the committed spannercg.json carries ONLY the repo's identity
 * ({ repoId }) — Spanner coordinates live OFF-repo. This suite pins the exact
 * target database via the SPANNERCG_SPANNER_* env pin (explicit
 * single-database mode).
 *
 * Gated exactly like spanner-store.test.ts (local Spanner Omni or Cloud Spanner
 * test instance).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { RepoRouter } from '../src/mcp/repo-router';
import { ToolHandler } from '../src/mcp/tools';
import { SpannerStore } from '../src/db/spanner-store';
import { findNearestCodeGraphRoot, isSpannerAttachRoot } from '../src/directory';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import { OMNI_ENABLED, OMNI_ENDPOINT, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

const REAL_INSTANCE = process.env.SPANNERCG_SPANNER_TEST_INSTANCE;
const GCP_PROJECT = process.env.SPANNERCG_SPANNER_TEST_PROJECT;
const USE_CLOUD = !!REAL_INSTANCE;
const ENABLED = OMNI_ENABLED || USE_CLOUD;
const DB_ID = `cg-attach-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const REPO_ID = `acme/attach-${Date.now().toString(36)}`;

/** Env knobs the machine-config model reads — saved, scrubbed, restored so
 *  the dev machine's real config/pins can't leak into resolution. */
const ENV_KEYS = [
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_PROJECT', 'SPANNERCG_SPANNER_INSTANCE',
  'SPANNERCG_SPANNER_DATABASE', 'SPANNERCG_SPANNER_ENDPOINT',
  'SPANNERCG_REGISTRY_PROJECT', 'SPANNERCG_REGISTRY_INSTANCE', 'SPANNERCG_REGISTRY_DATABASE',
  'SPANNERCG_REGISTRY_ENDPOINT', 'SPANNERCG_REGISTRY_REPO_ID', 'XDG_CONFIG_HOME', 'APPDATA',
] as const;

const SOURCES: Record<string, string> = {
  'src/lib.ts': `export function greet(name: string): string {
  return prefix() + name;
}
export function prefix(): string {
  return 'hello ';
}
`,
  'src/app.ts': `import { greet } from './lib';

export function main(): void {
  console.log(greet('world'));
}
`,
};

function writeFixture(dir: string): void {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (const [rel, content] of Object.entries(SOURCES)) {
    fs.writeFileSync(path.join(dir, rel), content);
  }
  // ONLY identity is committed — coordinates come from the env pin.
  fs.writeFileSync(
    path.join(dir, 'spannercg.json'),
    JSON.stringify({ repoId: REPO_ID }, null, 2)
  );
}

function targetConfig() {
  return USE_CLOUD
    ? { backend: 'cloud' as const, gcpProjectId: GCP_PROJECT, instance: REAL_INSTANCE!, database: DB_ID }
    : omniGraphConfig(DB_ID);
}

function applyLayer1Env(): void {
  if (USE_CLOUD) {
    delete process.env.SPANNERCG_SPANNER_BACKEND;
    delete process.env.SPANNERCG_SPANNER_ENDPOINT;
    if (GCP_PROJECT) process.env.SPANNERCG_SPANNER_PROJECT = GCP_PROJECT;
    process.env.SPANNERCG_SPANNER_INSTANCE = REAL_INSTANCE!;
  } else {
    delete process.env.SPANNERCG_SPANNER_PROJECT;
    delete process.env.SPANNERCG_SPANNER_INSTANCE;
    process.env.SPANNERCG_SPANNER_BACKEND = 'omni';
    process.env.SPANNERCG_SPANNER_ENDPOINT = OMNI_ENDPOINT;
  }
}

function clearLayer1Env(): void {
  delete process.env.SPANNERCG_SPANNER_BACKEND;
  delete process.env.SPANNERCG_SPANNER_PROJECT;
  delete process.env.SPANNERCG_SPANNER_INSTANCE;
  delete process.env.SPANNERCG_SPANNER_ENDPOINT;
}

describe.runIf(ENABLED)('spannercg: local index → push → attach', () => {
  let writerDir: string;
  let attachDir: string;
  let xdgHome: string;
  let writer: CodeGraph;
  let attached: CodeGraph | null = null;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async (ctx) => {
    if (!USE_CLOUD) {
      await requireOrSkipOmni(ctx);
    }

    // Coordinates live OFF-repo: pin the exact target database via env
    // (single-database mode) and point the machine config at an empty home.
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    xdgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-xdg-'));
    process.env.XDG_CONFIG_HOME = xdgHome;
    process.env.APPDATA = xdgHome;
    applyLayer1Env();
    process.env.SPANNERCG_SPANNER_DATABASE = DB_ID;
    __clearAttachCachesForTests();

    writerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-spannercg-writer-'));
    attachDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-spannercg-attach-'));
    writeFixture(writerDir);
    writeFixture(attachDir); // same committed config, no .spannercg — a fresh clone

    writer = await CodeGraph.init(writerDir, {} as never);
    await writer.indexAll();
  }, 180_000);

  afterAll(async () => {
    try {
      await SpannerStore.open(targetConfig()).dropDatabase();
    } catch {
      /* best-effort */
    }
    attached?.close();
    writer?.destroy();
    for (const d of [writerDir, attachDir, xdgHome]) {
      if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __clearAttachCachesForTests();
  }, 60_000);

  it('first push creates the database and transfers every file', async () => {
    expect(writer.hasSpannerBackend()).toBe(true);
    expect(writer.isAttached()).toBe(false);
    const res = await writer.pushToSpanner({ storeSource: true });
    expect(res.filesPushed).toBeGreaterThan(0);
    expect(res.filesDeleted).toBe(0);
    const localCount = await writer.getStats();
    const store = SpannerStore.open(targetConfig());
    const remote = await store.getNodeAndEdgeCount();
    expect(remote.nodes).toBe(localCount.nodeCount);
    expect(remote.edges).toBe(localCount.edgeCount);
    expect(await store.getMetadata('schema_version')).toBe('1');
    await store.close();
  }, 120_000);

  it('reads a known remote file on a cold router without listing or starting search', async () => {
    const getRepo = vi.fn(async () => ({
      repo_id: REPO_ID, graph_database: DB_ID, updated_at: new Date().toISOString(),
      languages: null, head_sha: null, git_remote: null, default_branch: null, extractor_version: null,
      artifact_policy: 'optional', writer_epoch: 1, active_job_id: null,
    }));
    const listRepos = vi.fn(async () => []);
    const router = new RepoRouter(targetConfig(), { getRepo, listRepos });
    const handler = new ToolHandler(null);
    handler.setRepoRouter(router);
    const files = vi.spyOn(SpannerStore.prototype, 'getAllFiles');
    const file = vi.spyOn(SpannerStore.prototype, 'getFileByPath');
    const search = vi.spyOn(SpannerStore.prototype, 'startSearchShim');
    try {
      const result = await handler.execute('spannercg_node', { repo: REPO_ID, file: 'src/lib.ts', limit: 1 });
      expect(result.content[0]!.text).toContain('1\texport function greet');
      expect(result.content[0]!.text).toContain('src/app.ts');
      expect(getRepo).toHaveBeenCalledTimes(1);
      expect(file).toHaveBeenCalledTimes(1);
      expect(listRepos).not.toHaveBeenCalled();
      expect(files).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
    } finally {
      router.closeAll();
      vi.restoreAllMocks();
    }
  }, 60_000);

  it('coordinates never touch the repo; a legacy spanner block is not an attach root', () => {
    // On-disk invariant: after init + index + push, the committed file still
    // carries ONLY the identity — no spanner/registry blocks were written.
    const parsed = JSON.parse(fs.readFileSync(path.join(writerDir, 'spannercg.json'), 'utf8')) as Record<string, unknown>;
    expect(parsed).toEqual({ repoId: REPO_ID });

    // Identity WITHOUT Layer 1 coordinates is not an attach root (fail-closed:
    // isolated, empty config home and no Layer 1 env).
    clearLayer1Env();
    __clearAttachCachesForTests();
    try {
      expect(isSpannerAttachRoot(attachDir)).toBe(false);
    } finally {
      applyLayer1Env();
      __clearAttachCachesForTests();
    }

    // And a legacy committed `spanner` block no longer makes a directory an
    // attach root, even when the machine DOES know the registry — the block
    // is dead: never written, never read.
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-legacy-block-'));
    try {
      fs.writeFileSync(
        path.join(legacyDir, 'spannercg.json'),
        JSON.stringify({ spanner: targetConfig() })
      );
      __clearAttachCachesForTests();
      expect(isSpannerAttachRoot(legacyDir)).toBe(false);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('a clone with spannercg.json but no local index attaches and serves reads', async () => {
    // Root detection treats the attach clone as a SpannerCG root: committed
    // repoId + Layer 1 coordinates on the machine (the identity gate). The
    // actual attach below short-circuits on the env pin.
    __clearAttachCachesForTests();
    expect(isSpannerAttachRoot(attachDir)).toBe(true);
    expect(findNearestCodeGraphRoot(path.join(attachDir, 'src'))).toBe(attachDir);

    attached = await CodeGraph.openForQueries(attachDir);
    expect(attached.isAttached()).toBe(true);
    expect(attached.getBackend()).toBe('spanner');

    // Reads agree with the writer's local graph.
    const [aStats, wStats] = await Promise.all([attached.getStats(), writer.getStats()]);
    expect(aStats.nodeCount).toBe(wStats.nodeCount);
    expect(aStats.edgeCount).toBe(wStats.edgeCount);

    const [aGreet] = await attached.getNodesByName('greet');
    const [wGreet] = await writer.getNodesByName('greet');
    expect(aGreet).toEqual(wGreet);

    const aCallers = await attached.getCallers(aGreet!.id);
    const wCallers = await writer.getCallers(wGreet!.id);
    expect(aCallers.map((c) => c.node.id).sort()).toEqual(wCallers.map((c) => c.node.id).sort());

    const aSearch = await attached.searchNodes('greet', { limit: 10 });
    expect(aSearch[0]!.node.name).toBe('greet');

    // Lifecycle metadata came across with the push.
    expect(await attached.getIndexState()).toBe(await writer.getIndexState());
  }, 120_000);

  it('attach mode refuses local-index operations with an actionable error', async () => {
    attached = attached ?? (await CodeGraph.openForQueries(attachDir));
    // indexAll contains failures in its result by design (never throws).
    const res = await attached.indexAll();
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.errors)).toMatch(/ATTACHED.*read-only/i);
    await expect(attached.pushToSpanner()).rejects.toThrow(/attached/i);
  });

  it('incremental push transfers only the changed file and stays consistent', async () => {
    // Change lib.ts: rename prefix() → makePrefix() so nodes AND cross-file
    // edges churn.
    fs.writeFileSync(
      path.join(writerDir, 'src', 'lib.ts'),
      `export function greet(name: string): string {
  return makePrefix() + name;
}
export function makePrefix(): string {
  return 'hi ';
}
`
    );
    await writer.sync();
    const res = await writer.pushToSpanner();
    // Only lib.ts (content-changed) transfers. app.ts's cross-file edge
    // targets greet, whose node identity is position/name-derived and thus
    // STABLE across lib.ts's body edit — app.ts's slab is byte-identical
    // after the re-binding pass, so the push correctly skips it and the
    // remote copy stays valid (proven by the edge-survival check below).
    expect(res.filesPushed).toBe(1);
    expect(res.unchanged).toBe(1);

    const store = SpannerStore.open(targetConfig());
    const [remote, local] = await Promise.all([store.getNodeAndEdgeCount(), writer.getStats()]);
    expect(remote.nodes).toBe(local.nodeCount);
    expect(remote.edges).toBe(local.edgeCount);
    expect((await store.getNodesByName('makePrefix')).length).toBeGreaterThan(0);
    expect(await store.getNodesByName('prefix')).toEqual([]);
    // The unchanged app.ts's cross-file edge into lib.ts survived the cycle.
    const [greet] = await store.getNodesByName('greet');
    const incoming = await store.getIncomingEdges(greet!.id);
    expect(incoming.length).toBeGreaterThan(0);
    await store.close();
  }, 120_000);

  it('uninitializing an attached clone never drops the shared database', async () => {
    const probe = await CodeGraph.openAttached(attachDir);
    probe.uninitialize(); // must be a local no-op + close
    const store = SpannerStore.open(targetConfig());
    expect((await store.getNodeAndEdgeCount()).nodes).toBeGreaterThan(0);
    await store.close();
  });
});
