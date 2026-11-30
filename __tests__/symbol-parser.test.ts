/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect } from 'vitest';
import { parseScipSymbol, symbolHash } from '../src/registry/symbol-parser';

describe('SCIP symbol-header parser (registry phase 0)', () => {
  it('parses a maven symbol and derives norm + package coordinate', () => {
    const p = parseScipSymbol(
      'maven com.squareup.okhttp3 okhttp 4.12.0 `okhttp3.OkHttpClient`#newCall().'
    )!;
    expect(p.scheme).toBe('maven');
    expect(p.manager).toBe('com.squareup.okhttp3');
    expect(p.packageName).toBe('okhttp');
    expect(p.version).toBe('4.12.0');
    expect(p.descriptor).toBe('`okhttp3.OkHttpClient`#newCall().');
    expect(p.symbolNorm).toBe(
      'maven com.squareup.okhttp3 okhttp . `okhttp3.OkHttpClient`#newCall().'
    );
    expect(p.packageNorm).toBe('maven com.squareup.okhttp3 okhttp');
  });

  it('version-stripping makes releases hash identically', () => {
    const a = parseScipSymbol('scip-typescript npm typescript 5.4.5 `ts.Program`#emit().')!;
    const b = parseScipSymbol('scip-typescript npm typescript 5.5.0 `ts.Program`#emit().')!;
    expect(a.symbolNorm).toBe(b.symbolNorm);
    expect(symbolHash(a.symbolNorm).equals(symbolHash(b.symbolNorm))).toBe(true);
    expect(symbolHash(a.symbolNorm)).toHaveLength(32);
  });

  it('backtick-escaped spaces live only in descriptors and survive verbatim', () => {
    const p = parseScipSymbol('scip-python pypi django 5.0 `my module`/weird name().')!;
    expect(p.descriptor).toBe('`my module`/weird name().');
  });

  it('scip-clang placeholders parse but yield no package coordinate', () => {
    const p = parseScipSymbol('scip-clang cxx . . `spanner::Client`#Commit().')!;
    expect(p.packageNorm).toBeNull();
    // symbolNorm stays stable so the hash still joins defs↔refs.
    expect(p.symbolNorm).toBe('scip-clang cxx . . `spanner::Client`#Commit().');
  });

  it('rejects local and malformed symbols', () => {
    expect(parseScipSymbol('local 42')).toBeNull();
    expect(parseScipSymbol('')).toBeNull();
    expect(parseScipSymbol('only three tokens')).toBeNull();
    expect(parseScipSymbol('a b c d')).toBeNull(); // no descriptor
  });

  it('hashes pathological symbols without key-size concerns', () => {
    const huge = `maven g a 1.0 \`${'x'.repeat(45_000)}\`#f().`;
    const p = parseScipSymbol(huge)!;
    expect(symbolHash(p.symbolNorm)).toHaveLength(32); // 32 bytes, whatever the input
  });
});
