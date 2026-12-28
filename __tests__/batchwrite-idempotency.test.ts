/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Unit suite for BatchWrite idempotency, deterministic `unresolved_refs` keys,
 * PK-table replay & partial-failure convergence, registry per-group mutation
 * budgeting (receipt-last split + reverse-order group application), and SCIP
 * `node_id` `STRING(64)` column safety (`T1`, `T2`, `F4(b)`, `F5`).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { SpannerStore } from '../src/db/spanner-store';
import {
  RegistryStore,
  PENDING_RECEIPT_FINGERPRINT,
  resolveRegistryMaxGroupMods,
} from '../src/registry/registry-store';
import { pushRegistry } from '../src/registry/registry-push';
import { createNodeAtDef } from '../src/extraction/scip-adapter';
import { parseScipSymbol, symbolHash } from '../src/registry/symbol-parser';
import type { SpannerConnectionProfile } from '../src/db/connection-profile';
import type { Node, Edge, FileRecord, UnresolvedReference } from '../src/types';
import type { QueryBuilder } from '../src/db/queries';

type MutationOp = 'insert' | 'upsert' | 'update' | 'replace' | 'deleteRows';

interface RecordedMutation {
  op: MutationOp;
  table: string;
  arg: unknown;
}

class FakeMutationGroup {
  readonly mutations: RecordedMutation[] = [];

  insert(table: string, rows: unknown): void {
    this.mutations.push({ op: 'insert', table, arg: rows });
  }
  upsert(table: string, rows: unknown): void {
    this.mutations.push({ op: 'upsert', table, arg: rows });
  }
  update(table: string, rows: unknown): void {
    this.mutations.push({ op: 'update', table, arg: rows });
  }
  replace(table: string, rows: unknown): void {
    this.mutations.push({ op: 'replace', table, arg: rows });
  }
  deleteRows(table: string, keys: unknown): void {
    this.mutations.push({ op: 'deleteRows', table, arg: keys });
  }
}

const CLOUD_PROFILE: SpannerConnectionProfile = {
  backend: 'cloud',
  project: 'test-project',
  instance: 'test-instance',
};

function serializeKeyPart(v: unknown): string {
  if (Buffer.isBuffer(v)) return `b:${v.toString('hex')}`;
  return `${typeof v}:${String(v)}`;
}

const TABLE_PK_COLS: Record<string, string[]> = {
  nodes: ['id'],
  edges: ['id', 'target', 'kind', 'line_key', 'col_key'],
  files: ['path'],
  file_contents: ['path'],
  unresolved_refs: ['ref_id'],
  name_segment_vocab: ['segment', 'name'],
  repos: ['repo_id'],
  registry_files: ['repo_id', 'file_path'],
  symbol_defs: ['repo_id', 'file_path', 'symbol_hash'],
  symbol_refs: ['repo_id', 'file_path', 'symbol_hash', 'edge_kind'],
  index_jobs: ['repo_id', 'job_id'],
};

/**
 * In-memory Spanner PK table simulator matching real Spanner BatchWrite
 * semantics:
 *  - `insert`: fails with `ALREADY_EXISTS (code 6)` if the PK already exists!
 *  - `upsert`: idempotently inserts or overwrites the PK (`code 0`).
 *  - `deleteRows`: idempotently removes matching PKs (`code 0`).
 */
class FakePkSpannerDb {
  readonly tables = new Map<string, Map<string, Record<string, unknown>>>();
  readonly allEmittedGroups: FakeMutationGroup[] = [];
  readonly requests: FakeMutationGroup[][] = [];
  reverseGroupOrder = false;
  replayFirstGroupInServer = false;
  ambiguousCommitOnUnresolvedRef = false;
  failStreamAfterCommitCount: number | null = null;
  transientFailFirstAttempt = false;
  private attemptCount = 0;

  private tableMap(table: string): Map<string, Record<string, unknown>> {
    let m = this.tables.get(table);
    if (!m) {
      m = new Map();
      this.tables.set(table, m);
    }
    return m;
  }

  private rowPk(table: string, row: Record<string, unknown>): string {
    const cols = TABLE_PK_COLS[table];
    if (!cols) throw new Error(`Unknown table ${table}`);
    return cols.map((c) => serializeKeyPart(row[c])).join('|');
  }

  private keyPk(key: unknown): string {
    if (Array.isArray(key)) return key.map(serializeKeyPart).join('|');
    return serializeKeyPart(key);
  }

