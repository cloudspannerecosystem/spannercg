/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * deleteFiles concurrency + marker-last regression.
 *
 * The sequential version processed 500-path chunks strictly one after
 * another (a 55K-file migration delete = ~550 chained round trips, 9 min on
 * the 10-node validation run), and deleted each chunk's files marker rows in
 * the SAME BatchWrite as its node/ref rows — groups commit unordered, so a
 * kill could land a file's marker delete before its node deletes and orphan
 * stale nodes forever (the re-diff sees no remote marker → "fresh file" →
 * nothing to delete).
 *
 * Pins, against a fake store with recorded/latched fakes:
 *  1. chunks are dispatched concurrently, bounded by SPANNERCG_DELETE_CONCURRENCY;
 *  2. every chunk's files-marker BatchWrite is issued only AFTER its data
 *     BatchWrite resolved (marker-last), under arbitrary interleaving;
 *  3. a chunk whose data stage fails never issues its marker delete, and
 *     deleteFiles rejects (convergence: the marker survives to re-enter the
 *     file into toDelete on retry).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { SpannerStore, getSpannerSchemaDDL } from '../src/db/spanner-store';

const savedEnv = process.env.SPANNERCG_DELETE_CONCURRENCY;
afterEach(() => {
  if (savedEnv === undefined) delete process.env.SPANNERCG_DELETE_CONCURRENCY;
  else process.env.SPANNERCG_DELETE_CONCURRENCY = savedEnv;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type RecordedGroup = { table: string; keys: unknown[] };
type BatchCall = { groups: RecordedGroup[]; at: number };

/** Fake store exposing exactly the surface deleteFiles touches. */
function makeFakeStore(opts?: {
  failDataForPath?: string;
}) {
  let seq = 0;
  const batchCalls: BatchCall[] = [];
  const dataResolvedForPath = new Set<string>();
  let activeChunks = 0;
  let maxActiveChunks = 0;
  let perChunkRefQueries = 0;
  const markerIssuedWithUnresolvedData: string[] = [];
  const failedMarkerPaths: string[] = [];

  const fake = {
    namesCache: null as unknown,
    statsCache: null as unknown,
    dominantCache: null as unknown,
    dropSearchShim() {},
    async readPrefixes() { return null; }, // exercise the scoped SQL fallback
    group(build: (g: { deleteRows: (t: string, keys: unknown[]) => void }) => void): RecordedGroup {
      let rec: RecordedGroup = { table: '', keys: [] };
      build({ deleteRows: (table, keys) => { rec = { table, keys }; } });
      return rec;
    },
    async q(sql: string, params: { keys: string[] }) {
      await sleep(1 + (seq++ % 3));
      if (sql.includes('FROM nodes')) {
        // Chunk entry point — the first read a chunk performs.
        activeChunks++;
        maxActiveChunks = Math.max(maxActiveChunks, activeChunks);
        return params.keys.flatMap((p) => [{ id: `${p}#a` }, { id: `${p}#b` }]);
      }
      if (sql.includes('FROM edges')) {
        // One cross-file incoming edge per doomed node, plus one edge whose
        // source also dies in this chunk (filtered out by the caller).
        return params.keys.flatMap((id) => [
          { id: `survivor.ts#x`, target: id, kind: 'calls', line_key: 1, col_key: 1 },
          { id, target: id, kind: 'references', line_key: 2, col_key: 2 },
        ]);
      }
      if (sql.includes('FROM unresolved_refs')) {
        perChunkRefQueries++;
        return params.keys.map((p) => ({ ref_id: `ref:${p}` }));
      }
      throw new Error(`unexpected query: ${sql}`);
    },
    async batchWrite(groups: RecordedGroup[]) {
      const tables = new Set(groups.map((g) => g.table));
      const isMarker = tables.has('files');
      if (isMarker) {
        // Marker-last invariant, checked at ISSUE time: the same paths' data
        // stage must already have resolved.
        expect(tables.size).toBe(1); // never mixed with data rows
        for (const p of groups.flatMap(g => g.keys as string[])) {
          if (!dataResolvedForPath.has(p)) markerIssuedWithUnresolvedData.push(p);
          if (opts?.failDataForPath && p === opts.failDataForPath) failedMarkerPaths.push(p);
        }
      }
      await sleep(1 + (seq++ % 3));
      if (!isMarker && tables.has('nodes')) {
        const paths = groups.filter((g) => g.table === 'nodes').flatMap(g => g.keys as string[]).map(key => key.replace(/#[ab]$/, ''));
        if (opts?.failDataForPath && paths.includes(opts.failDataForPath)) {
          throw new Error('injected data-stage failure');
        }
        for (const p of paths) dataResolvedForPath.add(p);
      }
      if (isMarker) activeChunks--; // chunk exit point
      batchCalls.push({ groups, at: Date.now() });
    },
    stats: () => ({
      batchCalls,
      maxActiveChunks: () => maxActiveChunks,
      perChunkRefQueries: () => perChunkRefQueries,
      markerIssuedWithUnresolvedData,
      failedMarkerPaths,
    }),
  };
  return Object.assign(Object.create(SpannerStore.prototype), fake) as typeof fake;
}

function runDeleteFiles(fake: ReturnType<typeof makeFakeStore>, paths: string[]) {
  return (SpannerStore.prototype.deleteFiles as (this: unknown, p: string[]) => Promise<void>).call(fake, paths);
}

// 4 chunks of 500 → enough to overlap without slowing the suite.
const paths = (n: number) => Array.from({ length: n }, (_, i) => `src/f${String(i).padStart(5, '0')}.ts`);

describe('deleteFiles concurrent dispatch', () => {
  it('runs chunks concurrently, bounded by SPANNERCG_DELETE_CONCURRENCY', async () => {
    process.env.SPANNERCG_DELETE_CONCURRENCY = '3';
    const fake = makeFakeStore();
    await runDeleteFiles(fake, paths(2000)); // 4 chunks
    const s = fake.stats();
    expect(s.maxActiveChunks()).toBeGreaterThanOrEqual(2); // actually parallel
    expect(s.maxActiveChunks()).toBeLessThanOrEqual(3); // bounded by the env cap
    expect(s.markerIssuedWithUnresolvedData).toEqual([]);
  });

  it('deletes every chunk marker-last: files rows go in their own request after the data stage', async () => {
    process.env.SPANNERCG_DELETE_CONCURRENCY = '6';
    const fake = makeFakeStore();
    const all = paths(1500); // 3 chunks
    await runDeleteFiles(fake, all);
    const s = fake.stats();
    expect(s.markerIssuedWithUnresolvedData).toEqual([]);
    // Every path's marker was deleted exactly once, and every path's data rows landed.
    const markerPaths = s.batchCalls
      .filter((c) => c.groups.some((g) => g.table === 'files'))
      .flatMap((c) => c.groups.flatMap(g => g.keys as string[]))
      .sort();
    expect(markerPaths).toEqual([...all].sort());
    // No BatchWrite ever mixes marker rows with data rows.
    for (const c of s.batchCalls) {
      const tables = new Set(c.groups.map((g) => g.table));
      if (tables.has('files')) expect(tables.size).toBe(1);
    }
  });

  it('a malformed SPANNERCG_DELETE_CONCURRENCY falls back to the default instead of spawning zero workers', async () => {
    // NaN regression (adversarial review): Math.max(1, Number('six')) = NaN,
    // Array.from({length: NaN}) = [] — zero workers, deleteFiles silently
    // succeeded having deleted NOTHING, and the follow-up push overwrote the
    // fingerprint markers, orphaning stale rows permanently.
    process.env.SPANNERCG_DELETE_CONCURRENCY = 'six';
    const fake = makeFakeStore();
    await runDeleteFiles(fake, paths(1000)); // 2 chunks
    const s = fake.stats();
    const markerPaths = s.batchCalls
      .filter((c) => c.groups.some((g) => g.table === 'files'))
      .flatMap((c) => c.groups.flatMap(g => g.keys as string[]));
    expect(markerPaths.length).toBe(1000); // every file actually deleted
    expect(s.markerIssuedWithUnresolvedData).toEqual([]);
  });

  it('a failed data stage never issues its marker delete and rejects the call', async () => {
    process.env.SPANNERCG_DELETE_CONCURRENCY = '2';
    const victim = 'src/f00600.ts'; // lives in chunk 2 of 3
    const fake = makeFakeStore({ failDataForPath: victim });
    await expect(runDeleteFiles(fake, paths(1500))).rejects.toThrow('injected data-stage failure');
    // The victim chunk's marker BatchWrite must never have been issued —
    // the surviving marker is what re-enters the file into toDelete.
    expect(fake.stats().failedMarkerPaths).toEqual([]);
    expect(fake.stats().markerIssuedWithUnresolvedData).toEqual([]);
  });

  it('queries unresolved_refs per chunk via indexed WHERE file_path IN UNNEST(@keys) without full-table scans', async () => {
    const ddl = getSpannerSchemaDDL();
    expect(
      ddl.some((stmt) =>
        /CREATE\s+INDEX\s+idx_unresolved_file_path\s+ON\s+unresolved_refs\s*\(\s*file_path\s*\)/i.test(stmt)
      )
    ).toBe(true);

    process.env.SPANNERCG_DELETE_CONCURRENCY = '4';
    const doomed = paths(1500); // 3 chunks of 500
    const fake = makeFakeStore();

    await runDeleteFiles(fake, doomed);
    const s = fake.stats();

    expect(s.perChunkRefQueries()).toBe(3); // 1 indexed lookup per 500-path chunk
    expect(s.markerIssuedWithUnresolvedData).toEqual([]);
  });
});
