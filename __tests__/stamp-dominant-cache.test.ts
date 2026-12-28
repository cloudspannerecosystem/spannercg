/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Incrementally-maintained dominant-file stats (file_edge_stats).
 *
 * The dominant-file self-join costs 158s against IntelliJ's 6.4M-edge local
 * graph and ran on EVERY push (no-ops included) — the constant ~2m50s floor
 * the per-stage [push-timing] lines could not account for. The push now
 * maintains per-file in-file edge counts incrementally (absolute recomputes
 * for the push diff's changed ∪ removed set), seeds the table once, and
 * sample-verifies rows each push, rebuilding loudly on mismatch.
 *
 * ORACLE: after any sequence of graph mutations + recomputeFileEdgeStats
 * over the touched files, the table must equal a from-scratch rebuild.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { stampMetadata } from '../src/db/spanner-push';
import { SpannerStore } from '../src/db/spanner-store';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

type Raw = { prepare(sql: string): { run(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] } };

function graphFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-stats-'));
  const conn = DatabaseConnection.initialize(path.join(dir, 'spannercg.db'));
  cleanups.push(() => { conn.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const raw = (conn as unknown as { db: Raw }).db;
  const q = new QueryBuilder((conn as unknown as { db: ConstructorParameters<typeof QueryBuilder>[0] }).db);
  const insNode = raw.prepare(
    "INSERT INTO nodes (id, kind, name, qualified_name, file_path, start_line, end_line, start_column, end_column, language, is_exported, is_async, is_static, is_abstract, updated_at) VALUES (?, 'function', ?, ?, ?, 1, 2, 0, 0, 'typescript', 0, 0, 0, 0, 1)"
  );
  const insEdge = raw.prepare("INSERT INTO edges (source, target, kind) VALUES (?, ?, 'calls')");
  let n = 0;
  const addNode = (file: string): string => { const id = `n${n++}`; insNode.run(id, `fn${n}`, `${file}#fn${n}`, file); return id; };
  const addEdge = (src: string, tgt: string): void => { insEdge.run(src, tgt); };
  return { raw, q, addNode, addEdge };
}

const tableDump = (raw: Raw): string =>
  JSON.stringify(raw.prepare('SELECT file_path, infile_count FROM file_edge_stats ORDER BY file_path').all());

describe('stateless aggregate metadata', () => {
  function fixture() {
    const { q, addNode } = graphFixture();
    q.partialGraph = true;
    const metadata: Record<string, string> = {
      agg_graph_stats: '{"nodeCount":500}',
      agg_dominant_file: '{"filePath":"old.ts","edgeCount":30}',
      agg_file_order: '["old.ts","z.ts","deleted.ts","a.ts"]',
    };
    // Use the real aggregate readers with their normal fallback SQL.
    const store: SpannerStore = Object.assign(Object.create(SpannerStore.prototype), {
      getMetadata: async (k: string) => metadata[k] ?? null,
      setMetadata: async (k: string, v: string) => { metadata[k] = v; },
      stampMetadataAtomic: async (entries: Record<string, string>) => { Object.assign(metadata, entries); return true; },
      q: async (sql: string) => {
        if (sql.includes('AS node_count')) return [{ node_count: 501, edge_count: 600, file_count: 4 }];
        if (sql.includes('JOIN nodes')) return [{ file_path: 'z.ts', edge_count: 27 }];
        return [];
      },
    });
    return { q, addNode, store, metadata };
  }

  it('retains a complete publication on a no-op with zero hydrated nodes', async () => {
    const { q, store, metadata } = fixture();
    q.setMetadata('agg_graph_stats', '{"nodeCount":0}');
    const previous = { ...metadata };
    await stampMetadata(store, q, '/nope', []);
    expect(metadata).toMatchObject(previous);
    expect((await store.getStats()).nodeCount).toBe(500);
    expect((await store.getDominantFile())?.filePath).toBe('old.ts');
  });

  it('invalidates counts and merges changed files without reordering untouched dependencies', async () => {
    const { q, addNode, store, metadata } = fixture();
    addNode('a.ts'); // pulled dependency, first in scratch but last among untouched files
    addNode('old.ts');
    addNode('new.ts');
    await stampMetadata(store, q, '/nope', ['deleted.ts', 'old.ts', 'new.ts']);
    expect((await store.getStats()).nodeCount).toBe(501);
    expect((await store.getDominantFile())?.filePath).toBe('z.ts');
    expect(JSON.parse(metadata.agg_file_order!)).toEqual(['z.ts', 'a.ts', 'old.ts', 'new.ts']);
  });

  it('uses the walk fallback if no prior order is available and surfaces a failed invalidation', async () => {
    const { q, addNode, store, metadata } = fixture();
    metadata.agg_file_order = 'corrupt';
    addNode('new.ts');
    await stampMetadata(store, q, '/nope', ['new.ts']);
    expect(metadata.agg_file_order).toBe('[]');
    store.stampMetadataAtomic = async () => { throw new Error('write failed'); };
    await expect(stampMetadata(store, q, '/nope', ['a.ts'])).rejects.toThrow('write failed');
  });
});

describe('file_edge_stats incremental maintenance', () => {
  it('oracle: incremental recompute over touched files equals a from-scratch rebuild', () => {
    const { raw, q, addNode, addEdge } = graphFixture();
    // Three files: a.ts dominant (many in-file edges), b.ts a few, c.ts cross-file only.
    const a = Array.from({ length: 6 }, () => addNode('a.ts'));
    const b = Array.from({ length: 3 }, () => addNode('b.ts'));
    const c = Array.from({ length: 2 }, () => addNode('c.ts'));
    for (let i = 0; i < 5; i++) addEdge(a[i]!, a[i + 1] ?? a[0]!);
    addEdge(b[0]!, b[1]!);
    addEdge(c[0]!, a[0]!); // cross-file: counts for nobody
    expect(q.rebuildFileEdgeStats()).toBe(2); // c.ts has no in-file edges → no row

    // Mutations: b.ts gains in-file edges; a.ts loses its nodes (file removed).
    addEdge(b[1]!, b[2]!);
    addEdge(b[2]!, b[0]!);
    raw.prepare("DELETE FROM edges WHERE source IN (SELECT id FROM nodes WHERE file_path = 'a.ts')").run();
    raw.prepare("DELETE FROM nodes WHERE file_path = 'a.ts'").run();

    q.recomputeFileEdgeStats(['a.ts', 'b.ts']); // exactly the touched set
    const incremental = tableDump(raw);
    q.rebuildFileEdgeStats(); // from-scratch truth
    expect(incremental).toBe(tableDump(raw));
    expect(q.sampleVerifyFileEdgeStats()).toEqual([]);
  });

  it('stampMetadata seeds once, maintains incrementally, and stamps the current truth', async () => {
    const { q, addNode, addEdge } = graphFixture();
    const big = Array.from({ length: 30 }, () => addNode('src/core.ts'));
    for (let i = 0; i < 25; i++) addEdge(big[i]!, big[i + 1]!);
    const small = Array.from({ length: 3 }, () => addNode('src/util.ts'));
    addEdge(small[0]!, small[1]!);

    const remote = new Map<string, string>();
    const store = { setMetadata: async (k: string, v: string) => { remote.set(k, v); } } as unknown as SpannerStore;

    await stampMetadata(store, q, '/nope', ['src/core.ts', 'src/util.ts']); // empty table → seeds
    expect(JSON.parse(remote.get('agg_dominant_file')!)).toMatchObject({ filePath: 'src/core.ts', edgeCount: 25 });

    // core.ts grows OUT-OF-BAND (no sync names it) — an impossible state in
    // production, and exactly what the per-push sample-verify insurance is
    // for: with only 2 rows the sample covers the table, detects the drift,
    // and rebuilds. The stamped value self-heals instead of staying wrong.
    for (let i = 0; i < 5; i++) addEdge(big[i]!, big[i + 2]!);
    await stampMetadata(store, q, '/nope', []);
    expect(JSON.parse(remote.get('agg_dominant_file')!).edgeCount).toBe(30);
    // The normal path: a sync that names the file stamps the new truth.
    for (let i = 0; i < 3; i++) addEdge(big[i]!, big[i + 3]!);
    await stampMetadata(store, q, '/nope', ['src/core.ts']);
    expect(JSON.parse(remote.get('agg_dominant_file')!).edgeCount).toBe(33);
  });

  it('invalidates failed refreshes without copying local writer state into the remote fence', async () => {
    const { q } = graphFixture();
    const metadata: Record<string, string> = {
      publication_id: 'writing:current:123', 'writer_epoch:repo': '9',
      agg_dominant_file: 'null', agg_graph_stats: '{"nodeCount":500}', agg_file_order: '["old.ts"]',
    };
    const store = {
      setMetadata: async (k: string, v: string) => { metadata[k] = v; },
    } as unknown as SpannerStore;
    q.setMetadata('publication_id', 'ready:old');
    q.setMetadata('writer_epoch:repo', '1');
    const fail = (): never => { throw new Error('unavailable'); };
    q.getDominantFileFromStats = fail;
    q.getStats = fail;
    q.getFileOrderByRowid = fail;
    await stampMetadata(store, q, '/nope', ['new.ts']);
    expect(metadata).toMatchObject({
      publication_id: 'writing:current:123', 'writer_epoch:repo': '9',
      agg_dominant_file: '', agg_graph_stats: '', agg_file_order: '[]',
    });
    const write = store.setMetadata;
    store.setMetadata = async (k, v) => {
      if (k === 'agg_graph_stats') throw new Error('invalidation failed');
      await write(k, v);
    };
    await expect(stampMetadata(store, q, '/nope', ['new.ts'])).rejects.toThrow('invalidation failed');
  });

  it('sample-verify catches a corrupted row and triggers a rebuild', async () => {
    const { raw, q, addNode, addEdge } = graphFixture();
    const ns = Array.from({ length: 25 }, () => addNode('x.ts'));
    for (let i = 0; i < 22; i++) addEdge(ns[i]!, ns[i + 1]!);
    q.rebuildFileEdgeStats();
    raw.prepare("UPDATE file_edge_stats SET infile_count = 999 WHERE file_path = 'x.ts'").run(); // injected drift

    const remote = new Map<string, string>();
    const store = { setMetadata: async (k: string, v: string) => { remote.set(k, v); } } as unknown as SpannerStore;
    await stampMetadata(store, q, '/nope', ['unrelated.ts']); // small sync — verify path
    // The corrupted 999 must not survive: sample-verify rebuilt the table.
    expect(JSON.parse(remote.get('agg_dominant_file')!).edgeCount).toBe(22);
    expect(q.sampleVerifyFileEdgeStats()).toEqual([]);
  });
});
