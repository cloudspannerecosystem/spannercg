/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Pure decision rules of the job ledger (no I/O, no engine types).
 *
 * `JobLedger` (Spanner) and any other engine's ledger run the same state
 * machine: the engines differ only in how they read the rows and write the
 * result inside a transaction. Keeping the DECISIONS here means a second
 * implementation cannot drift from the first, and the rules are unit-testable
 * without a database. See job-ledger.ts for the transaction shells.
 */

/** Job states after which a job can never hold the repo's writer slot again. */
export const TERMINAL_JOB_STATES: readonly string[] = ['DONE', 'FAILED', 'ABANDONED'];

export type ActiveJobVerdict =
  /** The recorded active job is gone or finished: the slot is free. */
  | 'terminal'
  /** The recorded active job is this very job (our own ambiguous claim landed). */
  | 'adopt'
  /** Another job holds the slot and its heartbeat is fresh: refuse. */
  | 'writer-active'
  /** Another job holds the slot but its heartbeat is older than the TTL: take over. */
  | 'stale-takeover';

/**
 * Judge the job currently recorded as the repo's active writer.
 *
 * @param active the active job's row, or `undefined` if the row does not exist
 *               (`ageMs` is the heartbeat age as the engine's clock measured it)
 */
export function classifyActiveJob(input: {
  activeJobId: string;
  myJobId: string;
  active: { state: string; ageMs: number | null } | undefined;
  ttlMs: number;
}): ActiveJobVerdict {
  const { activeJobId, myJobId, active, ttlMs } = input;
  const terminal = !active || TERMINAL_JOB_STATES.includes(active.state);
  if (terminal) return 'terminal';
  // `!== null` (not a truthiness test) is deliberate: it is what the ledger has
  // always done, so a missing age (NaN after Number()) counts as stale.
  const fresh = active.ageMs !== null && Number(active.ageMs) < ttlMs;
  if (!fresh) return 'stale-takeover';
  return activeJobId === myJobId ? 'adopt' : 'writer-active';
}

/** A repo whose artifact policy is `required` refuses a claim that carries none. */
export function artifactBlocksClaim(artifactPolicy: string, artifactCarried: boolean): boolean {
  return artifactPolicy === 'required' && !artifactCarried;
}

/** The epoch a fresh claim takes: one above the repo's current writer epoch. */
export function nextWriterEpoch(currentWriterEpoch: number | string): number {
  return Number(currentWriterEpoch) + 1;
}

/**
 * Whether a write by `handle` is fenced out: the job row is missing, the job
 * or the repo carries a different epoch, or (when `expectStates` is given) the
 * job is not in one of the expected states.
 */
export function isFenced(
  row: { state?: string; epoch: number | string; writer_epoch: number | string } | undefined,
  handle: { epoch: number },
  expectStates?: readonly string[]
): boolean {
  if (!row) return true;
  if (Number(row.epoch) !== handle.epoch || Number(row.writer_epoch) !== handle.epoch) return true;
  return expectStates !== undefined && !expectStates.includes(row.state as string);
}
