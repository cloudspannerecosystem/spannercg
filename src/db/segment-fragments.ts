/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { crc32 } from 'node:zlib';
import { encodeColumns, decodeColumns } from './edge-columns';

// Rolling gear hash. Only the last 32 bytes influence a cut, so an insertion
// need not move every later boundary. Equality still requires the SHA-256 of
// the compressed bytes. Keep tiny sections together to bound the manifest.
const gear = Uint32Array.from({length:256}, (_,i) => crc32(Uint8Array.of(i)));
function chunks(bytes: Buffer, put: (part: Buffer) => string) {
  // Nominal raw block size. Cap long runs without a natural boundary.
  // Leave the original small-fragment policy intact for existing callers.
  const kib = Number(process.env.SPANNERCG_BLOCK_KIB || 0);
  if (![0,64,256,1024].includes(kib)) throw Error('Unsupported segment block size');
  const target = kib ? kib * 1024 : 8192;
  const min = kib ? target / 4 : 4096;
  const max = kib ? target * 2 : Infinity;
  if (bytes.length < 2 * min) return put(bytes);
  const keys: string[] = [];
  let start = 0, hash = 0;
  for (let i = 0; i < bytes.length - min; i++) {
    hash = (hash << 1) + gear[bytes[i]!]!;
    if (i - start + 1 >= min && ((hash >>> 0) < 2 ** 32 / target || i - start + 1 >= max)) {
      keys.push(put(bytes.subarray(start, i + 1)));
      start = i + 1;
    }
  }
  keys.push(put(bytes.subarray(start)));
  return keys.join(':');
}

// A block moving down a file alters the first line delta, not every site.
// Transform fresh encoder/decoder tuples in place. NULL locations stay NULL.
function lines(rows: (number | null)[][], decode: boolean) {
  let last = 0;
  for (const row of rows) {
    const line = row[0];
    if (line == null) continue;
    const current = decode ? last + line : line;
    row[0] = decode ? current : line - last;
    if (row.length === 5 && row[1] != null) row[1] += decode ? current : -current;
    last = current;
  }
  return rows;
}

// A slash separates the three tables. A colon separates immutable fragments
// of one UTF-8 JSON value. No previous root or dictionary is needed on read.
export function fragment(value: unknown, sites: boolean, put: (part: Buffer) => string): string {
  const encode = (x: unknown) => chunks(Buffer.from(JSON.stringify(x)), put);
  if (typeof value === 'string') return encode(value);
  if (!Array.isArray(value) || value.length !== 3) throw Error('Malformed segment tables');
  return value.map((rows, i) => i === 1 && rows.length && process.env.SPANNERCG_COLUMNS === '1'
    ? chunks(encodeColumns(rows,sites),put)
    : encode(sites ? {d:lines(rows,false)} : rows)).join('/');
}

export function assemble(key: string, get: (key: string) => Buffer, direct = false) {
  const decode = (ref: string) => {
    const bytes = ref.includes(':') ? Buffer.concat(ref.split(':').map(get)) : get(ref);
    if (bytes[0] === 0xff) return decodeColumns(bytes,direct);
    const value = JSON.parse(bytes.toString());
    return Array.isArray(value?.d) ? lines(value.d,true) : value;
  };
  return key.includes('/') ? key.split('/').map(decode) : decode(key);
}

// A demand read validates edge ownership but never needs retry records,
// source text or node locations. A v1 object is always read in full.
export function adjacency(graph: string, sites: string) {
  if (!graph.includes('/')) return [graph, sites] as const;
  const tables = graph.split('/'), points = sites.split('/');
  if (tables.length !== 3 || points.length !== 3) throw Error('Malformed segment tables');
  return [tables[0] + '/' + tables[1], points[1]!] as const;
}
