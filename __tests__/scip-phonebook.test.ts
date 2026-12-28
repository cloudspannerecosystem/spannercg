/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The parallel overlay's shared phone book must answer every lookup
 * exactly like the plain Map it replaces — including symbols with
 * non-ASCII bytes (byte-order sort vs JS string order) and misses.
 */

import { describe, it, expect } from 'vitest';
import { encodePhonebook, PhonebookReader, type PhonebookEntry } from '../src/extraction/scip-phonebook';

function roundTrip(entries: PhonebookEntry[]): PhonebookReader {
  return new PhonebookReader(encodePhonebook(entries));
}

describe('scip phonebook (SharedArrayBuffer codec)', () => {
  it('lookup-equivalent to a Map, including unicode and prefix collisions', () => {
    const entries: PhonebookEntry[] = [
      { symbol: 'scip-java maven x 1 com/ex/Billing#charge().', relPathIdx: 3, line: 40 },
      { symbol: 'scip-java maven x 1 com/ex/Billing#charge(+1).', relPathIdx: 3, line: 55 },
      { symbol: 'scip-java maven x 1 com/ex/Billing#', relPathIdx: 3, line: 10 },
      { symbol: 'scip-python pip dj 1 `café/util`/helper().', relPathIdx: 7, line: 0 },
      { symbol: 'a', relPathIdx: 0, line: 1 },
      { symbol: 'é', relPathIdx: 1, line: 2 }, // multi-byte sorts after ASCII by bytes
    ];
    const reader = roundTrip(entries);
    const map = new Map(entries.map((e) => [e.symbol, e]));

    expect(reader.size).toBe(entries.length);
    for (const e of entries) {
      const hit = reader.lookup(e.symbol);
      expect(hit).toEqual({ relPathIdx: e.relPathIdx, line: e.line });
      expect(reader.has(e.symbol)).toBe(true);
    }
    // Misses: prefixes, extensions, and near-neighbors of real keys.
    for (const miss of ['scip-java maven x 1 com/ex/Billing#charge', 'scip-java maven x 1 com/ex/Billing#charge().x', 'b', '', 'z'.repeat(200)]) {
      expect(reader.lookup(miss)).toBeNull();
      expect(map.has(miss)).toBe(false);
    }
  });

  it('preserves zero and nonzero start columns in worker lookups', () => {
    const reader = roundTrip([{ symbol: 'a', relPathIdx: 0, line: 1, column: 0 },
      { symbol: 'b', relPathIdx: 0, line: 1, column: 52 }]);
    expect(reader.lookup('a')?.column).toBe(0);
    expect(reader.lookup('b')?.column).toBe(52);
  });

  it('handles empty and single-entry books', () => {
    expect(roundTrip([]).lookup('anything')).toBeNull();
    const one = roundTrip([{ symbol: 'only', relPathIdx: 9, line: 99 }]);
    expect(one.lookup('only')).toEqual({ relPathIdx: 9, line: 99 });
    expect(one.lookup('onl')).toBeNull();
    expect(one.lookup('onlyx')).toBeNull();
  });

  it('survives a large randomized book (10k symbols)', () => {
    const entries: PhonebookEntry[] = [];
    for (let i = 0; i < 10_000; i++) {
      entries.push({ symbol: `scip-x n p 1 \`m${(i * 7919) % 104729}\`/f${i}().`, relPathIdx: i % 4096, line: i % 100_000 });
    }
    const reader = roundTrip(entries);
    for (let i = 0; i < 10_000; i += 137) {
      const e = entries[i]!;
      expect(reader.lookup(e.symbol)).toEqual({ relPathIdx: e.relPathIdx, line: e.line });
    }
    expect(reader.lookup('scip-x n p 1 `m1`/nope().')).toBeNull();
  });
});