  applyGroup(group: FakeMutationGroup): { code: number; message?: string } {
    // Stage within group so a group is atomic on failure.
    const stagedWrites: Array<{ table: string; pk: string; row: Record<string, unknown> | null }> = [];
    for (const m of group.mutations) {
      const tbl = this.tableMap(m.table);
      if (m.op === 'deleteRows') {
        const keys = Array.isArray(m.arg) ? m.arg : [m.arg];
        for (const k of keys) {
          stagedWrites.push({ table: m.table, pk: this.keyPk(k), row: null });
        }
        continue;
      }
      const rows = (Array.isArray(m.arg) ? m.arg : [m.arg]) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const pk = this.rowPk(m.table, r);
        if (m.op === 'insert' && tbl.has(pk)) {
          return { code: 6, message: `Row ${pk} in table ${m.table} already exists.` };
        }
        stagedWrites.push({ table: m.table, pk, row: { ...r } });
      }
    }
    for (const w of stagedWrites) {
      const tbl = this.tableMap(w.table);
      if (w.row === null) tbl.delete(w.pk);
      else tbl.set(w.pk, w.row);
    }
    return { code: 0 };
  }

  batchWriteAtLeastOnce(groups: FakeMutationGroup[]): NodeJS.ReadableStream {
    this.attemptCount++;
    this.requests.push([...groups]);
    for (const g of groups) this.allEmittedGroups.push(g);

    const ee = new EventEmitter();
    queueMicrotask(() => {
      if (this.transientFailFirstAttempt && this.attemptCount === 1) {
        ee.emit('error', Object.assign(new Error('14 UNAVAILABLE: transient transport reset'), { code: 14 }));
        return;
      }

      const order = groups.map((_, idx) => idx);
      if (this.reverseGroupOrder) order.reverse();

      let committedInThisStream = 0;
      for (const relIdx of order) {
        const g = groups[relIdx]!;
        let status = this.applyGroup(g);
        // Ambiguous commit on `unresolved_refs`: server applies the mutation to
        // the PK table (`code === 0`), then the stream drops BEFORE its ack is
        // emitted — forcing the client to resend an already-applied `unresolved_refs`
        // group on retry (reproduces `code 6 ALREADY_EXISTS` if `.insert()` were used!).
        if (
          status.code === 0 &&
          this.ambiguousCommitOnUnresolvedRef &&
          g.mutations[0]?.table === 'unresolved_refs'
        ) {
          this.ambiguousCommitOnUnresolvedRef = false;
          ee.emit('error', Object.assign(new Error('14 UNAVAILABLE: Connection dropped before ack'), { code: 14 }));
          return;
        }
        // Simulate server-side tablet-split replay of a group inside Spanner:
        if (status.code === 0 && this.replayFirstGroupInServer && relIdx === 0) {
          status = this.applyGroup(g);
        }
        ee.emit('data', { indexes: [relIdx], status });
        committedInThisStream++;

        if (
          this.failStreamAfterCommitCount !== null &&
          committedInThisStream >= this.failStreamAfterCommitCount
        ) {
          this.failStreamAfterCommitCount = null; // fire once
          ee.emit('error', Object.assign(new Error('14 UNAVAILABLE: stream interrupted mid-batch'), { code: 14 }));
          return;
        }
      }
      ee.emit('end');
    });
    return ee as unknown as NodeJS.ReadableStream;
  }

  table(name: string) {
    return {
      read: async (query: {
        index: string; columns: string[]; ranges: { startClosed: string[]; endClosed: string[] }[];
      }) => {
        const { index, columns, ranges } = query;
        expect(index).toBe(({ nodes: 'idx_nodes_file_line', edges: 'idx_edges_target_kind',
          unresolved_refs: 'idx_unresolved_file_path' } as Record<string, string>)[name]);
        const keys = new Set(ranges.map(({ startClosed, endClosed }) => {
          expect(startClosed).toEqual(endClosed);
          return startClosed[0];
        }));
        const field = name === 'edges' ? 'target' : 'file_path';
        const rows = [...this.tableMap(name).values()].filter(row => keys.has(String(row[field])));
        return [rows.map(row => Object.fromEntries(columns.map(c => [c, row[c]])))];
      },
    };
  }

  private purgeDrained = new Set<string>();

  async run(opts: { sql: string; params?: Record<string, unknown> }): Promise<[unknown[]]> {
    const sql = opts.sql;
    if (sql.includes('SELECT DISTINCT file_path FROM nodes WHERE file_path IN UNNEST')) {
      const paths = new Set((opts.params?.paths as string[]) ?? []);
      const distinct = new Set<string>();
      for (const r of this.tableMap('nodes').values()) {
        const fp = String(r.file_path);
        if (paths.has(fp)) distinct.add(fp);
      }
      return [[...distinct].map((file_path) => ({ file_path }))];
    }
    for (const tbl of ['symbol_refs', 'symbol_defs', 'registry_files', 'index_jobs']) {
      if (sql.includes(`FROM ${tbl} WHERE repo_id = @repo LIMIT`)) {
        if (this.purgeDrained.has(tbl)) return [[]];
        this.purgeDrained.add(tbl);
        const repo = String(opts.params?.repo ?? '');
        const rows = [...this.tableMap(tbl).values()]
          .filter((r) => r.repo_id === repo)
          .map((r) => ({
            ...r,
            ...(Buffer.isBuffer(r.symbol_hash)
              ? { symbol_hash: (r.symbol_hash as Buffer).toString('base64') }
              : {}),
          }));
        return [rows];
      }
    }
    return [[]];
  }

  async runTransactionAsync<T>(
    fn: (txn: { deleteRows: (table: string, keys: unknown[]) => void; commit: () => Promise<void> }) => Promise<T>,
  ): Promise<T> {
    return fn({
      deleteRows: (table, keys) => {
        const g = new FakeMutationGroup();
        g.deleteRows(table, keys);
        this.applyGroup(g);
      },
      commit: async () => {},
    });
  }

  async close(): Promise<void> {}
}

