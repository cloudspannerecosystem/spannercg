/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { beforeAll, expect, it } from 'vitest';
import { HeartbeatRunner, newJobId, type JobHandle } from '../src/registry/job-ledger';
import { PgJobLedger } from '../src/registry/postgres-job-ledger';
import { quotePgIdent } from '../src/db/pg-config';
import { __setAfterCommitHookForTests } from '../src/db/postgres-client';
import { describePg, openTestRegistry, requirePg } from './helpers/pg-test-env';

beforeAll(async () => {
  await requirePg();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const handleOf = (c: unknown): JobHandle => (c as { handle: JobHandle }).handle;

describePg('job ledger against PostgreSQL', () => {
  it('claim, exclusion, adoption, takeover+heal, fencing, commit point, artifact policy', async () => {
    const { store, schema, cleanup } = await openTestRegistry();
    const TTL = 5_000;
    const ledger = new PgJobLedger(store, TTL);
    const REPO = 'square/okhttp';
    const T = (t: string) => `${quotePgIdent(schema)}.${quotePgIdent(t)}`;
    try {
      await store.ensureRepo(REPO, { graphDatabase: 'cg_okhttp' });

      const id1 = newJobId();
      const c1 = await ledger.claim({ repoId: REPO, jobId: id1, kind: 'index', targetSha: 'sha-1', artifactCarried: true });
      expect(c1.claimed).toBe(true);
      const h1 = handleOf(c1);
      expect(h1.epoch).toBe(1);

      expect(await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'index', targetSha: 'sha-1', artifactCarried: true }))
        .toEqual({ claimed: false, reason: 'writer-active' });

      const c3 = await ledger.claim({ repoId: REPO, jobId: id1, kind: 'index', targetSha: 'sha-1', artifactCarried: true });
      expect(c3.claimed && c3.adopted).toBe(true);

      expect(await ledger.persistPlannedFiles(h1, ['x.ts', 'y.ts'])).toBe(true);
      expect(await ledger.transition(h1, 'PENDING', 'PUSH_GRAPH', 'planned 2')).toBe(true);

      await sleep(TTL + 1_500);
      const c4 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'index', targetSha: 'sha-2', artifactCarried: true });
      expect(c4.claimed).toBe(true);
      const h2 = handleOf(c4);
      expect(h2.epoch).toBe(2);
      expect((c4 as { plannedHeal: string[] }).plannedHeal.sort()).toEqual(['x.ts', 'y.ts']);

      // The zombie self-fences on every predicated write.
      expect(await ledger.heartbeat(h1)).toBe(false);
      expect(await ledger.transition(h1, 'PUSH_GRAPH', 'PUSH_REGISTRY')).toBe(false);
      expect(await ledger.commitPoint(h1, { targetSha: 'sha-1', artifactCarried: true })).toBe(false);
      expect(await ledger.persistPlannedFiles(h1, ['z.ts'])).toBe(false);

      expect(await ledger.transition(h2, 'PENDING', 'PUSH_GRAPH')).toBe(true);
      expect(await ledger.transition(h2, 'PUSH_GRAPH', 'PUSH_REGISTRY')).toBe(true);
      expect(await ledger.commitPoint(h2, { targetSha: 'sha-2', artifactCarried: true })).toBe(true);
      const repo = (await store.getRepo(REPO))!;
      expect(repo.head_sha).toBe('sha-2');
      expect(repo.artifact_policy).toBe('required');
      expect(repo.active_job_id).toBeNull();
      expect(typeof repo.writer_epoch).toBe('number');
      expect(typeof repo.updated_at).toBe('string');

      expect(await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'index', targetSha: 'sha-3', artifactCarried: false }))
        .toEqual({ claimed: false, reason: 'artifact-required' });

      const c6 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'sync', targetSha: 'sha-3', artifactCarried: true });
      expect(c6.claimed).toBe(true);
      const h3 = handleOf(c6);
      expect(await ledger.fail(h3, { stage: 'PUSH_GRAPH', message: 'boom\nstack...', logUri: 'file:///tmp/x.log' })).toBe(true);
      const jobs = await store.listRecentJobs(REPO, 10);
      const failed = jobs.find((j) => j.job_id === h3.jobId)!;
      expect(failed.state).toBe('FAILED');
      expect(failed.error_stage).toBe('PUSH_GRAPH');
      expect(failed.error_message).toContain('boom');
      expect(jobs.find((j) => j.job_id === h1.jobId)!.state).toBe('ABANDONED');

      const c7 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'sync', targetSha: 'sha-3', artifactCarried: true });
      expect(c7.claimed).toBe(true); // FAILED never blocks
      const h4 = handleOf(c7);
      const runner = new HeartbeatRunner(ledger, h4);
      runner.start();
      await sleep(1_600);
      expect(await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'sync', targetSha: 'sha-3', artifactCarried: true }))
        .toEqual({ claimed: false, reason: 'writer-active' });
      expect(() => runner.assertLive()).not.toThrow();
      runner.stop();
      expect(await ledger.fail(h4, { stage: 'PUSH_GRAPH', message: 'cleanup' })).toBe(true);

      // Event timeline is contiguous and ordered.
      const ev = await store.getJobEvents(REPO, h2.jobId);
      expect(ev.map((e) => e.seq)).toEqual(ev.map((_, i) => i + 1));
      expect(ev.map((e) => e.to_state)).toEqual(['PENDING', 'PUSH_GRAPH', 'PUSH_REGISTRY', 'DONE']);

      // fastForwardEpoch raises both fences together and updates the handle.
      const c9 = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'sync', targetSha: 'sha-4', artifactCarried: true });
      const h5 = handleOf(c9);
      expect(await ledger.fastForwardEpoch(h5, h5.epoch + 10)).toBe(true);
      expect((await store.getRepo(REPO))!.writer_epoch).toBe(h5.epoch);
      expect(await ledger.heartbeat(h5)).toBe(true);
      void T;
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('N parallel claims on one repo: exactly one winner, the rest writer-active', async () => {
    const { store, cleanup } = await openTestRegistry({ max: 20 });
    const ledger = new PgJobLedger(store, 60_000);
    try {
      await store.ensureRepo('r/par', { graphDatabase: 'cg_par' });
      const results = await Promise.all(Array.from({ length: 30 }, () =>
        ledger.claim({ repoId: 'r/par', jobId: newJobId(), kind: 'index', targetSha: 's', artifactCarried: false })));
      expect(results.filter((r) => r.claimed)).toHaveLength(1);
      expect(results.filter((r) => !r.claimed && r.reason === 'writer-active')).toHaveLength(29);
      expect((await store.getRepo('r/par'))!.writer_epoch).toBe(1);
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('claim of an unregistered repo throws; ensureRepo never clobbers coordination state', async () => {
    const { store, cleanup } = await openTestRegistry();
    const ledger = new PgJobLedger(store, 60_000);
    try {
      await expect(ledger.claim({ repoId: 'nope', jobId: newJobId(), kind: 'index', targetSha: null, artifactCarried: false }))
        .rejects.toThrow(/not registered/);
      await store.ensureRepo('a/b', { graphDatabase: 'cg_a' });
      const c = await ledger.claim({ repoId: 'a/b', jobId: newJobId(), kind: 'index', targetSha: 's', artifactCarried: false });
      await store.ensureRepo('a/b', { graphDatabase: 'cg_a2' });
      const row = (await store.getRepo('a/b'))!;
      expect(row.graph_database).toBe('cg_a2');
      expect(row.writer_epoch).toBe(1);
      expect(row.active_job_id).toBe(handleOf(c).jobId);
    } finally {
      await cleanup();
    }
  });

  it('a lost COMMIT ack never reports a landed write as fenced (fault injection)', async () => {
    const { store, cleanup } = await openTestRegistry();
    const ledger = new PgJobLedger(store, 60_000);
    const lose = (): void => {
      let fired = false;
      __setAfterCommitHookForTests(async () => {
        if (fired) return;
        fired = true;
        throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' });
      });
    };
    try {
      await store.ensureRepo('f/x', { graphDatabase: 'cg_fx' });
      // claim: ack lost after commit -> re-run adopts its own claim.
      const id = newJobId();
      lose();
      const c = await ledger.claim({ repoId: 'f/x', jobId: id, kind: 'index', targetSha: 's', artifactCarried: false });
      expect(c.claimed).toBe(true);
      const h = handleOf(c);
      expect(h.epoch).toBe(1);
      expect((await store.getRepo('f/x'))!.writer_epoch).toBe(1);

      // transition: committed, ack lost -> true, not false.
      lose();
      expect(await ledger.transition(h, 'PENDING', 'PUSH_GRAPH')).toBe(true);
      lose();
      expect(await ledger.transition(h, 'PUSH_GRAPH', 'PUSH_REGISTRY')).toBe(true);
      expect((await store.listRecentJobs('f/x'))[0]!.state).toBe('PUSH_REGISTRY');
      // exactly one event per transition (the re-read did not duplicate it)
      expect((await store.getJobEvents('f/x', h.jobId)).map((e) => e.to_state))
        .toEqual(['PENDING', 'PUSH_GRAPH', 'PUSH_REGISTRY']);

      lose();
      expect(await ledger.commitPoint(h, { targetSha: 'sha-9', artifactCarried: false })).toBe(true);
      const row = (await store.getRepo('f/x'))!;
      expect(row.head_sha).toBe('sha-9');
      expect(row.active_job_id).toBeNull();

      // A genuinely fenced writer still gets false after an ack loss.
      const c2 = await ledger.claim({ repoId: 'f/x', jobId: newJobId(), kind: 'sync', targetSha: 's2', artifactCarried: false });
      lose();
      expect(await ledger.fail(handleOf(c2), { stage: 'PUSH_GRAPH', message: 'x' })).toBe(true);
      lose();
      expect(await ledger.fail(h, { stage: 'PUSH_GRAPH', message: 'zombie' })).toBe(false);
    } finally {
      __setAfterCommitHookForTests(null);
      await cleanup();
    }
  }, 60_000);
});
