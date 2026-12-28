/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Job ledger on PostgreSQL (`IJobLedger`). Same state machine and decisions as
 * the Spanner `JobLedger` (the pure rules live in ledger-rules.ts); only the
 * transaction shell differs.
 *
 * Fencing: every ledger transaction is READ COMMITTED and starts with
 * `SELECT ... FROM repos WHERE repo_id = $1 FOR UPDATE`. Racing claims queue on
 * that row lock, and the loser re-reads the winner's committed state; a zombie's
 * predicated write queues behind a takeover and then sees a different
 * `writer_epoch` -> fenced (`false`, never an exception).
 *
 * Retry policy: a transaction is retried ONLY when PostgreSQL guarantees it was
 * rolled back (40001, 40P01). After a connection-class failure the outcome of an
 * in-flight COMMIT is unknown, so the ledger re-reads the job row to learn
 * whether its own write landed, and never reports `false` (= fenced) for a write
 * that did land.
 */

import * as os from 'os';
import { isRolledBackPgCode, mapPgError, type PgTxnClient } from '../db/postgres-client';
import { quotePgIdent } from '../db/pg-config';
import { artifactBlocksClaim, classifyActiveJob, isFenced, nextWriterEpoch } from './ledger-rules';
import { DEFAULT_JOB_TTL_MS, type ClaimResult, type JobHandle } from './job-ledger';
import type { PostgresRegistryStore } from './postgres-registry-store';
import type { IJobLedger } from '../storage/registry';