function makeFakeStores(): {
  fakeDb: FakePkSpannerDb;
  graphStore: SpannerStore;
  regStore: RegistryStore;
} {
  const fakeDb = new FakePkSpannerDb();
  const fakeMod = { MutationGroup: FakeMutationGroup };
  const fakeClient = { close: () => {} };
  const GraphCtor = SpannerStore as unknown as new (...args: unknown[]) => SpannerStore;
  const RegCtor = RegistryStore as unknown as new (...args: unknown[]) => RegistryStore;
  return {
    fakeDb,
    graphStore: new GraphCtor(fakeMod, fakeClient, fakeDb, CLOUD_PROFILE),
    regStore: new RegCtor(fakeMod, fakeClient, fakeDb, CLOUD_PROFILE),
  };
}

function sampleGraphBundle(): {
  nodes: Node[];
  edges: Edge[];
  refs: UnresolvedReference[];
  file: FileRecord;
} {
  const nodes: Node[] = [
    {
      id: 'function:00000000000000000000000000000001',
      kind: 'function',
      name: 'handleRequest',
      qualifiedName: 'pkg.handleRequest',
      filePath: 'pkg/handler.go',
      language: 'go',
      startLine: 10,
      endLine: 25,
      startColumn: 1,
      endColumn: 2,
      updatedAt: 1000,
    },
    {
      id: 'function:00000000000000000000000000000002',
      kind: 'function',
      name: 'helperFn',
      qualifiedName: 'pkg.helperFn',
      filePath: 'pkg/handler.go',
      language: 'go',
      startLine: 30,
      endLine: 40,
      startColumn: 1,
      endColumn: 2,
      updatedAt: 1000,
    },
  ];
  const edges: Edge[] = [
    {
      source: nodes[0]!.id,
      target: nodes[1]!.id,
      kind: 'calls',
      line: 15,
      column: 4,
      sourceFilePath: 'pkg/handler.go',
    },
  ];
  // Include two exact-duplicate unresolved refs at the same site + one distinct ref
  // to verify `dupOrdinal` preserves 1:1 count AND deterministic replay!
  const dupRef: UnresolvedReference = {
    fromNodeId: nodes[0]!.id,
    referenceName: 'ext. dialContext',
    referenceKind: 'call',
    line: 18,
    column: 6,
    filePath: 'pkg/handler.go',
    language: 'go',
  };
  const distinctRef: UnresolvedReference = {
    fromNodeId: nodes[0]!.id,
    referenceName: 'ext.closeConn',
    referenceKind: 'call',
    line: 20,
    column: 6,
    filePath: 'pkg/handler.go',
    language: 'go',
  };
  const file: FileRecord = {
    path: 'pkg/handler.go',
    contentHash: 'abc123',
    language: 'go',
    size: 512,
    modifiedAt: 1000,
    indexedAt: 1000,
    nodeCount: 2,
  };
  return { nodes, edges, refs: [dupRef, { ...dupRef }, distinctRef], file };
}

afterEach(() => {
  delete process.env.SPANNERCG_REGISTRY_MAX_GROUP_MODS;
  delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;
  delete process.env.SPANNERCG_BATCHWRITE_GROUPS;
});

it.each([5, 12])('uses SQL when indexed cleanup is unavailable (gRPC %i)', async (code) => {
  const { fakeDb, graphStore } = makeFakeStores();
  const bundle = sampleGraphBundle();
  await graphStore.storeFileBundles([bundle]);
  const missing = vi.fn().mockRejectedValue(Object.assign(new Error('unsupported index'), { code }));
  vi.spyOn(fakeDb, 'table').mockReturnValue({ read: missing });
  const run = vi.spyOn(fakeDb, 'run')
    .mockResolvedValueOnce([bundle.nodes.map(({ id }) => ({ id }))])
    .mockResolvedValueOnce([[]])
    .mockResolvedValueOnce([[...fakeDb.tables.get('unresolved_refs')!.values()]]);
  await graphStore.deleteFiles([bundle.file.path]);
  expect(run.mock.calls.map(([q]) => q.sql)).toEqual([
    'SELECT id FROM nodes WHERE file_path IN UNNEST(@keys)',
    'SELECT id, target, kind, line_key, col_key FROM edges WHERE target IN UNNEST(@keys)',
    'SELECT ref_id FROM unresolved_refs WHERE file_path IN UNNEST(@keys)',
  ]);
  expect(run.mock.calls.map(([q]) => q.params?.keys)).toEqual([
    [bundle.file.path], bundle.nodes.map(n => n.id), [bundle.file.path],
  ]);
  expect(fakeDb.tables.get('nodes')!.size).toBe(0);
  expect(fakeDb.tables.get('unresolved_refs')!.size).toBe(0);
});

