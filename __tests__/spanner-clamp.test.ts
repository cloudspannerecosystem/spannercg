/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect } from 'vitest';
import { SpannerStore, clampIndexedString } from '../src/db/spanner-store';

// Spanner rejects index keys over 8,192 BYTES; observed in the wild on
// intellij-community (a 43 KB generated identifier as reference_name killed
// the whole push through idx_unresolved_from_name).
describe('clampIndexedString', () => {
  it('returns short strings unchanged (identity for real code names)', () => {
    expect(clampIndexedString('DeepClone')).toBe('DeepClone');
    expect(clampIndexedString('a'.repeat(2000))).toBe('a'.repeat(2000));
  });

  it('clamps oversized ASCII to exactly the byte budget', () => {
    const monster = 'x'.repeat(43013);
    const out = clampIndexedString(monster);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(2000);
    expect(out).toBe('x'.repeat(2000));
  });

  it('respects BYTE length for multibyte input, not char count', () => {
    const monster = '漢'.repeat(3000); // 3 bytes each in UTF-8
    const out = clampIndexedString(monster);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(2000);
    expect(out.length).toBeGreaterThan(0);
    // valid UTF-8 round-trip (no lone surrogates)
    expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out);
  });

  it('never ends on a split surrogate pair', () => {
    const emoji = '\u{1f600}'.repeat(1000); // 4 bytes each, surrogate pairs in UTF-16
    const out = clampIndexedString(emoji);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(2000);
    const last = out.charCodeAt(out.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out);
  });

  it('is deterministic (sync and fresh index must map identically)', () => {
    const monster = 'y'.repeat(10000) + '漢'.repeat(500);
    expect(clampIndexedString(monster)).toBe(clampIndexedString(monster));
  });

  it('honors a custom budget (qualified_name uses 4000)', () => {
    const out = clampIndexedString('z'.repeat(9000), 4000);
    expect(Buffer.byteLength(out, 'utf8')).toBe(4000);
  });
});

// name_segment_vocab's PRIMARY KEY is (segment, name) — the PAIR counts
// toward the 8,192-byte key cap. Observed in the wild on valkey: the
// macro-collapsed 21,838-byte "function" name in valkeymodule.h went into
// the key raw (21,838 + 4-byte segment = the 21,842 in the error) and
// killed the whole push.
describe('vocabRowsForNode', () => {
  it('clamps the vocab name with the same budget as the stored node name', () => {
    const monster = 'void (*ValkeyModule_FreeThreadSafeContext)(ValkeyModuleCtx *ctx) VALKEYMODULE_ATTR '.repeat(260); // ~21.8 KB, the valkey shape
    const rows = SpannerStore.vocabRowsForNode({ name: monster, kind: 'function' });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.name).toBe(clampIndexedString(monster));
      expect(
        Buffer.byteLength(row.segment, 'utf8') + Buffer.byteLength(row.name, 'utf8')
      ).toBeLessThanOrEqual(8192);
    }
  });

  it('passes real names through untouched and skips file/import nodes', () => {
    const rows = SpannerStore.vocabRowsForNode({ name: 'OrderStateMachine', kind: 'class' });
    expect(rows.map((r) => r.segment).sort()).toEqual(['machine', 'order', 'state']);
    expect(rows.every((r) => r.name === 'OrderStateMachine')).toBe(true);
    expect(SpannerStore.vocabRowsForNode({ name: 'a.ts', kind: 'file' })).toEqual([]);
    expect(SpannerStore.vocabRowsForNode({ name: 'lodash', kind: 'import' })).toEqual([]);
  });
});

// Issue #25: FORCE_INDEX=_BASE_TABLE on 2-hop neighborhood legs forces full edge
// scans on Spanner Omni (~2-4 min on a ~700k-edge repo) while Cloud Spanner
// benefits from the hint. Keep the hint for cloud, drop it for omni.
describe('neighborhoodEdgeHint', () => {
  it('drops the base-table hint on omni to avoid full edge scans', () => {
    expect(SpannerStore.neighborhoodEdgeHint('omni')).toBe('');
  });

  it('keeps the base-table hint on cloud spanner', () => {
    expect(SpannerStore.neighborhoodEdgeHint('cloud')).toBe('@{FORCE_INDEX=_BASE_TABLE}');
  });
});
