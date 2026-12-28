/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


import { describe, it, expect } from 'vitest';
import {
  TERMINAL_JOB_STATES,
  artifactBlocksClaim,
  classifyActiveJob,
  isFenced,
  nextWriterEpoch,
} from '../src/registry/ledger-rules';

/** The decision logic exactly as job-ledger.ts had it inline before extraction. */
function legacyClassify(
  activeJobId: string,
  myJobId: string,
  active: { state: string; age_ms: number | null } | undefined,
  ttlMs: number
): 'terminal' | 'adopt' | 'writer-active' | 'stale-takeover' {
  const terminal = !active || ['DONE', 'FAILED', 'ABANDONED'].includes(active.state);
  if (!terminal) {
    const fresh = active!.age_ms !== null && Number(active!.age_ms) < ttlMs;
    if (fresh) {
      if (activeJobId === myJobId) return 'adopt';
      return 'writer-active';
    }
    return 'stale-takeover';
  }
  return 'terminal';
}

function legacyFenced(
  row: { state: string; epoch: number; writer_epoch: number } | undefined,
  handle: { epoch: number },
  expected: string[]
): boolean {
  return !row || Number(row.epoch) !== handle.epoch || Number(row.writer_epoch) !== handle.epoch || !expected.includes(row.state);
}

describe('classifyActiveJob', () => {
  const ttl = 300_000;

  it('treats a missing job row as a free slot', () => {
    expect(classifyActiveJob({ activeJobId: 'a', myJobId: 'b', active: undefined, ttlMs: ttl })).toBe('terminal');
  });

  it.each(['DONE', 'FAILED', 'ABANDONED'])('treats %s as terminal', (state) => {
    expect(classifyActiveJob({ activeJobId: 'a', myJobId: 'b', active: { state, ageMs: 1 }, ttlMs: ttl })).toBe('terminal');
  });

  it('refuses when another job has a fresh heartbeat', () => {
    expect(classifyActiveJob({ activeJobId: 'a', myJobId: 'b', active: { state: 'EXTRACTING', ageMs: 10 }, ttlMs: ttl })).toBe('writer-active');
  });

  it('adopts our own fresh claim (ambiguous commit that landed)', () => {
    expect(classifyActiveJob({ activeJobId: 'a', myJobId: 'a', active: { state: 'PENDING', ageMs: 10 }, ttlMs: ttl })).toBe('adopt');
  });

  it('takes over a stale job, even when the stale job is our own id', () => {
    expect(classifyActiveJob({ activeJobId: 'a', myJobId: 'b', active: { state: 'PUSH_GRAPH', ageMs: ttl }, ttlMs: ttl })).toBe('stale-takeover');
    expect(classifyActiveJob({ activeJobId: 'a', myJobId: 'a', active: { state: 'PUSH_GRAPH', ageMs: ttl + 1 }, ttlMs: ttl })).toBe('stale-takeover');
  });

  it('treats a null or missing heartbeat age as stale (never as fresh)', () => {
    expect(classifyActiveJob({ activeJobId: 'a', myJobId: 'b', active: { state: 'PENDING', ageMs: null }, ttlMs: ttl })).toBe('stale-takeover');
    expect(classifyActiveJob({ activeJobId: 'a', myJobId: 'b', active: { state: 'PENDING', ageMs: undefined as unknown as number }, ttlMs: ttl })).toBe('stale-takeover');
  });

  it('exposes the terminal states it uses', () => {
    expect([...TERMINAL_JOB_STATES].sort()).toEqual(['ABANDONED', 'DONE', 'FAILED']);
  });

  it('matches the original inline logic over a grid of inputs', () => {
    const states = ['PENDING', 'HYDRATING', 'EXTRACTING', 'RESOLVING', 'PUSH_GRAPH', 'PUSH_REGISTRY', 'DONE', 'FAILED', 'ABANDONED', 'WEIRD'];
    const ages: Array<number | null> = [null, 0, 1, 299_999, 300_000, 300_001, 10_000_000];
    const ids: Array<[string, string]> = [['a', 'a'], ['a', 'b']];
    let n = 0;
    for (const state of states) {
      for (const age_ms of ages) {
        for (const [activeJobId, myJobId] of ids) {
          const got = classifyActiveJob({ activeJobId, myJobId, active: { state, ageMs: age_ms }, ttlMs: 300_000 });
          expect(got).toBe(legacyClassify(activeJobId, myJobId, { state, age_ms }, 300_000));
          n++;
        }
      }
    }
    for (const [activeJobId, myJobId] of ids) {
      expect(classifyActiveJob({ activeJobId, myJobId, active: undefined, ttlMs: 300_000 })).toBe(legacyClassify(activeJobId, myJobId, undefined, 300_000));
    }
    expect(n).toBe(140);
  });
});

describe('artifactBlocksClaim', () => {
  it('blocks only a required policy without an artifact', () => {
    expect(artifactBlocksClaim('required', false)).toBe(true);
    expect(artifactBlocksClaim('required', true)).toBe(false);
    expect(artifactBlocksClaim('optional', false)).toBe(false);
    expect(artifactBlocksClaim('optional', true)).toBe(false);
  });
});

describe('nextWriterEpoch', () => {
  it('adds one, accepting the numeric strings an int8 column may produce', () => {
    expect(nextWriterEpoch(0)).toBe(1);
    expect(nextWriterEpoch(41)).toBe(42);
    expect(nextWriterEpoch('7')).toBe(8);
  });
});

describe('isFenced', () => {
  const handle = { epoch: 3 };

  it('is fenced when the job row is missing', () => {
    expect(isFenced(undefined, handle)).toBe(true);
  });

  it('is fenced when the job epoch or the repo writer epoch differs', () => {
    expect(isFenced({ state: 'PENDING', epoch: 2, writer_epoch: 3 }, handle)).toBe(true);
    expect(isFenced({ state: 'PENDING', epoch: 3, writer_epoch: 4 }, handle)).toBe(true);
  });

  it('is not fenced when both epochs match and no state is expected', () => {
    expect(isFenced({ state: 'ANYTHING', epoch: 3, writer_epoch: 3 }, handle)).toBe(false);
  });

  it('is fenced when the job is not in an expected state', () => {
    expect(isFenced({ state: 'DONE', epoch: 3, writer_epoch: 3 }, handle, ['PENDING', 'PUSH_GRAPH'])).toBe(true);
    expect(isFenced({ state: 'PUSH_GRAPH', epoch: 3, writer_epoch: 3 }, handle, ['PENDING', 'PUSH_GRAPH'])).toBe(false);
  });

  it('accepts epochs delivered as numeric strings', () => {
    expect(isFenced({ state: 'PENDING', epoch: '3', writer_epoch: '3' }, handle, ['PENDING'])).toBe(false);
  });

  it('matches the original inline logic over a grid of inputs', () => {
    const rows = [undefined, ...[2, 3, 4].flatMap((epoch) => [2, 3, 4].flatMap((writer_epoch) => ['PENDING', 'DONE'].map((state) => ({ state, epoch, writer_epoch }))))];
    for (const row of rows) {
      for (const expected of [['PENDING'], ['PENDING', 'DONE'], []]) {
        expect(isFenced(row, handle, expected)).toBe(legacyFenced(row, handle, expected));
      }
    }
  });
});
