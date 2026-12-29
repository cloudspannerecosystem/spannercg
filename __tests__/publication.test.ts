/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { expect, it, vi } from 'vitest';
import { JobLedger, newJobId } from '../src/registry/job-ledger';
import { RegistryStore } from '../src/registry/registry-store';

const handle = { repoId: 'org/repo', jobId: 'job', epoch: 2, ttlMs: 10000 };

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
    const receipts = Array.from({ length: 100 }, (_, i) => ({ path: String(i), fingerprint: 'a', defs: [], refs: [] }));
    await store.pushFileBundles(repo, [...receipts, { ...receipts[0]!, path: 'file' }], [], keys);
    expect((await store.getRegistryFiles(repo)).size).toBe(101);
    expect(await store.getExistingSymbolKeys(repo, ['file'])).toEqual({ defKeys: new Map(), refKeys: new Map() });
    expect(await ledger.commitPoint(h, { targetSha: 'a', artifactCarried: true })).toBe(true);
    expect(await ledger.commitPoint(h, { targetSha: 'forged', artifactCarried: false })).toBe(false);
    expect(await store.interruptedGraphFiles(repo)).toEqual([]);
    expect(await store.getRepo(repo)).toMatchObject({ head_sha: 'a', artifact_policy: 'required', active_job_id: null });
    expect((await store.getJobEvents(repo, h.jobId)).map(e => [Number(e.seq), e.to_state])).toEqual([
      [1, 'PENDING'], [2, 'PENDING'], [3, 'PUSH_GRAPH'], [4, 'PUSH_REGISTRY'], [5, 'DONE'],
    ]);
  } finally {
    await store.close();
  }
}, 30000);
