/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Seeded concurrency soak for the PostgreSQL job ledger: several agents race
 * to claim one repo, stall past the TTL (becoming zombies), and keep writing.
 * Whatever the interleaving, the ledger invariants must hold. A failing seed
 * is reproducible: SPANNERCG_PG_CHAOS_SEEDS=1 SPANNERCG_PG_CHAOS_SEED_BASE=<n>.
 */

import { beforeAll, expect, it } from 'vitest';
import { newJobId, type JobHandle } from '../src/registry/job-ledger';
import { PgJobLedger } from '../src/registry/postgres-job-ledger';
import { describePg, openTestRegistry, requirePg } from './helpers/pg-test-env';

beforeAll(async () => {
  await requirePg();
});

const SEEDS = Math.max(1, Number(process.env.SPANNERCG_PG_CHAOS_SEEDS ?? 5));
const SEED_BASE = Number(process.env.SPANNERCG_PG_CHAOS_SEED_BASE ?? 1);
const TTL = 400;
const TERMINAL = ['DONE', 'FAILED', 'ABANDONED'];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describePg('job ledger chaos soak against PostgreSQL', () => {
  for (let k = 0; k < SEEDS; k++) {
    const seed = SEED_BASE + k;
    it(`seed ${seed}: invariants hold under racing claims, stalls and zombies`, async () => {
      const { store, cleanup } = await openTestRegistry({ max: 12 });
      const ledger = new PgJobLedger(store, TTL);
      const REPO = 'chaos/repo';
      const rng = mulberry32(seed);
      const doneEpochs: number[] = [];
      try {
        await store.ensureRepo(REPO, { graphDatabase: 'cg_chaos' });

        const agent = async (): Promise<void> => {
          let handle: JobHandle | null = null;
          let state = 'PENDING';
          for (let step = 0; step < 14; step++) {
            await sleep(Math.floor(rng() * 40));
            if (!handle) {
              const c = await ledger.claim({ repoId: REPO, jobId: newJobId(), kind: 'index', targetSha: `s${step}`, artifactCarried: false });
              if (c.claimed) { handle = c.handle; state = 'PENDING'; }
              continue;
            }
            const r = rng();
            if (r < 0.2) {
              await sleep(TTL + 150 + Math.floor(rng() * 200)); // stall: become a zombie candidate
            } else if (r < 0.5) {
              if (!(await ledger.heartbeat(handle))) handle = null;
            } else if (r < 0.8) {
              const next = state === 'PENDING' ? 'PUSH_GRAPH' : state === 'PUSH_GRAPH' ? 'PUSH_REGISTRY' : null;
              if (next) {
                if (await ledger.transition(handle, state, next)) state = next; else handle = null;
              }
            } else if (r < 0.92 && state === 'PUSH_REGISTRY') {
              if (await ledger.commitPoint(handle, { targetSha: `done-${handle.epoch}`, artifactCarried: false })) {
                doneEpochs.push(handle.epoch);
              }
              handle = null;
            } else {
              await ledger.fail(handle, { stage: state, message: 'chaos' });
              handle = null;
            }
          }
        };
        await Promise.all(Array.from({ length: 5 }, () => agent()));

        // ---- invariants -------------------------------------------------
        const repo = (await store.getRepo(REPO))!;
        const jobs = await store.listRecentJobs(REPO, 1000);
        const epochs = jobs.map((j) => Number(j.epoch));
        expect(new Set(epochs).size).toBe(epochs.length); // one job per epoch
        expect(repo.writer_epoch).toBe(epochs.length ? Math.max(...epochs) : 0);

        const live = jobs.filter((j) => !TERMINAL.includes(j.state));
        expect(live.length).toBeLessThanOrEqual(1);
        if (live.length === 1) expect(repo.active_job_id).toBe(live[0]!.job_id);
        else expect(repo.active_job_id).toBeNull();

        for (const j of jobs) {
          const ev = await store.getJobEvents(REPO, j.job_id);
          expect(ev.map((e) => e.seq)).toEqual(ev.map((_, i) => i + 1));
          const firstTerminal = ev.findIndex((e) => TERMINAL.includes(e.to_state));
          if (firstTerminal >= 0) expect(ev).toHaveLength(firstTerminal + 1); // nothing after a terminal state
          if (j.state === 'DONE') expect(ev[ev.length - 1]!.from_state).toBe('PUSH_REGISTRY');
        }
        // every commit the agents saw succeed is a DONE job, and vice versa
        const done = jobs.filter((j) => j.state === 'DONE').map((j) => Number(j.epoch)).sort((a, b) => a - b);
        expect(done).toEqual([...doneEpochs].sort((a, b) => a - b));
      } finally {
        await cleanup();
      }
    }, 120_000);
  }
});
