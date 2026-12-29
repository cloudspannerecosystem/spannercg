/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SpannerStore } from '../src/db/spanner-store';
import { JobLedger, newJobId } from '../src/registry/job-ledger';
import { RegistryStore } from '../src/registry/registry-store';

const handle = { repoId: 'org/repo', jobId: 'job', epoch: 2, ttlMs: 10000 };

it.each([
  [2, 0, true], [2, 1000, true], [2, 1001, false], [3, 1, false],
] as const)('claims epoch 2 with a plan for epoch %i and %i files', async (epoch, count, planned) => {
  const txn = {
    run: async () => [[{ writer_epoch: 1, active_job_id: null }]],
    commit: vi.fn(), insert: vi.fn(), upsert: vi.fn(), update: vi.fn(),
  };
  const ledger = new JobLedger({
    runTransaction: (fn: (t: typeof txn) => Promise<unknown>) => fn(txn),
  } as unknown as RegistryStore);
  const paths = Array.from({ length: count }, (_, i) => String(i));
  const result = await ledger.claim({
    repoId: handle.repoId, jobId: handle.jobId, kind: 'sync', targetSha: 'sha', artifactCarried: false,
    plan: { epoch, paths },
  });
  expect(result).toMatchObject({ claimed: true, adopted: false, planned });
  expect(txn.commit).toHaveBeenCalledTimes(1);
  expect(txn.insert).toHaveBeenCalledWith('index_jobs', expect.objectContaining({ state: planned ? 'PUSH_GRAPH' : 'PENDING' }));
  expect(txn.insert.mock.calls.slice(1).map(([, e]) => e.to_state)).toEqual(planned ? ['PENDING', 'PUSH_GRAPH'] : ['PENDING']);
  expect(txn.upsert.mock.calls.flatMap(([, rows]) => rows.map((r: { file_path: string }) => r.file_path)))
    .toEqual(planned ? paths : []);
});

it.each([0, 1, 2000, 2001])('activates only the final transaction for a %i-file plan', async count => {
  const paths = Array.from({ length: count }, (_, i) => String(i));
  const row = { state: 'PENDING', epoch: 2, writer_epoch: 2, next_seq: 4 };
  const txn = {
    run: vi.fn(async () => [[row]]), commit: vi.fn(), upsert: vi.fn(), update: vi.fn(), insert: vi.fn(),
  };
  const ledger = new JobLedger({
    runTransaction: (fn: (t: typeof txn) => Promise<boolean>) => fn(txn),
  } as unknown as RegistryStore);
  expect(await ledger.persistPlannedFiles(handle, paths, true)).toBe(true);
  expect(txn.run).toHaveBeenCalledTimes(Math.max(1, Math.ceil(count / 2000)));
  expect(txn.commit).toHaveBeenCalledTimes(txn.run.mock.calls.length);
  expect(txn.upsert.mock.calls.flatMap(([, files]) => files.map((r: { seq: number }) => r.seq)))
    .toEqual(paths.map(Number));
  expect(txn.insert).toHaveBeenCalledTimes(1);
  expect(txn.insert).toHaveBeenCalledWith('job_events',
    expect.objectContaining({ seq: 4, from_state: 'PENDING', to_state: 'PUSH_GRAPH', detail: 'planned ' + count }));
  expect(txn.insert.mock.invocationCallOrder[0]).toBeGreaterThan(txn.run.mock.invocationCallOrder.at(-1)!);
  expect(txn.insert.mock.invocationCallOrder[0]).toBeLessThan(txn.commit.mock.invocationCallOrder.at(-1)!);
});

