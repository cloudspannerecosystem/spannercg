/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

// Negative, widely spaced integers distinguish immutable anchors from literal
// source lines and leave space for new fragments. SQL line ordering is retained.
const BIAS = 2 ** 31;
const STEP = 1024;
const MAX_RUNS = 64;
export const anchored = (line: unknown): line is number => typeof line === 'number' && line < -BIAS;
type Run = [anchor: number, line: number, columnDelta: number];
export type Runs = Run[];
type Row = Record<string, unknown>;
const origin: Run = [-BIAS * STEP, 0, 0];

export function parseRuns(value: unknown): Runs {
  const map = typeof value === 'string' && value.length < 8192 && JSON.parse(value);
  if (map?.v !== 1 || !Array.isArray(map.runs) || map.runs.length > MAX_RUNS) throw Error('Invalid position map');
  let prev: Run | undefined;
  for (const r of map.runs) {
    if (!Array.isArray(r) || r.length !== 3 || !r.every(Number.isSafeInteger) || !anchored(r[0]) ||
        (prev && (r[0] <= prev[0] || r[1] <= prev[1]))) throw Error('Invalid position run');
    prev = r as Run;
  }
  return map.runs;
}

// Find the same run by stored anchor (read) or physical line (write).
function lookup(runs: Runs, key: number, side: 0 | 1): Run {
  let lo = 0, hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (runs[mid]![side] <= key) lo = mid + 1;
    else hi = mid;
  }
  return runs[lo - 1] ?? origin;
}

export function decode(row: Row, runs: Runs, l: string, c: string) {
  const anchor = row[l];
  if (!anchored(anchor)) return;
  const [start, line, dc] = lookup(runs, anchor, 0);
  const physical = line + (anchor - start) / STEP;
  if (!Number.isSafeInteger(physical) || lookup(runs, physical, 1)[0] !== start)
    throw Error('Position outside mapped fragment');
  row[l] = physical;
  if (typeof row[c] === 'number') row[c] += dc;
}

export function encode(row: Row, runs: Runs, l = 'line', c = 'col') {
  const line = row[l];
  if (typeof line !== 'number') return;
  const [start, first, dc] = lookup(runs, line, 1);
  const key = start + (line - first) * STEP;
  if (!anchored(key) || !Number.isSafeInteger(key) || lookup(runs, key, 0)[1] !== first) {
    // An independent append can land in a gap with no inverse. Literal
    // edge lines remain readable, and the next owner patch can absorb them.
    if (row.source_file_path != null) return;
    throw Error('Source line outside mapped fragment');
  }
  row[l] = key;
  if (typeof row[c] === 'number') row[c] -= dc;
}

type Graph = {nodes: Row[]; edges: Row[]; refs: Row[]; files?: Row[]};
type Visit = (row: Row, path: string, line: string, column: string, prior?: Row) => void;
export function edgeKey(e: Row) { return [e.id, e.target, e.kind, e.line_key, e.col_key] as (string | number)[]; }

// A repeated name inserted mid-file shifts every subsequent ordinal. Match
// unchanged suffixes and prefixes by ownership and spelling instead. This is
// only a fitting hint. Every new site is encoded from its actual coordinates.
function alignRefs(before: Row[], after: Row[]) {
  const groups = (rows: Row[]) => {
    const files = new Map<unknown, Row[]>();
    for (const r of rows) {
      if (!files.has(r.file_path)) files.set(r.file_path, []);
      files.get(r.file_path)!.push(r);
    }
    return files;
  };
  const previous = groups(before), pairs = new Map<Row, Row>();
  const order = (a: Row, b: Row) => Number(a.line) - Number(b.line) || Number(a.col) - Number(b.col);
  const same = (a: Row, b: Row) => a.from_node_id === b.from_node_id &&
    a.reference_kind === b.reference_kind && a.reference_name === b.reference_name;
  for (const [path, b] of groups(after)) {
    const a = previous.get(path);
    if (!a) continue;
    a.sort(order);
    b.sort(order);
    let j = a.length, k = b.length;
    while (j && k && same(a[j-1]!, b[k-1]!)) pairs.set(b[--k]!, a[--j]!);
    for (let i = 0; i < Math.min(j, k) && same(a[i]!, b[i]!); i++) pairs.set(b[i]!, a[i]!);
  }
  return pairs;
}

