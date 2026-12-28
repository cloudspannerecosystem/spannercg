/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


import { describe, it, expect } from 'vitest';
import { backendCodeOf, isAlreadyExists, isNotFound } from '../src/storage/errors';

describe('storage errors (Spanner mapping)', () => {
  it('prefers grpcCode over code', () => {
    expect(backendCodeOf({ grpcCode: 5, code: 2 })).toBe(5);
    expect(backendCodeOf({ code: 6 })).toBe(6);
  });

  it('classifies NOT_FOUND (5) and ALREADY_EXISTS (6)', () => {
    expect(isNotFound({ grpcCode: 5 })).toBe(true);
    expect(isNotFound({ code: 5 })).toBe(true);
    expect(isNotFound({ code: 6 })).toBe(false);
    expect(isAlreadyExists({ grpcCode: 6 })).toBe(true);
    expect(isAlreadyExists({ code: 5 })).toBe(false);
  });

  it('is safe on non-error values', () => {
    for (const v of [undefined, null, 'x', 42, {}, new Error('boom')]) {
      expect(isNotFound(v)).toBe(false);
      expect(isAlreadyExists(v)).toBe(false);
      expect(backendCodeOf(v)).toBeUndefined();
    }
  });
});