it('retries an unavailable index read without switching to SQL', async () => {
  const { fakeDb, graphStore } = makeFakeStores();
  const bundle = sampleGraphBundle();
  await graphStore.storeFileBundles([bundle]);
  const unavailable = Object.assign(new Error('unavailable'), { code: 14 });
  const table = vi.spyOn(fakeDb, 'table').mockReturnValueOnce({
    read: vi.fn().mockRejectedValue(unavailable),
  });
  const run = vi.spyOn(fakeDb, 'run');
  await graphStore.deleteFiles([bundle.file.path]);
  expect(table.mock.calls.flat()).toEqual(['nodes', 'nodes', 'edges', 'unresolved_refs']);
  expect(run).not.toHaveBeenCalled();
  expect(fakeDb.tables.get('files')!.size).toBe(0);
});

it('keeps the file marker when a cleanup read fails permanently', async () => {
  const { fakeDb, graphStore } = makeFakeStores();
  const bundle = sampleGraphBundle();
  await graphStore.storeFileBundles([bundle]);
  const denied = vi.fn().mockRejectedValue(Object.assign(new Error('denied'), { code: 7 }));
  vi.spyOn(fakeDb, 'table').mockReturnValue({ read: denied });
  await expect(graphStore.deleteFiles([bundle.file.path])).rejects.toThrow('denied');
  expect(denied).toHaveBeenCalledOnce();
  expect(fakeDb.tables.get('files')!.size).toBe(1);
  expect(fakeDb.tables.get('nodes')!.size).toBe(2);
});

describe('T1: every BatchWrite path emits ONLY idempotent upsert/deleteRows mutations', () => {
  it('storeFileBundles, insertEdges, deleteFiles, putFileContents, pushFileBundles, and purgeRepo emit zero insert mutations', async () => {
    const { fakeDb, graphStore, regStore } = makeFakeStores();
    const bundle = sampleGraphBundle();

    await graphStore.storeFileBundles([bundle]);
    await graphStore.insertEdges([
      {
        source: bundle.nodes[1]!.id,
        target: bundle.nodes[0]!.id,
        kind: 'references',
        line: 33,
        column: 2,
        sourceFilePath: 'pkg/handler.go',
      },
    ]);
    await graphStore.putFileContents([
      { path: 'pkg/handler.go', content: 'package pkg\n', contentHash: 'abc123' },
    ]);
    await graphStore.deleteFiles(['pkg/handler.go']);
    expect(fakeDb.tables.get('nodes')!.size).toBe(0);
    expect(fakeDb.tables.get('unresolved_refs')!.size).toBe(0);

    const symA = symbolHash('go:mod:pkg/Alpha#');
    const symB = symbolHash('go:mod:pkg/Beta#');
    await regStore.pushFileBundles(
      'org/repo',
      [
        {
          path: 'pkg/handler.go',
          fingerprint: 'fp-1',
          defs: [{ symbolHash: symA, symbolNorm: 'go:mod:pkg/Alpha#', symbolFull: 'scip-go gomod mod v1 pkg/Alpha#', nodeId: bundle.nodes[0]!.id, kind: 'function' }],
          refs: [{ symbolHash: symB, symbolNorm: 'go:mod:pkg/Beta#', symbolFull: 'scip-go gomod mod v1 pkg/Beta#', edgeKind: 'calls', nodeId: bundle.nodes[0]!.id, occCount: 2, firstLine: 15 }],
        },
      ],
      ['pkg/old.go'],
      {
        defKeys: new Map([['pkg/old.go', [symB]]]),
        refKeys: new Map([['pkg/old.go', [{ hash: symA, edgeKind: 'calls' }]]]),
      },
    );

    // Seed an index_jobs row so purgeRepo exercises all 4 BatchWrite drain tables.
    fakeDb.applyGroup(
      Object.assign(new FakeMutationGroup(), {
        mutations: [{ op: 'upsert' as const, table: 'index_jobs', arg: { repo_id: 'org/repo', job_id: 'j1' } }],
      }),
    );
    await regStore.purgeRepo('org/repo');

    expect(fakeDb.allEmittedGroups.length).toBeGreaterThan(10);
    for (const g of fakeDb.allEmittedGroups) {
      expect(g.mutations.length).toBeGreaterThan(0);
      for (const m of g.mutations) {
        expect(['upsert', 'deleteRows']).toContain(m.op);
      }
    }
  });
});