it('commits receipts, both events and the new head together only from the active graph stage', async () => {
  const row = { state: 'PENDING', epoch: 2, writer_epoch: 2, next_seq: 3, artifact_policy: 'optional' };
  const txn = {
    run: vi.fn(async () => [[row]]), commit: vi.fn(), rollback: vi.fn(),
    upsert: vi.fn(), deleteRows: vi.fn(), update: vi.fn(), insert: vi.fn(),
  };
  const ledger = new JobLedger({
    runTransaction: (fn: (t: typeof txn) => Promise<boolean>) => fn(txn),
  } as unknown as RegistryStore);
  const commit = () => ledger.commitPoint(handle, {
    targetSha: 'sha', artifactCarried: true, receipts: { upserts: new Map([['a', 'fp']]), removed: ['b'] },
  });
  expect(await commit()).toBe(false);
  row.state = 'PUSH_GRAPH';
  row.writer_epoch++;
  expect(await commit()).toBe(false);
  row.writer_epoch--;
  expect(await commit()).toBe(true);
  expect(txn.rollback).toHaveBeenCalledTimes(2);
  expect(txn.commit).toHaveBeenCalledTimes(1);
  expect(txn.upsert.mock.calls).toEqual([['registry_files', [{ repo_id: handle.repoId, file_path: 'a', fingerprint: 'fp' }]]]);
  expect(txn.deleteRows.mock.calls).toEqual([['registry_files', [[handle.repoId, 'b']]]]);
  expect(txn.insert.mock.calls.map(([, e]) => [e.seq, e.from_state, e.to_state])).toEqual([
    [3, 'PUSH_GRAPH', 'PUSH_REGISTRY'], [4, 'PUSH_REGISTRY', 'DONE'],
  ]);
  expect(txn.update).toHaveBeenCalledWith('repos', expect.objectContaining({
    active_job_id: null, head_sha: 'sha', artifact_policy: 'required',
  }));
});

const local = /^127\.0\.0\.1:\d+$/.test(process.env.SPANNER_EMULATOR_HOST ?? '');
it.runIf(local && !!process.env.SPANNERCG_SPANNER_TEST_INSTANCE)('preserves events, SCIP keys and policy on a claimed publication', async () => {
  const store = await RegistryStore.create({
    backend: 'cloud', instance: process.env.SPANNERCG_SPANNER_TEST_INSTANCE!,
    gcpProjectId: process.env.SPANNERCG_SPANNER_TEST_PROJECT, database: 'ledger-' + Date.now(),
  });
  const repo = handle.repoId;
  try {
    await store.ensureRepo(repo, { graphDatabase: 'graph' });
    const ledger = new JobLedger(store);
    const claim = async () => {
      const result = await ledger.claim({ repoId: repo, jobId: newJobId(), kind: 'index', targetSha: 'a', artifactCarried: true });
      if (!result.claimed) throw new Error(result.reason);
      return result.handle;
    };
    for (const path of ['gone', 'other']) {
      const failed = await claim();
      await ledger.persistPlannedFiles(failed, [path], true);
      await ledger.fail(failed, { stage: 'PUSH_GRAPH', message: 'interrupted' });
    }
    const h = await claim();
    expect((await store.interruptedGraphFiles(repo)).sort()).toEqual(['gone', 'other']);
    expect(await ledger.fastForwardEpoch(h, 7)).toBe(true);
    expect(await ledger.persistPlannedFiles(h, ['file'], true)).toBe(true);
    expect(await ledger.persistPlannedFiles(h, ['forged'], true)).toBe(false);
    expect(await ledger.transition(h, 'PUSH_GRAPH', 'PUSH_REGISTRY')).toBe(true);
    const symbol = { symbolHash: Buffer.alloc(32, 1), symbolNorm: 'sym', nodeId: 'n' };
    await store.pushFileBundles(repo, [{
      path: 'file', fingerprint: 'abc', defs: [{ ...symbol, symbolFull: 'sym', kind: null }],
      refs: [{ ...symbol, edgeKind: 'calls', firstLine: 1, occCount: 1 }],
    }], [], await store.getExistingSymbolKeys(repo, ['file']));
    const keys = await store.getExistingSymbolKeys(repo, ['file']);
    expect(keys.defKeys.get('file')).toEqual([symbol.symbolHash]);
    expect(keys.refKeys.get('file')).toEqual([{ hash: symbol.symbolHash, edgeKind: 'calls' }]);
    const seeds = Array.from({ length: 100 }, (_, i) => ({ path: String(i), fingerprint: 'a', defs: [], refs: [] }));
    await store.pushFileBundles(repo, [...seeds, { ...seeds[0]!, path: 'file' }], [], keys);
    expect((await store.getRegistryFiles(repo)).size).toBe(101);
    expect(await store.getExistingSymbolKeys(repo, ['file'])).toEqual({ defKeys: new Map(), refKeys: new Map() });
    expect(await ledger.commitPoint(h, { targetSha: 'a', artifactCarried: true })).toBe(true);
    expect(await ledger.commitPoint(h, { targetSha: 'forged', artifactCarried: false })).toBe(false);
    expect(await store.interruptedGraphFiles(repo)).toEqual([]);
    expect(await store.getRepo(repo)).toMatchObject({ head_sha: 'a', artifact_policy: 'required', active_job_id: null });
    expect((await store.getJobEvents(repo, h.jobId)).map(e => [Number(e.seq), e.to_state])).toEqual([
      [1, 'PENDING'], [2, 'PENDING'], [3, 'PUSH_GRAPH'], [4, 'PUSH_REGISTRY'], [5, 'DONE'],
    ]);

    const opts = { repoId: repo, jobId: newJobId(), kind: 'index' as const, targetSha: 'b', artifactCarried: true,
      plan: { epoch: h.epoch + 1, paths: ['file', 'new'] } };
    const result = await ledger.claim(opts);
    if (!result.claimed || !result.planned) throw new Error('expected an atomic plan');
    const next = result.handle;
    const retry = await ledger.claim(opts);
    expect(retry).toMatchObject({ claimed: true, adopted: true });
    expect(retry.claimed && retry.planned).toBeFalsy();
    expect(await ledger.persistPlannedFiles(next, ['forged'], true)).toBe(false);
    const receipts = { upserts: new Map([['new', 'abc']]), removed: ['file'] };
    expect(await ledger.commitPoint(h, { targetSha: 'stale', artifactCarried: true, receipts })).toBe(false);
    expect((await store.getRegistryFiles(repo)).has('new')).toBe(false);
    expect(await ledger.commitPoint(next, { targetSha: 'b', artifactCarried: true, receipts })).toBe(true);
    expect(await store.getRegistryFiles(repo, ['file', 'new'])).toEqual(new Map([['new', 'abc']]));
    expect((await store.getJobEvents(repo, next.jobId)).map(e => e.to_state))
      .toEqual(['PENDING', 'PUSH_GRAPH', 'PUSH_REGISTRY', 'DONE']);

    const abandoned = await ledger.claim({ ...opts, jobId: newJobId(), plan: { epoch: next.epoch + 1, paths: ['recover'] } });
    if (!abandoned.claimed || !abandoned.planned) throw new Error('expected a durable recovery plan');
    const takeover = await new JobLedger(store, 0).claim({
      ...opts, jobId: newJobId(), plan: { epoch: next.epoch + 2, paths: ['unsafe'] },
    });
    expect(takeover).toMatchObject({ claimed: true, planned: false, plannedHeal: ['recover'] });
    expect(await ledger.commitPoint(abandoned.handle, { targetSha: 'stale', artifactCarried: true, receipts })).toBe(false);
  } finally {
    await store.close();
  }
}, 30000);

