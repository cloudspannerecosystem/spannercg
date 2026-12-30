/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Pure portal metric derivations — the judgment calls the home page rests on.
 */
import { describe, it, expect } from 'vitest';
import {
  deriveStatus, tsToMs, pct, durationSec, ageLabel, bytesLabel, countLabel,
  languageCoverage, HEARTBEAT_STALE_SEC, STALE_AGE_MS,
} from '../src/portal/metrics';

const NOW = 1_760_000_000_000;

describe('portal metrics', () => {
  it('deriveStatus covers the full state machine', () => {
    expect(deriveStatus({ latestState: null, heartbeatAgeSec: null, indexedAtMs: null, nowMs: NOW })).toBe('never');
    // live job, fresh heartbeat
    expect(deriveStatus({ latestState: 'PUSH_GRAPH', heartbeatAgeSec: 5, indexedAtMs: null, nowMs: NOW })).toBe('indexing');
    // live job, expired heartbeat
    expect(deriveStatus({ latestState: 'PUSH_GRAPH', heartbeatAgeSec: HEARTBEAT_STALE_SEC + 1, indexedAtMs: null, nowMs: NOW })).toBe('wedged');
    // failed most-recent
    expect(deriveStatus({ latestState: 'FAILED', heartbeatAgeSec: null, indexedAtMs: NOW - 1000, nowMs: NOW })).toBe('failed');
    // committed + recent
    expect(deriveStatus({ latestState: 'DONE', heartbeatAgeSec: null, indexedAtMs: NOW - 1000, nowMs: NOW })).toBe('healthy');
    // committed + old
    expect(deriveStatus({ latestState: 'DONE', heartbeatAgeSec: null, indexedAtMs: NOW - STALE_AGE_MS - 1, nowMs: NOW })).toBe('stale');
  });

  it('pct is null-safe on a zero denominator', () => {
    expect(pct(3, 4)).toBe(75);
    expect(pct(1, 3)).toBe(33.3);
    expect(pct(5, 0)).toBeNull();
    expect(pct(0, 10)).toBe(0);
  });

  it('durationSec brackets a job, null when unfinished', () => {
    expect(durationSec(NOW, NOW + 154_000)).toBe(154);
    expect(durationSec(NOW, null)).toBeNull();
  });

  it('tsToMs parses ISO, tolerates junk', () => {
    expect(tsToMs('2026-08-19T22:41:46Z')).toBe(Date.parse('2026-08-19T22:41:46Z'));
    expect(tsToMs(new Date(NOW + 123))).toBe(NOW + 123);
    expect(tsToMs(null)).toBeNull();
    expect(tsToMs('not-a-date')).toBeNull();
  });

  it('ageLabel scales through the units', () => {
    expect(ageLabel(NOW - 30_000, NOW)).toBe('30s ago');
    expect(ageLabel(NOW - 5 * 60_000, NOW)).toBe('5m ago');
    expect(ageLabel(NOW - 3 * 3600_000, NOW)).toBe('3h ago');
    expect(ageLabel(NOW - 5 * 24 * 3600_000, NOW)).toBe('5d ago');
    expect(ageLabel(null, NOW)).toBeNull();
  });

  it('byte + count labels', () => {
    expect(bytesLabel(0)).toBe('0 B');
    expect(bytesLabel(1536)).toBe('1.5 KB');
    expect(bytesLabel(5 * 1024 * 1024)).toBe('5 MB');
    expect(bytesLabel(null)).toBe('—');
    expect(countLabel(10446)).toBe('10,446');
    expect(countLabel(null)).toBe('—');
  });

  it('languageCoverage marks verified vs heuristic', () => {
    const cov = languageCoverage(['java', 'kotlin', 'python'], new Set(['java', 'python']));
    expect(cov).toEqual([
      { language: 'java', verified: true },
      { language: 'kotlin', verified: false },
      { language: 'python', verified: true },
    ]);
  });
});