function visit(graph: Graph, fn: Visit, old?: Graph) {
  for (const table of ['nodes', 'edges', 'refs'] as const) {
    const key = (r: Row) => table === 'edges' ? JSON.stringify(edgeKey(r)) : table === 'refs' ? r : r.id;
    const prior = old && (table === 'refs' ? alignRefs(old.refs, graph.refs)
      : new Map(old[table].map(r => [key(r), r])));
    for (const r of graph[table]) {
      const path = (r.source_file_path ?? r.file_path) as string;
      const prev = prior?.get(key(r));
      if (table === 'nodes') {
        fn(r, path, 'start_line', 'start_column', prev);
        fn(r, path, 'end_line', 'end_column', prev);
      } else fn(r, path, 'line', 'col', prev);
    }
  }
}

// Flatten directly against the original anchors on every publish. A changed
// binding or an ambiguous match can cost a write, never an approximate location.
function fit(lines: Map<number, Run | undefined>): Runs | null {
  const ordered = [...lines.keys()].sort((a, b) => a - b);
  const runs: Runs = [];
  let prev = origin, last = Number.MIN_SAFE_INTEGER;
  for (const line of ordered) {
    const candidate = lines.get(line);
    if (!candidate || candidate[0] <= last) continue;
    const [key, , dc] = candidate;
    if (key !== prev[0] + (line - prev[1]) * STEP || dc !== prev[2]) {
      runs.push(candidate);
      prev = candidate;
    }
    last = key;
  }
  // A new site may lie inside a physical insertion with no old line.
  // Allocate in the reserved gap without moving the following fragment.
  let cursor = 0;
  last = Number.MIN_SAFE_INTEGER;
  const flat: Runs = [];
  for (const line of ordered) {
    const next = runs[cursor];
    if (next && next[1] === line) {
      if (next[0] <= last) return null;
      flat.push(next);
      cursor++;
      last = next[0];
    } else {
      const [key, first] = flat.at(-1) ?? origin;
      const occupied = last;
      last = key + (line - first) * STEP;
      if (next && last >= next[0]) {
        const available = next[0] - (next[1] - line);
        if (available <= occupied) return null;
        flat.push([available, line, 0]);
        last = available;
      }
    }
    if (flat.length > MAX_RUNS || !anchored(last)) return null;
  }
  return flat;
}

export function anchorRows(current: Graph & {files: Row[]}, old?: Graph, images?: Map<string, Runs>) {
  // Only journal images need inversion. Remote before-rows are already encoded.
  if (old && images) visit(old, (r, path, l, c) => {
    if (images.has(path)) encode(r, images.get(path)!, l, c);
  });
  const files = new Map<string, Map<number, Run | undefined>>();
  if (old) visit(current, (r, path, l, c, prev) => {
    const line = r[l];
    if (typeof line !== 'number') return;
    let lines = files.get(path);
    if (!lines) files.set(path, lines = new Map());
    if (!lines.has(line)) lines.set(line, undefined);
    if (!prev || !anchored(prev[l]) || lines.get(line)) return;
    const dc = typeof r[c] === 'number' && typeof prev[c] === 'number' ? r[c] - prev[c] : 0;
    lines.set(line, [prev[l], line, dc]);
  }, old);
  const maps = new Map<string, Runs>();
  let compactions = 0;
  for (const file of current.files) {
    const path = file.path as string;
    const runs = fit(files.get(path) ?? new Map());
    if (!runs) compactions++;
    maps.set(path, runs ?? []);
    file.position_map = JSON.stringify({v:1, runs:runs ?? []});
  }
  visit(current, (r, path, l, c) => {
    if (maps.has(path)) encode(r, maps.get(path)!, l, c);
  });
  return {maps, compactions};
}
