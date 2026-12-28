/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Shared read-only "phone book" for the parallel SCIP overlay: the global
 * symbol → definition-site map, encoded once into a SharedArrayBuffer so
 * every worker thread reads the SAME memory — no per-worker copies
 * (maintainer decision: one ~60-80MB buffer at IntelliJ scale instead of
 * ~55MB × workers).
 *
 * Layout (all little-endian u32s, one buffer):
 *   [n][offsets: n+1][relPathIdx: n][line: n][column+1: n][utf8 symbol blob]
 * Entries are sorted by RAW UTF-8 BYTE order (not JS string order — the
 * sort only serves the binary search and must match the byte-wise compare
 * used at lookup). relPathIdx points into the caller's document-relPath
 * table, which travels to workers separately (small, structured-cloned).
 *
 * SharedArrayBuffer cannot be frozen; workers only ever receive a
 * PhonebookReader, and any accidental write would surface as byte drift
 * in the sequential-vs-parallel oracle test.
 */

export interface PhonebookEntry {
  symbol: string;
  relPathIdx: number;
  /** 0-based SCIP line of the first-in-list Definition occurrence. */
  line: number;
  column?: number;
}

export function encodePhonebook(entries: PhonebookEntry[]): SharedArrayBuffer {
  const enc = entries.map((e) => ({
    bytes: Buffer.from(e.symbol, 'utf8'),
    relPathIdx: e.relPathIdx,
    line: e.line,
    column: e.column,
  }));
  enc.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
  const n = enc.length;
  let blobLen = 0;
  for (const e of enc) blobLen += e.bytes.length;
  const headerWords = 1 + (n + 1) + n + n + n;
  const sab = new SharedArrayBuffer(headerWords * 4 + blobLen);
  const u32 = new Uint32Array(sab, 0, headerWords);
  const blob = new Uint8Array(sab, headerWords * 4);
  u32[0] = n;
  let off = 0;
  for (let i = 0; i < n; i++) {
    u32[1 + i] = off;
    blob.set(enc[i]!.bytes, off);
    off += enc[i]!.bytes.length;
    u32[1 + (n + 1) + i] = enc[i]!.relPathIdx;
    u32[1 + (n + 1) + n + i] = enc[i]!.line;
    u32[1 + (n + 1) + n + n + i] = (enc[i]!.column ?? -1) + 1;
  }
  u32[1 + n] = off;
  return sab;
}

export class PhonebookReader {
  private readonly n: number;
  private readonly u32: Uint32Array;
  private readonly blob: Buffer;

  constructor(sab: SharedArrayBuffer) {
    const n = new Uint32Array(sab, 0, 1)[0]!;
    this.n = n;
    const headerWords = 1 + (n + 1) + n + n + n;
    this.u32 = new Uint32Array(sab, 0, headerWords);
    this.blob = Buffer.from(sab, headerWords * 4);
  }

  /** Binary search by raw UTF-8 bytes; O(log n) per lookup. */
  lookup(symbol: string): Omit<PhonebookEntry, 'symbol'> | null {
    const q = Buffer.from(symbol, 'utf8');
    const { n, u32, blob } = this;
    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const start = u32[1 + mid]!;
      const end = u32[1 + mid + 1]!;
      const cmp = Buffer.compare(q, blob.subarray(start, end));
      if (cmp === 0) {
        const encoded = u32[1 + (n + 1) + n + n + mid]!;
        return { relPathIdx: u32[1 + (n + 1) + mid]!, line: u32[1 + (n + 1) + n + mid]!, column: encoded ? encoded - 1 : undefined };
      }
      if (cmp < 0) hi = mid - 1;
      else lo = mid + 1;
    }
    return null;
  }

  has(symbol: string): boolean {
    return this.lookup(symbol) !== null;
  }

  /** Read entry i (0..size-1, byte-sort order) — lets a worker enumerate
   *  the definitions whose winner document it owns and pre-bind them, so
   *  the main thread's persistence phase needs no node-table access. */
  entryAt(i: number): { symbol: string; relPathIdx: number; line: number } {
    const { n, u32, blob } = this;
    return {
      symbol: blob.subarray(u32[1 + i]!, u32[1 + i + 1]!).toString('utf8'),
      relPathIdx: u32[1 + (n + 1) + i]!,
      line: u32[1 + (n + 1) + n + i]!,
    };
  }

  get size(): number {
    return this.n;
  }
}