describe('T2: PK-table BatchWrite replay, subset retry, and deterministicRefId', () => {
  it('F1 behavioral proof: ambiguous commit on unresolved_refs fails with code 6 under insert() and succeeds 1:1 with storeFileBundles()', async () => {
    // (a) Control check: verify FakePkSpannerDb fails with code 6 (ALREADY_EXISTS)
    // if an `insert` on `unresolved_refs` commits server-side before stream error
    // and is resent on retry (exact customer failure mode from 27e1e24):
    const controlDb = new FakePkSpannerDb();
    controlDb.ambiguousCommitOnUnresolvedRef = true;
    const rawInsertGroup = new FakeMutationGroup();
    rawInsertGroup.insert('unresolved_refs', { ref_id: 'fixed-uuid-1' });
    const { runBatchWriteChunkWithRetry } = await import('../src/db/batch-budget');
    await expect(
      runBatchWriteChunkWithRetry({
        label: 'Spanner',
        chunk: [rawInsertGroup],
        maxAttempts: 4,
        backoffMs: () => 1,
        openStream: (gs) => controlDb.batchWriteAtLeastOnce(gs),
      }),
    ).rejects.toThrow(/code 6.*already exists/);

    // (b) Production `storeFileBundles`: identical ambiguous commit on the first
    // `unresolved_refs` group resends ONLY uncommitted/unacked groups (`6` acked
    // node+vocab groups skipped, `3` ref groups sent on attempt 2, with ref#0
    // already present in the PK table!) and converges with exact count 3!
    const { fakeDb, graphStore } = makeFakeStores();
    fakeDb.ambiguousCommitOnUnresolvedRef = true;
    const bundle = sampleGraphBundle();
    await graphStore.storeFileBundles([bundle]);

    expect(fakeDb.requests[0]!.length).toBe(9); // 2 nodes + 4 vocab + 3 refs
    expect(fakeDb.requests[1]!.length).toBe(3); // ONLY the 3 unacknowledged ref groups resent!
    expect([...(fakeDb.tables.get('unresolved_refs')?.values() ?? [])]).toHaveLength(3);

    // Second full push keeps exact count 3 (proving F2 deterministicRefId + dupOrdinal):
    await graphStore.storeFileBundles([bundle]);
    expect([...(fakeDb.tables.get('unresolved_refs')?.values() ?? [])]).toHaveLength(3);
  });

  it('converges cleanly with exact 1:1 unresolved_refs count under server group replay + mid-stream UNAVAILABLE', async () => {
    const { fakeDb, graphStore } = makeFakeStores();
    fakeDb.replayFirstGroupInServer = true; // would fail with code 6 if `insert` were used!
    fakeDb.failStreamAfterCommitCount = 3;  // partial commit of first 3 groups in stage1, then UNAVAILABLE

    const bundle = sampleGraphBundle();
    await graphStore.storeFileBundles([bundle]);

    // Verify subset retry: stage1 has 2 nodes + 4 vocab + 3 refs = 9 groups;
    // attempt 1 committed 3 groups then failed, so attempt 2 sent ONLY 6 groups!
    expect(fakeDb.requests[0]!.length).toBe(9);
    expect(fakeDb.requests[1]!.length).toBe(6);

    const refRows = [...(fakeDb.tables.get('unresolved_refs')?.values() ?? [])];
    expect(refRows).toHaveLength(3); // 2 exact-duplicate refs (dupOrdinal 0 & 1) + 1 distinct ref

    // Calling storeFileBundles a second time (crash/heal replay) keeps exact count 3!
    await graphStore.storeFileBundles([bundle]);
    const refRowsAfterReplay = [...(fakeDb.tables.get('unresolved_refs')?.values() ?? [])];
    expect(refRowsAfterReplay).toHaveLength(3);
  });

  it('deterministicRefId produces RFC 9562 UUIDv8 keys sensitive to dupOrdinal and unclamped names', () => {
    const base: UnresolvedReference = {
      fromNodeId: 'function:deadbeef',
      referenceName: 'a'.repeat(2500) + '_suffixA',
      referenceKind: 'call',
      line: 42,
      column: 7,
      filePath: 'pkg/service.go',
      language: 'go',
    };
    const id0a = SpannerStore.deterministicRefId(base, 0);
    const id0b = SpannerStore.deterministicRefId({ ...base }, 0);
    const id1 = SpannerStore.deterministicRefId(base, 1);
    const idLongDiff = SpannerStore.deterministicRefId(
      { ...base, referenceName: 'a'.repeat(2500) + '_suffixB' },
      0,
    );

    expect(id0a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id0a).toBe(id0b);
    expect(id0a).not.toBe(id1);
    expect(id0a).not.toBe(idLongDiff);
  });
});

