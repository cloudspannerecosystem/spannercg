/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { expect, it, vi } from 'vitest';
import { JobLedger } from '../src/registry/job-ledger';
import type { RegistryStore } from '../src/registry/registry-store';

it('binds both repository keys and refuses a superseded plan or heartbeat', async () => {
  const txn = {
    run: vi.fn(async (_query: { sql: string; params: object }) =>
      [[{ state: 'PENDING', epoch: 1, writer_epoch: 2 }]]),
    end: vi.fn(), commit: vi.fn(), update: vi.fn(), upsert: vi.fn(),
  };
  const ledger = new JobLedger({
    runTransaction: (fn: (t: typeof txn) => Promise<boolean>) => fn(txn),
  } as unknown as RegistryStore);
  const handle = { repoId: 'org/repo', jobId: 'job', epoch: 1, ttlMs: 1000 };
  expect(await ledger.persistPlannedFiles(handle, ['a.ts'])).toBe(false);
  expect(await ledger.heartbeat(handle)).toBe(false);
  expect(txn.end).toHaveBeenCalledTimes(2);
  expect(txn.commit).not.toHaveBeenCalled();
  for (const [{ sql, params }] of txn.run.mock.calls) {
    expect(sql).toContain('j.repo_id = @repo');
    expect(sql).toContain('r.repo_id = @repo');
    expect(params).toEqual({ repo: handle.repoId, job: handle.jobId });
  }
});
