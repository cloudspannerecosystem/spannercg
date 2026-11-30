/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Equivalence regression for the scoped restoreIncomingEdges: the previous
 * implementation loaded the ENTIRE nodes+edges tables into JS and filtered
 * (~3 min of the flat push floor at IntelliJ scale); the scoped version
 * queries per changed-node chunk. Over a randomized fixture, the scoped
 * result must equal the brute-force reference (the old algorithm, inlined
 * here) exactly — same edges, order-insensitive.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { restoreIncomingEdges } from '../src/db/spanner-push';
import type { Edge, Node, SpannerStore } from '../src/db/spanner-store';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('restoreIncomingEdges (scoped)', () => {
  it('matches the full-scan reference over a randomized graph', async () => {
    const seed = (Date.now() ^ process.pid) >>> 0;
    // eslint-disable-next-line no-console
    console.log(`[restore-equivalence] seed=${seed}`);
    const rnd = mulberry32(seed);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-restore-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const conn = DatabaseConnection.initialize(path.join(dir, 'spannercg.db'));
    cleanups.push(() => conn.close());
    const queries = new QueryBuilder((conn as unknown as { db: ConstructorParameters<typeof QueryBuilder>[0] }).db);

    // 40 files × 8 nodes; ~1200 random edges (some intra-file, some cross).
    const FILES = 40, PER = 8;
    const nodeIds: string[] = [];
    for (let f = 0; f < FILES; f++) {
      for (let n = 0; n < PER; n++) {
        const id = `n:${f}:${n}`;
        nodeIds.push(id);
        queries.insertNode({
          id, kind: 'function', name: `fn${f}_${n}`, qualifiedName: `f${f}.fn${n}`,
          filePath: `src/f${f}.ts`, language: 'typescript',
          startLine: n * 10 + 1, endLine: n * 10 + 5, startColumn: 0, endColumn: 1,
        } as unknown as Node);
      }
    }
    const edges: Array<{ source: string; target: string; line: number }> = [];
    for (let i = 0; i < 1200; i++) {
      const s = nodeIds[Math.floor(rnd() * nodeIds.length)]!;
      const t = nodeIds[Math.floor(rnd() * nodeIds.length)]!;
      if (s === t) continue;
      edges.push({ source: s, target: t, line: i + 1 });
    }
    queries.insertEdges(edges.map((e) => ({
      source: e.source, target: e.target, kind: 'calls', line: e.line,
      metadata: { resolvedBy: 'test', refName: 'x', confidence: 1 }, provenance: undefined,
    })) as unknown as Edge[]);

    // Changed set: 6 random files; changedNodeIds = their nodes.
    const changedFiles = new Set<string>();
    while (changedFiles.size < 6) changedFiles.add(`src/f${Math.floor(rnd() * FILES)}.ts`);
    const raw = (queries as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): unknown[] } } }).db;
    const changedNodeIds = new Set<string>(
      (raw.prepare(`SELECT id FROM nodes WHERE file_path IN (${[...changedFiles].map(() => '?').join(',')})`)
        .all(...changedFiles) as Array<{ id: string }>).map((r) => r.id)
    );

    // Brute-force reference — the OLD algorithm, verbatim semantics.
    const fileOf = new Map(
      (raw.prepare('SELECT id, file_path FROM nodes').all() as Array<{ id: string; file_path: string }>)
        .map((r) => [r.id, r.file_path] as [string, string])
    );
    const expected = new Set<string>();
    for (const r of raw.prepare('SELECT * FROM edges').all() as Array<Record<string, unknown>>) {
      if (!changedNodeIds.has(r.target as string)) continue;
      const sf = fileOf.get(r.source as string);
      if (sf === undefined || changedFiles.has(sf)) continue;
      expected.add(`${r.source}|${r.target}|${r.kind}|${r.line ?? ''}`);
    }

    // Scoped implementation under test, with a capturing fake store.
    const captured: Array<{ source: string; target: string; kind: string; line?: number }> = [];
    const fakeStore = {
      insertEdges: async (rows: Array<{ source: string; target: string; kind: string; line?: number }>) => {
        captured.push(...rows);
        return rows.length;
      },
    } as unknown as SpannerStore;
    const n = await restoreIncomingEdges(
      raw as never, fakeStore, changedNodeIds, changedFiles
    );

    const got = new Set(captured.map((e) => `${e.source}|${e.target}|${e.kind}|${e.line ?? ''}`));
    expect(got).toEqual(expected);
    expect(n).toBe(expected.size);
    expect(expected.size).toBeGreaterThan(0); // non-vacuous fixture
  });
});