describe('F4(b): Registry per-group mutation budget, reverse-order safety, and fence-on-retry', () => {
  it('resolveRegistryMaxGroupMods defaults to 40,000 and clamps into [100, 60,000]', () => {
    expect(resolveRegistryMaxGroupMods({})).toBe(40_000);
    expect(resolveRegistryMaxGroupMods({ SPANNERCG_REGISTRY_MAX_GROUP_MODS: '10' })).toBe(100);
    expect(resolveRegistryMaxGroupMods({ SPANNERCG_REGISTRY_MAX_GROUP_MODS: '999999' })).toBe(60_000);
    expect(resolveRegistryMaxGroupMods({ SPANNERCG_REGISTRY_MAX_GROUP_MODS: 'not-a-number' })).toBe(40_000);
  });

  it('splits oversized files into bounded key-disjoint data groups BEFORE the receipt and converges under reverse-order execution', async () => {
    process.env.SPANNERCG_REGISTRY_MAX_GROUP_MODS = '100';
    const { fakeDb, regStore } = makeFakeStores();
    fakeDb.reverseGroupOrder = true;

    const mkHash = (i: number) => symbolHash(`go:mod:pkg/Sym${i}#`);
    // Seed 6 old defs (0..5) and 4 old refs (0..3) in fakeDb, plus old receipt 'fp-old'.
    for (let i = 0; i < 6; i++) {
      fakeDb.applyGroup(
        Object.assign(new FakeMutationGroup(), {
          mutations: [{ op: 'upsert' as const, table: 'symbol_defs', arg: { repo_id: 'r', file_path: 'zz_gen.go', symbol_hash: mkHash(i), symbol_norm: `s${i}` } }],
        }),
      );
    }
    for (let i = 0; i < 4; i++) {
      fakeDb.applyGroup(
        Object.assign(new FakeMutationGroup(), {
          mutations: [{ op: 'upsert' as const, table: 'symbol_refs', arg: { repo_id: 'r', file_path: 'zz_gen.go', symbol_hash: mkHash(100 + i), edge_kind: 'calls' } }],
        }),
      );
    }
    fakeDb.applyGroup(
      Object.assign(new FakeMutationGroup(), {
        mutations: [{ op: 'upsert' as const, table: 'registry_files', arg: { repo_id: 'r', file_path: 'zz_gen.go', fingerprint: 'fp-old' } }],
      }),
    );

    // Push 14 new defs (3..16, overlapping 3..5 and retiring 0..2) and 10 new refs (2..11, retiring 0..1).
    // Estimated mods = 3*2 + 2*2 + 14*11 + 10*14 + 3 = 307 > 100 -> forces multi-group split!
    const defs = Array.from({ length: 14 }, (_, idx) => {
      const n = idx + 3;
      return {
        symbolHash: mkHash(n),
        symbolNorm: `go:mod:pkg/Sym${n}#`,
        symbolFull: `scip-go gomod mod v1 pkg/Sym${n}#`,
        nodeId: `function:${String(n).padStart(32, '0')}`,
        kind: 'function',
      };
    });
    const refs = Array.from({ length: 10 }, (_, idx) => {
      const n = idx + 2;
      return {
        symbolHash: mkHash(100 + n),
        symbolNorm: `go:mod:pkg/Ref${n}#`,
        symbolFull: `scip-go gomod mod v1 pkg/Ref${n}#`,
        edgeKind: 'calls',
        nodeId: `function:${String(n).padStart(32, '0')}`,
        occCount: 1,
        firstLine: n,
      };
    });
    const existing = {
      defKeys: new Map([['zz_gen.go', Array.from({ length: 6 }, (_, i) => mkHash(i))]]),
      refKeys: new Map([['zz_gen.go', Array.from({ length: 4 }, (_, i) => ({ hash: mkHash(100 + i), edgeKind: 'calls' }))]]),
    };

    // (1) Crash after request 2 (sentinel `__pending__` + preReceiptDataGroups landed, final receipt NOT yet written):
    process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER = '2';
    await expect(
      regStore.pushFileBundles('r', [{ path: 'zz_gen.go', fingerprint: 'fp-new', defs, refs }], [], existing),
    ).rejects.toThrow(/SPANNERCG_TEST_REGISTRY_FAIL_AFTER tripped after 2 requests/);

    const receiptAfterCrash = [...(fakeDb.tables.get('registry_files')?.values() ?? [])][0];
    expect(receiptAfterCrash?.fingerprint).toBe(PENDING_RECEIPT_FINGERPRINT); // sentinel receipt written; final receipt NOT updated prematurely!

    // Verify every emitted group respected MAX_GROUP_MODS = 100:
    for (const g of fakeDb.allEmittedGroups) {
      let mods = 0;
      for (const m of g.mutations) {
        const count = Array.isArray(m.arg) ? m.arg.length : 1;
        if (m.op === 'deleteRows') mods += count * 2;
        else if (m.table === 'symbol_defs') mods += count * 11;
        else if (m.table === 'symbol_refs') mods += count * 14;
        else if (m.table === 'registry_files') mods += count * 3;
      }
      expect(mods).toBeLessThanOrEqual(100);
    }

    // (2) Heal on re-run without FAIL_AFTER (still applying groups in reverse order!):
    delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;
    const currentDefKeys = [...(fakeDb.tables.get('symbol_defs')?.values() ?? [])].map((r) => r.symbol_hash as Buffer);
    const currentRefKeys = [...(fakeDb.tables.get('symbol_refs')?.values() ?? [])].map((r) => ({
      hash: r.symbol_hash as Buffer,
      edgeKind: String(r.edge_kind),
    }));
    await regStore.pushFileBundles(
      'r',
      [{ path: 'zz_gen.go', fingerprint: 'fp-new', defs, refs }],
      [],
      { defKeys: new Map([['zz_gen.go', currentDefKeys]]), refKeys: new Map([['zz_gen.go', currentRefKeys]]) },
    );

    expect([...(fakeDb.tables.get('symbol_defs')?.values() ?? [])]).toHaveLength(14);
    expect([...(fakeDb.tables.get('symbol_refs')?.values() ?? [])]).toHaveLength(10);
    expect([...(fakeDb.tables.get('registry_files')?.values() ?? [])][0]?.fingerprint).toBe('fp-new');
  });

  it('purges partial symbol_defs/symbol_refs when a brand-new oversized file crashes mid-push and is deleted before retry', async () => {
    process.env.SPANNERCG_REGISTRY_MAX_GROUP_MODS = '100';
    const { fakeDb, regStore } = makeFakeStores();
    (regStore as unknown as { ensureRepo: () => Promise<void> }).ensureRepo = async () => {};
    (regStore as unknown as { getRegistryFiles: (repoId: string) => Promise<Map<string, string>> }).getRegistryFiles =
      async (repoId: string) => {
        const out = new Map<string, string>();
        for (const row of fakeDb.tables.get('registry_files')?.values() ?? []) {
          if (row.repo_id === repoId) out.set(String(row.file_path), String(row.fingerprint));
        }
        return out;
      };
    (regStore as unknown as {
      getExistingSymbolKeys: (repoId: string, paths: string[]) => Promise<{
        defKeys: Map<string, Buffer[]>;
        refKeys: Map<string, Array<{ hash: Buffer; edgeKind: string }>>;
      }>;
    }).getExistingSymbolKeys = async (repoId: string, paths: string[]) => {
      const target = new Set(paths);
      const defKeys = new Map<string, Buffer[]>();
      const refKeys = new Map<string, Array<{ hash: Buffer; edgeKind: string }>>();
      for (const row of fakeDb.tables.get('symbol_defs')?.values() ?? []) {
        if (row.repo_id === repoId && target.has(String(row.file_path))) {
          const p = String(row.file_path);
          if (!defKeys.has(p)) defKeys.set(p, []);
          defKeys.get(p)!.push(row.symbol_hash as Buffer);
        }
      }
      for (const row of fakeDb.tables.get('symbol_refs')?.values() ?? []) {
        if (row.repo_id === repoId && target.has(String(row.file_path))) {
          const p = String(row.file_path);
          if (!refKeys.has(p)) refKeys.set(p, []);
          refKeys.get(p)!.push({ hash: row.symbol_hash as Buffer, edgeKind: String(row.edge_kind) });
        }
      }
      return { defKeys, refKeys };
    };

    let fileExistsLocally = true;
    const validId = 'function:33333333333333333333333333333333';
    const fakeQueries = {
      getAllFiles: () =>
        fileExistsLocally
          ? [{ path: 'huge_new.go', contentHash: 'h-new', language: 'go', size: 100, modifiedAt: 1, indexedAt: 1, nodeCount: 12 }]
          : [],
      getScipDefsByFile: () =>
        Array.from({ length: 12 }, (_, i) => ({
          symbolFull: `scip-go gomod m v1 pkg/HugeDef${i}#`,
          nodeId: validId,
          kind: 'function',
        })),
      getScipExtRefsByFile: () =>
        Array.from({ length: 8 }, (_, i) => ({
          symbolFull: `scip-go gomod dep v1 dep/HugeRef${i}#`,
          edgeKind: 'calls',
          nodeId: validId,
          occCount: 1,
          firstLine: i + 1,
        })),
    } as unknown as QueryBuilder;
    const fakeRaw = { prepare: () => ({ all: () => [] }) };

    // Crash after sentinel receipt + preReceiptDataGroups commit, BEFORE mainGroups final receipt:
    process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER = '2';
    await expect(
      pushRegistry({ raw: fakeRaw, queries: fakeQueries, store: regStore, repoId: 'org/repo', graphDatabase: 'cg-test' }),
    ).rejects.toThrow(/SPANNERCG_TEST_REGISTRY_FAIL_AFTER tripped after 2 requests/);
    delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;

    expect((fakeDb.tables.get('symbol_defs')?.size ?? 0)).toBe(12);
    expect((fakeDb.tables.get('symbol_refs')?.size ?? 0)).toBe(8);
    expect([...(fakeDb.tables.get('registry_files')?.values() ?? [])][0]?.fingerprint).toBe(PENDING_RECEIPT_FINGERPRINT);

    // File is deleted/excluded locally before the next run -> sentinel receipt places it in `removed`!
    fileExistsLocally = false;
    const cleanupRes = await pushRegistry({
      raw: fakeRaw,
      queries: fakeQueries,
      store: regStore,
      repoId: 'org/repo',
      graphDatabase: 'cg-test',
    });
    expect(cleanupRes.filesRemoved).toBe(1);
    expect(fakeDb.tables.get('symbol_defs')?.size ?? 0).toBe(0);
    expect(fakeDb.tables.get('symbol_refs')?.size ?? 0).toBe(0);
    expect(fakeDb.tables.get('registry_files')?.size ?? 0).toBe(0);
  });

  it('re-runs beforeRequest (epoch fence) before retry attempts on transient stream errors', async () => {
    const { fakeDb, regStore } = makeFakeStores();
    fakeDb.transientFailFirstAttempt = true;
    let fenceChecks = 0;

    await regStore.pushFileBundles(
      'r',
      [{ path: 'a.go', fingerprint: 'fp1', defs: [], refs: [] }],
      [],
      { defKeys: new Map(), refKeys: new Map() },
      async () => { fenceChecks++; },
    );

    expect(fenceChecks).toBe(2); // once for attempt 1 (UNAVAILABLE), once before retry attempt 2!
  });
});

