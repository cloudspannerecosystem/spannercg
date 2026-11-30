/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect } from 'vitest';
import { computePushPlan } from '../src/db/spanner-push-auto';

describe('computePushPlan (dynamic worker sizing)', () => {
  it('stays in-process below the threshold', () => {
    // Incremental syncs and small repos must never pay fork overhead.
    for (const rows of [0, 1, 499_999, 500_000]) {
      expect(computePushPlan({ rows, cores: 16 }).workers).toBe(1);
    }
  });

  it('scales by rows above the threshold', () => {
    expect(computePushPlan({ rows: 500_001, cores: 16 }).workers).toBe(2);
    // vscode-scale fresh load: 2.36M rows → 5 workers.
    expect(computePushPlan({ rows: 2_360_000, cores: 16 }).workers).toBe(5);
  });

  it('caps at min(cores − 2, maxWorkers)', () => {
    // IntelliJ-scale on a big client: plateau cap.
    expect(computePushPlan({ rows: 10_000_000, cores: 32 }).workers).toBe(16);
    // Small client: cores bind first.
    expect(computePushPlan({ rows: 10_000_000, cores: 8 }).workers).toBe(6);
    // Cap raisable per instance.
    expect(computePushPlan({ rows: 20_000_000, cores: 64, maxWorkers: 32 }).workers).toBe(32);
  });

  it('honors the manual override, bounded', () => {
    expect(computePushPlan({ rows: 100, cores: 16, manualWorkers: 8 }).workers).toBe(8);
    expect(computePushPlan({ rows: 100, cores: 16, manualWorkers: 1000 }).workers).toBe(64);
  });

  it('derates per-worker concurrency to the in-flight cap', () => {
    // 16 workers × 32 base = 512 = the cap → no derate.
    expect(
      computePushPlan({ rows: 10_000_000, cores: 32 }).concurrencyPerWorker
    ).toBe(32);
    // 64 manual workers: 512 / 64 = 8 per worker.
    expect(
      computePushPlan({ rows: 10_000_000, cores: 32, manualWorkers: 64 }).concurrencyPerWorker
    ).toBe(8);
    // Never below 1.
    expect(
      computePushPlan({ rows: 1, cores: 4, manualWorkers: 60, inflightCap: 16 }).concurrencyPerWorker
    ).toBe(1);
  });

  it('threshold is overridable (integration tests run tiny fixtures multi-process)', () => {
    expect(computePushPlan({ rows: 200, cores: 16, rowsPerWorker: 50 }).workers).toBe(4);
  });
});