const LIVE_STATES = ['PENDING', 'HYDRATING', 'EXTRACTING', 'RESOLVING', 'PUSH_GRAPH', 'PUSH_REGISTRY'];
const JOB_RETENTION_DAYS = 90;
const MAX_ATTEMPTS = 5;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class PgJobLedger implements IJobLedger {
  constructor(
    private readonly store: PostgresRegistryStore,
    private readonly ttlMs = Math.max(5_000, Number(process.env.SPANNERCG_JOB_TTL_MS ?? DEFAULT_JOB_TTL_MS))
  ) {}

  private t(table: string): string {
    return `${quotePgIdent(this.store.schema)}.${quotePgIdent(table)}`;
  }

  /**
   * Run one ledger transaction with the retry policy above. `landed` is asked
   * after a connection-class failure: it returns the operation's result if the
   * write is already durable, else `undefined` (then the op is re-run, which is
   * safe because it did not land).
   */
  private async run<T>(op: (c: PgTxnClient) => Promise<T>, landed?: () => Promise<T | undefined>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        return await this.store.pool.withTxn(op);
      } catch (err) {
        lastErr = err;
        const e = mapPgError(err);
        if (isRolledBackPgCode(e.sqlstate)) { await sleep(20 * attempt + Math.random() * 30); continue; }
        if (e.connection) {
          await sleep(50 * attempt);
          if (landed) {
            try {
              const done = await landed();
              if (done !== undefined) return done;
            } catch { /* database still unreachable: fall through and re-run */ }
          }
          continue;
        }
        throw e;
      }
    }
    throw mapPgError(lastErr);
  }

  private async nextSeq(c: PgTxnClient, repoId: string, jobId: string): Promise<number> {
    const r = await c.query<{ m: number }>(
      `SELECT COALESCE(MAX(seq), 0) AS m FROM ${this.t('job_events')} WHERE repo_id = $1 AND job_id = $2`,
      [repoId, jobId]
    );
    return Number(r.rows[0]!.m) + 1;
  }

  private async addEvent(
    c: PgTxnClient, repoId: string, jobId: string, from: string | null, to: string, detail: string | null
  ): Promise<void> {
    await c.query(
      `INSERT INTO ${this.t('job_events')} (repo_id, job_id, seq, at_time, from_state, to_state, detail)
       VALUES ($1, $2, $3, clock_timestamp(), $4, $5, $6)`,
      [repoId, jobId, await this.nextSeq(c, repoId, jobId), from, to, detail]
    );
  }

  async claim(opts: {
    repoId: string; jobId: string; kind: 'index' | 'sync'; targetSha: string | null;
    artifactCarried: boolean; artifactUri?: string; corpusHash?: string;
  }): Promise<ClaimResult> {
    const { repoId, jobId, kind, targetSha, artifactCarried, artifactUri, corpusHash } = opts;
    const ttlMs = this.ttlMs;
    const result = await this.run<ClaimResult>(async (c) => {
      const repoRes = await c.query<{
        writer_epoch: number; active_job_id: string | null; artifact_policy: string;
      }>(
        `SELECT writer_epoch, active_job_id, artifact_policy FROM ${this.t('repos')} WHERE repo_id = $1 FOR UPDATE`,
        [repoId]
      );
      const repo = repoRes.rows[0];
      if (!repo) throw new Error(`repo '${repoId}' is not registered (ensureRepo first)`);

      if (artifactBlocksClaim(repo.artifact_policy, artifactCarried)) {
        return { claimed: false, reason: 'artifact-required' };
      }

      let plannedHeal: string[] = [];
      if (repo.active_job_id) {
        const jr = await c.query<{ state: string; epoch: number; age_ms: number | null }>(
          `SELECT state, epoch,
                  (EXTRACT(EPOCH FROM (clock_timestamp() - heartbeat_at)) * 1000)::bigint AS age_ms
           FROM ${this.t('index_jobs')} WHERE repo_id = $1 AND job_id = $2`,
          [repoId, repo.active_job_id]
        );
        const active = jr.rows[0];
        const verdict = classifyActiveJob({
          activeJobId: repo.active_job_id,
          myJobId: jobId,
          active: active ? { state: active.state, ageMs: active.age_ms } : undefined,
          ttlMs,
        });
        if (verdict === 'adopt') {
          return {
            claimed: true, adopted: true, plannedHeal: [],
            handle: { repoId, jobId, epoch: Number(active!.epoch), ttlMs },
          };
        }
        if (verdict === 'writer-active') return { claimed: false, reason: 'writer-active' };
        if (verdict === 'stale-takeover') {
          const plan = await c.query<{ file_path: string }>(
            `SELECT file_path FROM ${this.t('job_planned_files')} WHERE repo_id = $1 AND job_id = $2`,
            [repoId, repo.active_job_id]
          );
          plannedHeal = plan.rows.map((r) => r.file_path);
          await c.query(
            `UPDATE ${this.t('index_jobs')} SET state = 'ABANDONED', finished_at = clock_timestamp()
             WHERE repo_id = $1 AND job_id = $2`,
            [repoId, repo.active_job_id]
          );
          await this.addEvent(
            c, repoId, repo.active_job_id, active!.state, 'ABANDONED',
            `takeover by ${jobId} (heartbeat age ${active!.age_ms}ms > ttl ${ttlMs}ms)`
          );
        }
      }

      const epoch = nextWriterEpoch(repo.writer_epoch);
      await c.query(
        `INSERT INTO ${this.t('index_jobs')}
           (repo_id, job_id, epoch, kind, target_sha, corpus_hash, state, artifact_uri, worker, heartbeat_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8, clock_timestamp(), clock_timestamp())`,
        [repoId, jobId, epoch, kind, targetSha ?? '', corpusHash ?? null, artifactUri ?? null,
         `${os.hostname()}:pid${process.pid}`]
      );
      await this.addEvent(c, repoId, jobId, null, 'PENDING', kind);
      await c.query(
        `UPDATE ${this.t('repos')} SET writer_epoch = $2, active_job_id = $3, updated_at = clock_timestamp()
         WHERE repo_id = $1`,
        [repoId, epoch, jobId]
      );
      return { claimed: true, adopted: false, plannedHeal, handle: { repoId, jobId, epoch, ttlMs } };
    });
    // Best-effort retention sweep, outside the fenced section.
    if (result.claimed) void this.sweep(repoId);
    return result;
  }

  private async sweep(repoId: string): Promise<void> {
    try {
      await this.store.pool.query(
        `DELETE FROM ${this.t('index_jobs')} WHERE ctid = ANY(ARRAY(
           SELECT ctid FROM ${this.t('index_jobs')}
           WHERE repo_id = $1 AND created_at < clock_timestamp() - interval '${JOB_RETENTION_DAYS} days' LIMIT 500))`,
        [repoId]
      );
    } catch { /* retention is housekeeping; never fail a claim over it */ }
  }

  /** Lock the repo row, read the job, apply the fence; run `mutate` if live. */
  private async predicated(
    handle: JobHandle,
    expectState: string | string[],
    mutate: (c: PgTxnClient, currentState: string) => Promise<void>,
    landed?: () => Promise<boolean | undefined>
  ): Promise<boolean> {
    const expected = Array.isArray(expectState) ? expectState : [expectState];
    return this.run<boolean>(async (c) => {
      await c.query(`SELECT 1 FROM ${this.t('repos')} WHERE repo_id = $1 FOR UPDATE`, [handle.repoId]);
      const r = await c.query<{ state: string; epoch: number; writer_epoch: number }>(
        `SELECT j.state AS state, j.epoch AS epoch, r.writer_epoch AS writer_epoch
         FROM ${this.t('index_jobs')} j JOIN ${this.t('repos')} r ON r.repo_id = j.repo_id
         WHERE j.repo_id = $1 AND j.job_id = $2`,
        [handle.repoId, handle.jobId]
      );
      const row = r.rows[0];
      if (!row || isFenced(row, handle, expected)) return false;
      await mutate(c, row.state);
      return true;
    }, landed);
  }

  /** Did this job reach `state` under this epoch? (outcome probe after a lost ack) */
  private jobReached(handle: JobHandle, states: string[], epoch = handle.epoch): () => Promise<boolean | undefined> {
    return async () => {
      const r = await this.store.pool.query<{ state: string; epoch: number }>(
        `SELECT state, epoch FROM ${this.t('index_jobs')} WHERE repo_id = $1 AND job_id = $2`,
        [handle.repoId, handle.jobId]
      );
      const row = r.rows[0];
      return row && Number(row.epoch) === epoch && states.includes(row.state) ? true : undefined;
    };
  }

  async fastForwardEpoch(handle: JobHandle, toEpoch: number): Promise<boolean> {
    if (toEpoch <= handle.epoch) return true;
    const ok = await this.predicated(handle, ['PENDING', 'PUSH_GRAPH', 'PUSH_REGISTRY'], async (c, current) => {
      await c.query(`UPDATE ${this.t('index_jobs')} SET epoch = $3 WHERE repo_id = $1 AND job_id = $2`,
        [handle.repoId, handle.jobId, toEpoch]);
      await c.query(`UPDATE ${this.t('repos')} SET writer_epoch = $2, updated_at = clock_timestamp() WHERE repo_id = $1`,
        [handle.repoId, toEpoch]);
      await this.addEvent(c, handle.repoId, handle.jobId, current, current,
        `epoch fast-forward ${handle.epoch} → ${toEpoch} over a stale graph fence`);
    }, this.jobReached(handle, LIVE_STATES, toEpoch));
    if (ok) handle.epoch = toEpoch;
    return ok;
  }

  async transition(handle: JobHandle, from: string | string[], to: string, detail?: string): Promise<boolean> {
    return this.predicated(handle, from, async (c, current) => {
      await c.query(`UPDATE ${this.t('index_jobs')} SET state = $3 WHERE repo_id = $1 AND job_id = $2`,
        [handle.repoId, handle.jobId, to]);
      await this.addEvent(c, handle.repoId, handle.jobId, current, to, detail ?? null);
    }, this.jobReached(handle, [to]));
  }

  async heartbeat(handle: JobHandle): Promise<boolean> {
    return this.predicated(handle, LIVE_STATES, async (c) => {
      await c.query(`UPDATE ${this.t('index_jobs')} SET heartbeat_at = clock_timestamp() WHERE repo_id = $1 AND job_id = $2`,
        [handle.repoId, handle.jobId]);
    }); // idempotent: a re-run after a lost ack is harmless, no outcome probe needed
  }

  async persistPlannedFiles(handle: JobHandle, paths: string[]): Promise<boolean> {
    for (let i = 0; i < paths.length; i += 2000) {
      const chunk = paths.slice(i, i + 2000);
      const ok = await this.run<boolean>(async (c) => {
        await c.query(`SELECT 1 FROM ${this.t('repos')} WHERE repo_id = $1 FOR UPDATE`, [handle.repoId]);
        const r = await c.query<{ epoch: number; writer_epoch: number }>(
          `SELECT j.epoch AS epoch, r.writer_epoch AS writer_epoch
           FROM ${this.t('index_jobs')} j JOIN ${this.t('repos')} r ON r.repo_id = j.repo_id
           WHERE j.repo_id = $1 AND j.job_id = $2`,
          [handle.repoId, handle.jobId]
        );
        if (isFenced(r.rows[0], handle)) return false;
        await c.query(
          `INSERT INTO ${this.t('job_planned_files')} (repo_id, job_id, seq, file_path)
           SELECT $1, $2, s, p FROM unnest($3::bigint[], $4::text[]) AS t(s, p)
           ON CONFLICT (repo_id, job_id, seq) DO UPDATE SET file_path = EXCLUDED.file_path`,
          [handle.repoId, handle.jobId, chunk.map((_, k) => i + k), chunk]
        );
        return true;
      });
      if (!ok) return false;
    }
    return true;
  }

  async fail(handle: JobHandle, info: { stage: string; message: string; logUri?: string }): Promise<boolean> {
    return this.predicated(handle, LIVE_STATES, async (c, current) => {
      await c.query(
        `UPDATE ${this.t('index_jobs')}
         SET state = 'FAILED', error_stage = $3, error_message = $4, log_uri = $5, finished_at = clock_timestamp()
         WHERE repo_id = $1 AND job_id = $2`,
        [handle.repoId, handle.jobId, info.stage, info.message.slice(0, 16_384), info.logUri ?? null]
      );
      await this.addEvent(c, handle.repoId, handle.jobId, current, 'FAILED', info.stage);
      await c.query(`UPDATE ${this.t('repos')} SET active_job_id = NULL, updated_at = clock_timestamp() WHERE repo_id = $1`,
        [handle.repoId]);
    }, this.jobReached(handle, ['FAILED']));
  }

  async commitPoint(handle: JobHandle, opts: { targetSha: string | null; artifactCarried: boolean }): Promise<boolean> {
    return this.predicated(handle, 'PUSH_REGISTRY', async (c, current) => {
      await c.query(
        `UPDATE ${this.t('repos')} SET active_job_id = NULL, updated_at = clock_timestamp(),
           head_sha = COALESCE($2, head_sha),
           artifact_policy = CASE WHEN $3::boolean AND artifact_policy = 'optional' THEN 'required' ELSE artifact_policy END
         WHERE repo_id = $1`,
        [handle.repoId, opts.targetSha || null, opts.artifactCarried]
      );
      await c.query(
        `UPDATE ${this.t('index_jobs')} SET state = 'DONE', finished_at = clock_timestamp() WHERE repo_id = $1 AND job_id = $2`,
        [handle.repoId, handle.jobId]
      );
      await this.addEvent(c, handle.repoId, handle.jobId, current, 'DONE', opts.targetSha ?? null);
    }, this.jobReached(handle, ['DONE']));
  }
}
