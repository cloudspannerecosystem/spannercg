/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * What a publish must repair or refuse after earlier runs failed, crashed, or
 * finished in between. Each case runs the real push against Omni and stops it
 * at one point with an injected error.
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { SpannerStore } from '../src/db/spanner-store';
import { JobLedger } from '../src/registry/job-ledger';
import { RegistryStore } from '../src/registry/registry-store';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, omniRegistryCoords, requireOrSkipOmni } from './helpers/omni-test-env';

const TTL_MS = 5_000;
const RUN = `${process.pid % 10000}-${Date.now().toString(36).slice(-4)}`;
const REG_DB = `cg-it-retry-r-${RUN}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeOmni('publishing after failed, crashed and concurrent runs', () => {
  let registry: RegistryStore;
  let database: string;
  let dir: string;
  let repoId: string;
  let seq = 0;
  const open: CodeGraph[] = [];

  beforeAll(async (ctx) => {
    await requireOrSkipOmni(ctx);
    registry = await RegistryStore.create(omniRegistryCoords(REG_DB));
  }, 120_000);

  afterAll(async () => {
    await registry?.dropDatabase().catch(() => undefined);
    await registry?.close().catch(() => undefined);
  }, 60_000);

  beforeEach(async () => {
    database = `cg-it-retry-g${++seq}-${RUN}`;
    repoId = `org/retry-${seq}`;
    vi.stubEnv('SPANNERCG_SPANNER_BACKEND', 'omni');
    vi.stubEnv('SPANNERCG_SPANNER_ENDPOINT', OMNI_ENDPOINT);
    vi.stubEnv('SPANNERCG_SPANNER_DATABASE', database);
    vi.stubEnv('SPANNERCG_REGISTRY_DATABASE', REG_DB);
    vi.stubEnv('SPANNERCG_REGISTRY_REPO_ID', repoId);
    vi.stubEnv('SPANNERCG_JOB_TTL_MS', String(TTL_MS));
    await (await SpannerStore.create(omniGraphConfig(database))).close();

    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-retry-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function target(): number {\n  return 1;\n}\n');
    fs.writeFileSync(
      path.join(dir, 'b.ts'),
      "import { target } from './a';\nexport function caller(): number {\n  return target();\n}\n",
    );
  }, 120_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const cg of open.splice(0)) cg.destroy();
    await read((graph) => graph.dropDatabase()).catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  async function indexed(root: string): Promise<CodeGraph> {
    const cg = await CodeGraph.init(root, { index: false });
    open.push(cg);
    await cg.indexAll();
    return cg;
  }

  /** Each read opens its own store: a store keeps a local copy of a small graph. */
  async function read<T>(fn: (graph: SpannerStore) => Promise<T>): Promise<T> {
    const graph = SpannerStore.open(omniGraphConfig(database));
    try {
      return await fn(graph);
    } finally {
      await graph.close();
    }
  }

  const countNodes = (name: string) => read(async (graph) => (await graph.getNodesByName(name)).length);

  const callsIntoTarget = () => read(async (graph) => {
    const target = (await graph.getNodesByName('target')).find((n) => n.kind === 'function')!;
    return (await graph.getEdgesForNodes([target.id], 'incoming')).filter((e) => e.kind === 'calls').length;
  });

  /** The next push dies like a killed process: its job is never marked FAILED. */
  function dieWithoutRecord(): void {
    vi.spyOn(JobLedger.prototype, 'fail').mockResolvedValueOnce(false);
  }

  /** `insertEdges` restores the calls from unchanged files, which the push has
   *  just deleted together with the old copy of the changed file. */
  function loseConnectionBeforeRestore(): void {
    vi.spyOn(SpannerStore.prototype, 'insertEdges').mockRejectedValueOnce(new Error('connection lost'));
  }

  it('a retry after a failed run restores the calls from unchanged files', async () => {
    const cg = await indexed(dir);
    await cg.pushToSpanner();
    expect(await callsIntoTarget()).toBe(1);

    fs.appendFileSync(path.join(dir, 'a.ts'), '// edited\n');
    await cg.sync();
    loseConnectionBeforeRestore();
    await expect(cg.pushToSpanner()).rejects.toThrow('connection lost');

    await cg.pushToSpanner();
    expect(await callsIntoTarget()).toBe(1);
  }, 120_000);

  it('two crashes in a row do not lose the list of files to repair', async () => {
    const cg = await indexed(dir);
    await cg.pushToSpanner();

    fs.appendFileSync(path.join(dir, 'a.ts'), '// edited\n');
    await cg.sync();
    dieWithoutRecord();
    loseConnectionBeforeRestore();
    await expect(cg.pushToSpanner()).rejects.toThrow('connection lost');

    // The second run takes over and dies before it repairs anything.
    await sleep(TTL_MS + 1_500);
    dieWithoutRecord();
    vi.spyOn(SpannerStore.prototype, 'casMetadata').mockRejectedValueOnce(new Error('killed'));
    await expect(cg.pushToSpanner()).rejects.toThrow('killed');

    await sleep(TTL_MS + 1_500);
    await cg.pushToSpanner();
    expect(await callsIntoTarget()).toBe(1);
  }, 120_000);

  it('removes what a failed run uploaded for a file that this checkout lacks', async () => {
    const cg = await indexed(dir);
    await cg.pushToSpanner();

    // The failed run uploads the symbols of extra.ts, but not its row in
    // `files`, so the next run cannot see from the inventory that they exist.
    fs.writeFileSync(path.join(dir, 'extra.ts'), 'export function leftover(): void {}\n');
    await cg.sync();
    type Internals = {
      batchWrite(groups: object[]): Promise<void>;
      groupTargets: WeakMap<object, Array<{ table: string }>>;
    };
    const proto = SpannerStore.prototype as unknown as Internals;
    const batchWrite = proto.batchWrite;
    const spy = vi.spyOn(proto, 'batchWrite').mockImplementation(async function (this: Internals, groups) {
      if (groups[0] && this.groupTargets.get(groups[0])?.[0]?.table === 'files') throw new Error('connection lost');
      return batchWrite.call(this, groups);
    });
    await expect(cg.pushToSpanner()).rejects.toThrow('connection lost');
    spy.mockRestore();
    expect(await countNodes('leftover')).toBe(1);

    fs.rmSync(path.join(dir, 'extra.ts'));
    await cg.sync();
    await cg.pushToSpanner();
    expect(await countNodes('leftover')).toBe(0);
  }, 120_000);

  it('refuses to put an older commit over one that landed during the ancestor check', async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf-8' }).trim();
    git(dir, 'init', '-q');
    git(dir, 'add', 'a.ts', 'b.ts');
    git(dir, 'commit', '-qm', 'one');
    const older = await indexed(dir);
    await older.pushToSpanner();

    fs.appendFileSync(path.join(dir, 'a.ts'), '// two\n');
    git(dir, 'commit', '-qam', 'two');
    await older.sync();

    const newerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-retry-newer-'));
    try {
      git(os.tmpdir(), 'clone', '-q', dir, newerDir);
      fs.appendFileSync(path.join(newerDir, 'a.ts'), 'export function added(): void {}\n');
      git(newerDir, 'commit', '-qam', 'three');
      const newer = await indexed(newerDir);

      // The run at commit two has passed its ancestor check against commit one
      // when the whole run at commit three happens.
      const claim = JobLedger.prototype.claim;
      vi.spyOn(JobLedger.prototype, 'claim').mockImplementationOnce(async function (this: JobLedger, opts) {
        await newer.pushToSpanner();
        return claim.call(this, opts);
      });
      const outcome = await older.pushToSpanner().then(() => 'published', (e: Error) => e.message);

      expect(await registry.getRepoHeadSha(repoId)).toBe(git(newerDir, 'rev-parse', 'HEAD'));
      expect(await countNodes('added')).toBe(1);
      expect(outcome).toMatch(/just finished/);
    } finally {
      fs.rmSync(newerDir, { recursive: true, force: true });
    }
  }, 120_000);
});