it.runIf(local && !!process.env.SPANNERCG_SPANNER_TEST_INSTANCE)('recovers sealed Git updates interrupted before and after the graph commit', async () => {
  const { CodeGraph } = await import('../src');
  const cfg = { backend: 'cloud' as const, instance: process.env.SPANNERCG_SPANNER_TEST_INSTANCE!,
    gcpProjectId: process.env.SPANNERCG_SPANNER_TEST_PROJECT };
  const id = Date.now().toString(36), repoId = handle.repoId, file = 'a.ts';
  const database = 'shared:pool-' + id, catalog = 'catalog-' + id;
  const graph = await SpannerStore.create({ ...cfg, database, repoId });
  const registry = await RegistryStore.create({ ...cfg, database: catalog });
  const root = mkdtempSync(join(tmpdir(), 'cg-publish-'));
  const git = (...args: string[]) => execFileSync('git',
    ['-C', root, '-c', 'user.name=test', '-c', 'user.email=t@example.org', ...args], { encoding: 'utf8' }).trim();
  const commit = (name: string, source = `export function ${name}() {}\n`) => {
    writeFileSync(join(root, file), source);
    git('add', file);
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  let writer: ReturnType<typeof CodeGraph.initSync> | undefined;
  try {
    vi.stubEnv('SPANNERCG_SPANNER_BACKEND', cfg.backend);
    vi.stubEnv('SPANNERCG_SPANNER_INSTANCE', cfg.instance);
    vi.stubEnv('SPANNERCG_SPANNER_PROJECT', cfg.gcpProjectId);
    vi.stubEnv('SPANNERCG_SPANNER_DATABASE', database);
    vi.stubEnv('SPANNERCG_REGISTRY_DATABASE', catalog);
    vi.stubEnv('SPANNERCG_REGISTRY_REPO_ID', repoId);
    vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
    vi.stubEnv('SPANNERCG_POSITION_MAPS', '1');
    git('init', '-q');
    const first = commit('first');
    writer = CodeGraph.initSync(root);
    const push = () => writer!.pushToSpanner({ storeSource: true });
    expect((await writer.indexAll({ git: { revision: first } })).success).toBe(true);
    await push();

    const second = commit('second');
    await writer.sync({ git: { revision: second } });
    const cas = SpannerStore.prototype.casMetadata;
    const fence = vi.spyOn(SpannerStore.prototype, 'casMetadata').mockImplementationOnce(async function(this: SpannerStore, ...args) {
      await graph.setMetadata('push_manifest_job', 'foreign');
      return cas.call(this, ...args);
    });
    await expect(push()).rejects.toThrow(/Graph checkpoint changed/);
    expect(fence.mock.calls[0]?.[4]?.apply).toBeTypeOf('function');
    expect(await graph.getMetadata('push_manifest_job')).toBe('foreign');
    expect(await graph.getMetadata('writer_epoch:' + repoId)).toBe('1');
    expect(await graph.getNodesByName('first')).toHaveLength(1);
    expect(await graph.getNodesByName('second')).toHaveLength(0);
    expect((await graph.getFileContents([file])).get(file)).toContain('first');
    expect(await registry.getRepo(repoId)).toMatchObject({ head_sha: first, active_job_id: null });
    const inventory = vi.spyOn(SpannerStore.prototype, 'getAllFiles');
    await push();
    expect(inventory).toHaveBeenCalledOnce();
    expect(await graph.getNodesByName('second')).toHaveLength(1);

    const third = commit('third');
    await writer.sync({ git: { revision: third } });
    vi.spyOn(JobLedger.prototype, 'commitPoint').mockRejectedValueOnce(Error('lost registry commit'));
    await expect(push()).rejects.toThrow('lost registry commit');
    expect(fence.mock.calls.at(-1)?.[4]?.apply).toBeTypeOf('function');
    expect(await graph.getMetadata('indexed_commit_sha')).toBe(third);
    expect((await graph.getFileContents([file])).get(file)).toContain('third');
    expect(await registry.getRepo(repoId)).toMatchObject({ head_sha: second, active_job_id: null });
    await push();
    expect(inventory).toHaveBeenCalledTimes(2);
    expect(await registry.getRepo(repoId)).toMatchObject({ head_sha: third, active_job_id: null });
    expect(await graph.getNodesByName('third')).toHaveLength(1);

    // Even a no-op must advance the graph marker under the exact old
    // epoch. A newer fence with an unchanged job must reject the stamp.
    const priorJob = await graph.getMetadata('push_manifest_job');
    await graph.setMetadata('writer_epoch:' + repoId, '999');
    await expect(push()).rejects.toThrow(/Graph checkpoint changed/);
    expect(await graph.getMetadata('push_manifest_job')).toBe(priorJob);
    expect(await graph.getMetadata('writer_epoch:' + repoId)).toBe('999');
    await push();
    expect(await graph.getMetadata('writer_epoch:' + repoId)).toBe('1000');
    const noop = await push();
    expect(noop.filesPushed).toBe(0);
    expect(fence.mock.calls.at(-1)?.[4]?.entries.indexed_commit_sha).toBe(third);
    expect(await graph.getMetadata('writer_epoch:' + repoId)).toBe('1001');

    // Parallel first batches must acquire the same fence exactly once.
    vi.stubEnv('SPANNERCG_BATCHWRITE_CONCURRENCY', '2');
    vi.stubEnv('SPANNERCG_BATCHWRITE_MAX_BYTES', '4096');
    const large = commit('parallel', Array.from({length: 40}, (_, i) => `export function f${i}() {}`).join('\n'));
    await writer.sync({git: {revision: large}});
    fence.mockClear();
    expect((await push()).patch!.groups).toBeGreaterThan(2);
    expect(fence).toHaveBeenCalledOnce();
    expect(await graph.getNodesByName('f39')).toHaveLength(1);
    expect(await registry.getRepo(repoId)).toMatchObject({head_sha: large, active_job_id: null});
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    writer?.close();
    await Promise.all([graph.close(), registry.close()]);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