describe('F5: SCIP nodeAtDef skips synthetic file:<path> nodes and pushRegistry guards STRING(64)', () => {
  it('createNodeAtDef never binds a SCIP symbol definition to a kind="file" container node', () => {
    const deepPath = 'staging/src/k8s.io/apiserver/pkg/admission/plugin/cel/composition.go';
    const fileNodeId = `file:${deepPath}`;
    expect(fileNodeId.length).toBeGreaterThan(64);

    const fileNode: Node = {
      id: fileNodeId,
      kind: 'file',
      name: 'composition',
      qualifiedName: deepPath,
      filePath: deepPath,
      language: 'go',
      startLine: 1,
      endLine: 200,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 1,
    };
    const fnNode: Node = {
      id: 'function:11111111111111111111111111111111',
      kind: 'function',
      name: 'composition',
      qualifiedName: 'cel.composition',
      filePath: deepPath,
      language: 'go',
      startLine: 2,
      endLine: 20,
      startColumn: 1,
      endColumn: 1,
      updatedAt: 1,
    };

    const sym = 'scip-go gomod k8s.io/apiserver v0.30.0 `k8s.io/apiserver/pkg/admission/plugin/cel`/composition().';
    const lookupBoth = createNodeAtDef(
      () => ({ relPath: deepPath, line: 0 }), // defLine = 1 -> exact match on fileNode.startLine!
      () => [fileNode, fnNode],
    );
    expect(lookupBoth(sym)?.id).toBe(fnNode.id);

    const lookupOnlyFile = createNodeAtDef(
      () => ({ relPath: deepPath, line: 0 }),
      () => [fileNode],
    );
    expect(lookupOnlyFile(sym)).toBeNull();
  });

  it('pushRegistry filters out any legacy >64-byte nodeId before writing symbol_defs/symbol_refs', async () => {
    const { fakeDb, regStore } = makeFakeStores();
    (regStore as unknown as { ensureRepo: () => Promise<void> }).ensureRepo = async () => {};
    (regStore as unknown as { getRegistryFiles: () => Promise<Map<string, string>> }).getRegistryFiles = async () => new Map();
    (regStore as unknown as { getExistingSymbolKeys: () => Promise<{ defKeys: Map<string, Buffer[]>; refKeys: Map<string, never[]> }> }).getExistingSymbolKeys =
      async () => ({ defKeys: new Map(), refKeys: new Map() });

    const validId = 'function:22222222222222222222222222222222';
    const oversizedId = `file:${'deep/'.repeat(15)}target.go`;
    expect(oversizedId.length).toBeGreaterThan(64);

    const fakeQueries = {
      getAllFiles: () => [{ path: 'a.go', contentHash: 'h1', language: 'go', size: 10, modifiedAt: 1, indexedAt: 1, nodeCount: 1 }],
      getScipDefsByFile: () => [
        { symbolFull: 'scip-go gomod m v1 pkg/BadDef#', nodeId: oversizedId, kind: 'file' },
        { symbolFull: 'scip-go gomod m v1 pkg/GoodDef#', nodeId: validId, kind: 'function' },
      ],
      getScipExtRefsByFile: () => [
        { symbolFull: 'scip-go gomod dep v1 dep/BadRef#', edgeKind: 'calls', nodeId: oversizedId, occCount: 1, firstLine: 3 },
        { symbolFull: 'scip-go gomod dep v1 dep/GoodRef#', edgeKind: 'calls', nodeId: validId, occCount: 2, firstLine: 5 },
      ],
    } as unknown as QueryBuilder;
    const fakeRaw = { prepare: () => ({ all: () => [] }) };

    const res = await pushRegistry({
      raw: fakeRaw,
      queries: fakeQueries,
      store: regStore,
      repoId: 'org/repo',
      graphDatabase: 'cg-test',
    });

    expect(res.defRows).toBe(1);
    expect(res.refRows).toBe(1);
    expect(res.skippedNodeIds).toBe(2);
    const storedDefs = [...(fakeDb.tables.get('symbol_defs')?.values() ?? [])];
    const storedRefs = [...(fakeDb.tables.get('symbol_refs')?.values() ?? [])];
    expect(storedDefs.map((d) => d.node_id)).toEqual([validId]);
    expect(storedRefs.map((r) => r.node_id)).toEqual([validId]);
    expect(parseScipSymbol('scip-go gomod m v1 pkg/GoodDef#')).not.toBeNull();
  });
});
