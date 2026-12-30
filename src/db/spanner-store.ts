/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Cloud Spanner implementation of the async `GraphStore` driver interface —
 * the READ path (phase 2 of docs/design/spanner-backend.md).
 *
 * Design constraints this file answers to:
 * - Spanner is a network database: every query is a round trip, so the
 *   traversal-facing methods are the batched ones (`getNodesByIds`,
 *   `getEdgesForNodes`) and callers are expected to use them per BFS level,
 *   never per node.
 * - Ordering contract: `getEdgesForNodes` returns each direction ordered
 *   `(node, kind, …)` — the same kind-first order the SQLite composite
 *   indexes produce. Traversal dedups parallel edges by "first edge per node
 *   wins", so kind order is behavior, not cosmetics (a synthesized
 *   `calls`/heuristic edge must win over a plain `references` edge).
 *   Within `(node, kind)` the tiebreak is the PK (target, line, col) rather
 *   than SQLite's insertion rowid — deterministic, and no consumer depends
 *   on within-kind order.
 * - The schema (schema.spanner.sql) stores edges INTERLEAVED in their source
 *   node with the parent-key column named `id`; every edge SELECT aliases
 *   `id AS source` so the row shape the mappers see matches SQLite's.
 * - Full-text search is ported in phase 4. Until then `searchNodes` is an
 *   honest LIKE-based interim (exact > prefix > substring), which is enough
 *   for the exact/prefix probes the read-path parity tests exercise — NOT
 *   bm25 parity.
 *
 * The @google-cloud/spanner client is lazy-required so simply importing this
 * module (e.g. from the driver barrel) never loads grpc; constructing a
 * store without the dependency installed fails with an actionable message.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { anchored, anchorRows, decode, encode, edgeKey, parseRuns, type Runs } from './position-map';
import { positionMaps, symbolIdentity } from '../extraction/extraction-version';
import {
  Node,
  Edge,
  NodeKind,
  EdgeKind,
  Language,
  FileRecord,
  SearchOptions,
  SearchResult,
  GraphStats,
  UnresolvedReference,
} from '../types';
import type { GraphStore } from './driver';
import {
  chunkByBudget,
  estimateUtf8Bytes,
  resolveByteBudget,
  withByteMeter,
  SPANNER_REQUEST_HARD_LIMIT,
  isRetryableSpannerError,
  jitteredBackoffMs,
  runBatchWriteChunkWithRetry,
  type GroupTargetMeta,
} from './batch-budget';
import { SpannerBackendError } from '../errors';
import { isLowValueFile } from './queries';
import { SearchShim, ShimNodeRow } from './search-shim';

/**
 * Spanner caps every index key at 8,192 BYTES (table and secondary index
 * alike), and generated/minified code produces identifiers far past that —
 * observed on intellij-community: a 43,013-byte reference_name landed in
 * idx_unresolved_from_name and killed the entire push. Clamp every indexed
 * string at the row-mapping choke point. Deterministic (pure truncation), so
 * sync and fresh index map to identical remote rows; local SQLite keeps the
 * exact value — only the pathological tail is lost remotely, and no real
 * code identifier is anywhere near the budget.
 */
export function clampIndexedString(s: string, maxBytes = 2000): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = s.slice(0, maxBytes); // UTF-16→UTF-8 is ≥1 byte per code unit, so this only overshoots
  while (Buffer.byteLength(out, 'utf8') > maxBytes) {
    const over = Buffer.byteLength(out, 'utf8') - maxBytes;
    out = out.slice(0, -Math.max(1, Math.ceil(over / 4)));
  }
  // Never end on a lone high surrogate (a slice can split a pair).
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}
import { splitIdentifierSegments } from '../search/identifier-segments';
import { kindBonus, nameMatchBonus, scorePathRelevance } from '../search/query-utils';
import { parseQuery, boundedEditDistance } from '../search/query-parser';
import {
  toConnectionProfile,
  type SpannerBackendKind,
  type SpannerConnectionProfile,
} from './connection-profile';
import {
  createSpannerClient,
  ensureProfileHealthy,
  loadSpannerClient,
  loadSpannerModule,
  recordProfileRpcError,
  releaseTransaction,
  withOmniHealthWatch,
  type SpannerClient,
  type SpannerDatabase,
  type SpannerDatabaseAdminClient,
  type SpannerInstance,
  type SpannerModule,
  type SpannerMutationGroup,
  type SpannerRwTransaction,
} from './spanner-client';

import { graphPlacement, graphTables, sharedGraphDDL, sharedMutations, sharedQuery } from './shared-graph';

export {
  createSpannerClient,
  loadSpannerClient,
  loadSpannerModule,
  type SpannerClient,
  type SpannerDatabase,
  type SpannerDatabaseAdminClient,
  type SpannerInstance,
  type SpannerModule,
  type SpannerMutationGroup,
  type SpannerRwTransaction,
};

/** Connection coordinates for one project database. */
export interface SpannerStoreOptions {
  /** Backend kind ('cloud' for Google Cloud Spanner, or 'omni' for local Spanner Omni). */
  backend: SpannerBackendKind;
  /** GCP project id. Falls back to the client's ADC default when omitted. */
  gcpProjectId?: string;
  /** Spanner instance id, e.g. `spannercg-spanner` or `default`. */
  instance: string;
  /** Database id, e.g. `cg-myrepo-1a2b3c4d`. */
  database: string;
  /** Required for an explicitly shared graph placement. */
  repoId?: string;
  /** Local Spanner Omni endpoint (`host:port` on loopback, e.g. `localhost:15000`).
   *  Connects PLAINTEXT with no credentials — local loopback only. */
  endpoint?: string;
}

/**
 * The Spanner DDL statements for a SpannerCG project database, read from
 * schema.spanner.sql (which copy-assets ships next to this file in dist/).
 * Statements are `;`-separated with `--` line comments stripped.
 */
export function getSpannerSchemaDDL(): string[] {
  const schemaPath = path.join(__dirname, 'schema.spanner.sql');
  let raw = fs.readFileSync(schemaPath, 'utf8');
  // Only new experimental databases. Never trust a digest supplied by a writer.
  if (process.env.SPANNERCG_STORED_DIGEST === '1') {
    raw = raw.replace('CREATE TABLE graph_segments (', `CREATE TABLE graph_segments (
  payload_digest STRING(64) AS (LOWER(TO_HEX(SHA256(payload)))) STORED,`);
  }
  const noComments = raw
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  return noComments
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Row shapes coming back from Spanner (json: true). */
interface SpannerNodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  language: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  docstring: string | null;
  signature: string | null;
  visibility: string | null;
  is_exported: boolean | null;
  is_async: boolean | null;
  is_static: boolean | null;
  is_abstract: boolean | null;
  decorators: string | null;
  type_parameters: string | null;
  return_type: string | null;
  file_seq: number;
  updated_at: number;
}

interface SpannerEdgeRow {
  source: string;
  target: string;
  kind: string;
  line: number | null;
  col: number | null;
  provenance: string | null;
  metadata: string | null;
}

interface SpannerFileRow {
  position_map?: string | null;
  path: string;
  content_hash: string;
  language: string;
  size: number;
  modified_at: number;
  indexed_at: number;
  node_count: number | null;
  errors: string | null;
}

function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/**
 * Inline an integer into SQL. LIMIT/OFFSET require INT64, but the client
 * sends plain JS numbers as FLOAT64 params — inlining sidesteps the type
 * mismatch. Only ever used for internal numeric knobs (limits, offsets),
 * never user strings; Math.trunc + Number guard keeps it injection-proof.
 */
function intLit(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`non-finite SQL integer: ${n}`);
  return String(Math.trunc(n));
}

// SQLite lower()/NOCASE folds ASCII only. Spanner's Unicode index retrieves
// a superset, which must be filtered before scoring or exposing exact hits.
const sqliteFold = (name: string) => name.replace(/[A-Z]/g, c => c.toLowerCase());

function rowToNode(row: SpannerNodeRow): Node {
  return {
    id: row.id,
    kind: row.kind as NodeKind,
    name: row.name,
    qualifiedName: row.qualified_name,
    filePath: row.file_path,
    language: row.language as Language,
    startLine: row.start_line,
    endLine: row.end_line,
    startColumn: row.start_column,
    endColumn: row.end_column,
    docstring: row.docstring ?? undefined,
    signature: row.signature ?? undefined,
    visibility: row.visibility as Node['visibility'], // null passes through — matches SQLite's mapper
    isExported: row.is_exported === true,
    isAsync: row.is_async === true,
    isStatic: row.is_static === true,
    isAbstract: row.is_abstract === true,
    decorators: row.decorators ? safeJsonParse(row.decorators, undefined) : undefined,
    typeParameters: row.type_parameters ? safeJsonParse(row.type_parameters, undefined) : undefined,
    returnType: row.return_type ?? undefined,
    updatedAt: row.updated_at,
  };
}

function rowToEdge(row: SpannerEdgeRow): Edge {
  return {
    source: row.source,
    target: row.target,
    kind: row.kind as EdgeKind,
    metadata: row.metadata ? safeJsonParse(row.metadata, undefined) : undefined,
    line: row.line ?? undefined,
    column: row.col ?? undefined,
    provenance: (row.provenance ?? undefined) as Edge['provenance'],
  };
}

function rowToFileRecord(row: SpannerFileRow): FileRecord {
  return {
    path: row.path,
    contentHash: row.content_hash,
    ...(row.position_map != null ? {positionMap: row.position_map} : {}),
    language: row.language as Language,
    size: row.size,
    modifiedAt: row.modified_at,
    indexedAt: row.indexed_at,
    nodeCount: row.node_count ?? 0,
    errors: row.errors ? safeJsonParse(row.errors, undefined) : undefined,
    scipDocHash: (row as { scip_doc_hash?: string | null }).scip_doc_hash ?? undefined,
    extractorVersion: (row as { extractor_version?: string | null }).extractor_version ?? undefined,
  };
}

/** Every non-generated, non-tokenlist column of `nodes` — explicit because
 *  `SELECT *` would also return the stored generated column `name_lower`
 *  (harmless) but keeping the projection pinned makes row shapes stable. */
const NODE_COLS =
  'id, kind, name, qualified_name, file_path, language, start_line, end_line, ' +
  'start_column, end_column, docstring, signature, visibility, is_exported, ' +
  'is_async, is_static, is_abstract, decorators, type_parameters, return_type, ' +
  'file_seq, updated_at';

// The optional generated column in docs/examples/search-row-v1.sql stores
// the same projection in one wire cell. Preserve nulls and escaped strings.
function unpackSearchRows(rows: { search_row_v1: string | null }[]): ShimNodeRow[] | null {
  const columns = NODE_COLS.split(', ');
  const result: ShimNodeRow[] = [];
  for (const { search_row_v1 } of rows) {
    if (!search_row_v1) return null;
    const values = safeJsonParse<unknown>(search_row_v1, null);
    if (!Array.isArray(values) || values.length !== columns.length ||
        ![6, 7, 8, 9, 20, 21].every(i => Number.isSafeInteger(values[i]))) return null;
    const row: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i++) row[columns[i]!] = values[i];
    result.push(row as unknown as ShimNodeRow);
  }
  return result;
}

/** Edge projection: the interleave parent-key column `id` IS the source. */
const EDGE_COLS = 'id AS source, target, kind, line, col, provenance, metadata, source_file_path';

/** Logical graph row counts include cascades. Auxiliary rows cover file
 * markers, source bodies and vocabulary. Bytes are estimated before retries. */
export interface PatchStats {
  base: 'journal' | 'remote';
  beforeRows: number;
  afterRows: number;
  upserts: number;
  /** Existing keys rewritten with locations only, excluded from upserts. */
  relocations?: number;
  positionMaps?: number;
  compactions?: number;
  deletes: number;
  auxiliary: number;
  estimatedBytes: number;
  groups: number;
  fallback?: string;
}

export type GraphPatch = (group: SpannerMutationGroup) => void;
export type CommitPatch = (apply: GraphPatch) => Promise<boolean>;

// Disjoint from legacy nonnegative columns and the -1 NULL sentinel.
const OCCURRENCE_TAG = -2;
const relationship = (e: Edge) => JSON.stringify([e.source, e.target, e.kind]);

// Assign ranks in source order, independent of SQL scan order. Keep the input
// order intact for queue cursors and stable ties between duplicate references.
function occurrenceSlots<T extends {line?: number; column?: number}>(rows: T[], group: (r: T) => string) {
  const next = new Map<string, number>();
  const slots = new Array<number>(rows.length);
  const order = rows.map((_, i) => i).sort((i, j) =>
    (rows[i]!.line ?? -1) - (rows[j]!.line ?? -1) || (rows[i]!.column ?? -1) - (rows[j]!.column ?? -1));
  for (const i of order) {
    const key = group(rows[i]!);
    const n = next.get(key) ?? 0;
    slots[i] = n;
    next.set(key, n + 1);
  }
  return slots;
}

export class SpannerStore implements GraphStore {
  /**
   * Set once a closed-subgraph prefetch has overflowed its size cap, so later
   * requests skip a neighbourhood query whose result would be discarded again.
   * Lives here (per-process, per-database) rather than on the per-request
   * batching wrapper; a push reopens the store and resets it.
   */
  closurePrefetchUnprofitable = false;

  /** Per-process monotonic ordering counter for `unresolved_refs.seq`
   *  (`getUnresolvedRefs` orders by `seq, ref_id` for deterministic tie-breaks). */
  private refSeq = 0;

  /** Project-name tokens down-weighted in search ranking (#720) — in-process
   *  state, mirroring QueryBuilder.setProjectNameTokens. */
  private projectNameTokens: Set<string> = new Set();

  /** Graph stats, cached per process — 4 aggregate scans that answer the same
   *  thing between pushes (the graph is immutable then). Promise-typed so
   *  concurrent callers share one in-flight computation; invalidated by every
   *  write, alongside namesCache. Serving processes never write, so for them
   *  this lasts the process lifetime. */
  private statsCache: Promise<GraphStats> | null = null;

  /**
   * In-memory SQLite FTS5 search index over this graph's nodes — EXACT
   * SQLite search parity (see search-shim.ts). Built once per process from
   * one full-nodes fetch when a ranked search first needs it.
   * Resolves null when disabled (SPANNERCG_NO_SEARCH_SHIM=1) or the build
   * failed — callers then keep the server-side search path. Dropped on every
   * write, like the other immutable-graph caches.
   */
  private searchShimPromise: Promise<SearchShim | null> | null = null;

  private async fileOrder(): Promise<string[] | null> {
    const raw = await this.getMetadata('agg_file_order').catch(() => null);
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
  }

  // Preserve SQLite rowid tie breaks even before the search index exists.
  private async inFileOrder(rows: SpannerNodeRow[]) {
    return rows.length < 2 ? rows : SearchShim.ordered(rows, await this.fileOrder());
  }

  /** Closed prefix ranges bind the repository on every pooled read. Even
   *  an unrestricted node scan is restricted to that repository in a pool. */
  private async readPrefixes<T>(
    table: 'nodes' | 'edges' | 'unresolved_refs' | 'graph_segments',
    columns: string[],
    by?: { index?: string; keys: string[] }
  ): Promise<T[] | null> {
    if (by && !by.keys.length) return [];
    const scope = this.repoId ? [this.repoId] : [];
    const prefixes = by ? by.keys.map(key => [...scope, key]) : [scope];
    try {
      await this.ensureReady();
      const source = this.db.table(this.repoId ? 'pool_' + table : table);
      const [rows] = await withOmniHealthWatch(this.profile, () => source.read({
        columns,
        index: by?.index,
        ...(by || this.repoId
          ? { ranges: prefixes.map(key => ({ startClosed: key, endClosed: key })) }
          : { all: true as const }),
        json: true,
        gaxOptions: { timeout: SpannerStore.RPC_TIMEOUT_MS },
      }));
      return rows as T[];
    } catch (err) {
      this.onRpcError(err);
      // Old schemas, column grants or unsupported native reads can still
      // use scoped SQL. Leave deadlines and transient errors to the caller.
      const failure = SpannerStore.asBackendError(err);
      if ([3, 5, 7, 9, 12].includes(failure.grpcCode ?? -1)) return null;
      throw failure;
    }
  }

  private async searchRows(): Promise<ShimNodeRow[]> {
    if (process.env.SPANNERCG_SEARCH_ROW_V1 === '1') {
      const rows = await this.readPrefixes<{ search_row_v1: string | null }>('nodes', ['search_row_v1']);
      const decoded = rows && unpackSearchRows(rows);
      if (decoded) return this.physicalRows(decoded);
    } else {
      const rows = await this.readPrefixes<ShimNodeRow>('nodes', NODE_COLS.split(', '));
      if (rows) return this.physicalRows(rows);
    }
    // An oversized row invalidates the entire projection. Never combine
    // rows from two different read timestamps.
    return this.q<ShimNodeRow>(`SELECT ${NODE_COLS} FROM nodes`);
  }

  /** Kick off the background shim build (idempotent). */
  startSearchShim(): void {
    if (this.searchShimPromise) return;
    if (process.env.SPANNERCG_NO_SEARCH_SHIM === '1') {
      this.searchShimPromise = Promise.resolve(null);
      return;
    }
    this.searchShimPromise = (async (): Promise<SearchShim | null> => {
      try {
        // No size gate: the shim ALWAYS builds, so exact-parity search holds
        // at every scale. Storage tiers by size instead (SearchShim.build):
        // in-memory under 250k symbols, throwaway temp file beyond — flat
        // ~15-40MB RSS either way at large scale. The only paths that skip
        // the shim are SPANNERCG_NO_SEARCH_SHIM=1 and an FTS5-less runtime.
        const [rows, fileOrder] = await Promise.all([
          this.searchRows(),
          this.fileOrder(),
        ]);
        const shim = SearchShim.build(rows, fileOrder);
        shim.setProjectNameTokens(this.projectNameTokens);
        return shim;
      } catch (e) {
        // No FTS5 in this runtime, or the fetch failed — the Spanner SEARCH
        // path still answers every query, just without exact-parity ranking.
        // LOUD on purpose: at large-graph scale the fallback is drastically
        // slower and ranks differently, so a silent downgrade reads as
        // "spannercg is broken" (measured: it turned sub-second explores
        // into multi-minute ones before anyone knew why).
        console.error(
          '[SpannerCG] Search-index build FAILED — falling back to server-side approximate search ' +
          '(slower on small instances; ranking may differ from local indexes). Reason: ' +
          (e instanceof Error ? e.message : String(e))
        );
        return null;
      }
    })();
  }

  /** Build the shim only for operations requiring search semantics. */
  private shimQB(): Promise<SearchShim | null> {
    this.startSearchShim();
    return this.searchShimPromise!;
  }

  /** True when the exact-parity search shim is (or becomes) available.
   *  The memory mirror routes its search family through the shim when so —
   *  still fully local, but byte-identical to SQLite instead of FTS-lite. */
  async hasSearchShim(): Promise<boolean> {
    return (await this.shimQB()) !== null;
  }

  private dropSearchShim(): void {
    this.positions.clear();
    this.covered.clear();
    const p = this.searchShimPromise;
    this.searchShimPromise = null;
    p?.then((s) => s?.close()).catch(() => undefined);
  }

  /** Distinct symbol names, cached for the fuzzy fallback; invalidated by
   *  every write (storeFileBundles / deleteFiles). */
  private namesCache: string[] | null = null;
  /** In-flight guard so concurrent fuzzy fallbacks share ONE scan (the
   *  distinct-name query is expensive and was measured running 4x/request). */
  private namesCacheInFlight: Promise<string[]> | null = null;

  setProjectNameTokens(tokens: Set<string>): void {
    this.projectNameTokens = tokens;
    // Late-bind onto an already-built (or in-flight) search shim, so ranking
    // boosts see the same tokens no matter which finished first.
    this.searchShimPromise?.then((s) => s?.setProjectNameTokens(tokens)).catch(() => undefined);
  }

  getProjectNameTokens(): Set<string> {
    return this.projectNameTokens;
  }

  private constructor(
    private readonly mod: SpannerModule,
    private readonly client: SpannerClient,
    private readonly db: SpannerDatabase,
    private readonly profile: SpannerConnectionProfile,
    private readonly repoId?: string
  ) {}

  private statement(sql: string, params?: Record<string, unknown>) {
    return this.repoId ? sharedQuery(this.repoId, sql, params) : { sql, params };
  }

  private get metadataTable() {
    return this.repoId ? 'pool_project_metadata' : 'project_metadata';
  }

  private metadataRow(key: string, value: string, updated_at = Date.now()) {
    return { key, value, updated_at, ...(this.repoId ? { repo_id: this.repoId } : {}) };
  }

  private async ensureReady(): Promise<void> {
    await ensureProfileHealthy(this.profile);
  }

  private onRpcError(err: unknown): void {
    recordProfileRpcError(this.profile, err);
  }

  /** Open a store on an EXISTING project database. */
  static open(opts: SpannerStoreOptions): SpannerStore {
    const { database, repoId } = graphPlacement(opts.database, opts.repoId);
    const mod = loadSpannerModule();
    const profile = toConnectionProfile(opts);
    const client = createSpannerClient(profile, { mod });
    const db = client.instance(profile.instance).database(database);
    return new SpannerStore(mod, client, db, profile, repoId);
  }

  /**
   * Create the project database (with the SpannerCG schema) and open a store
   * on it. Slow — Spanner DDL is an async long-running operation (seconds to
   * minutes); `spannercg init --backend spanner` owns the UX for that.
   */
  static async create(opts: SpannerStoreOptions): Promise<SpannerStore> {
    const { database, repoId } = graphPlacement(opts.database, opts.repoId);
    const mod = loadSpannerModule();
    const profile = toConnectionProfile(opts);
    const client = createSpannerClient(profile, { mod });
    const db = client.instance(profile.instance).database(database);
    await ensureProfileHealthy(profile);
    // Validated: both Google Cloud Spanner and Spanner Omni accept the full
    // schema including TOKENLIST columns and search index in a single DDL.
    try {
      const schema = getSpannerSchemaDDL();
      const [, operation] = await db.create({ schema: repoId ? sharedGraphDDL(schema) : schema });
      await operation.promise();
    } catch (err) {
      recordProfileRpcError(profile, err);
      throw err;
    }
    return new SpannerStore(mod, client, db, profile, repoId);
  }

  private async hasSegmentTable(): Promise<boolean> {
    const [rows] = await this.db.run({
      sql: 'SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = @name',
      params: {name: this.repoId ? 'pool_graph_segments' : 'graph_segments'},
    });
    return rows.length > 0;
  }

  /** Drop verification must also detect orphaned uploads with no committed root. */
  async hasStoredSegments(): Promise<boolean> {
    await this.ensureReady();
    return await this.hasSegmentTable() && (await this.q('SELECT 1 AS one FROM graph_segments LIMIT 1')).length > 0;
  }

  /** Idempotent, child-first purge. Invalidate the schema stamp first so
   * a retry after a partial failure cannot attach to half a graph. */
  async purgeSharedGraph(repoId: string): Promise<void> {
    if (!this.repoId || repoId !== this.repoId) throw new Error('Repository scope mismatch');
    await this.ensureReady();
    if (!this.db.runPartitionedUpdate) throw new Error('Missing partitioned DML support');
    for (const table of graphTables) {
      // Pools created before the opt-in format have no segment table.
      if (table === 'graph_segments' && !await this.hasSegmentTable()) continue;
      await this.db.runPartitionedUpdate({
        sql: `DELETE FROM pool_${table} WHERE repo_id = @repo`, params: { repo: repoId },
      });
    }
  }

  /** Drop the underlying database. The Spanner analog of `removeDatabaseFiles`. */
  async dropDatabase(): Promise<void> {
    if (this.repoId) throw new Error('Cannot drop a shared database');
    await this.ensureReady();
    try {
      await this.db.delete();
    } catch (err) {
      this.onRpcError(err);
      throw err;
    }
  }

  /**
   * Pre-split a table so a bulk load parallelizes from the first write. A
   * freshly created table is a single split — every write lands on one
   * server until load-based splitting reacts (minutes into a big load).
   * Keys are full or prefix PRIMARY KEY values, ascending. The caller must
   * treat failure as advisory: local Spanner Omni may not
   * implement AddSplitPoints, and a missing split point costs only warm-up
   * time. Split points expire on the server after the documented default
   * (currently 10 days) — long past any load. Returns the number added.
   */
  async addSplitPoints(table: string, keys: string[][]): Promise<number> {
    if (this.repoId) return 0;
    const points = keys.filter((k) => k.length > 0);
    if (points.length === 0) return 0;
    await this.ensureReady();
    const admin = this.client.getDatabaseAdminClient?.();
    const database = this.db.formattedName_;
    if (!admin || !database) {
      throw new Error('AddSplitPoints is unavailable on this client/endpoint');
    }
    // One SplitPoints entry per boundary — the server rejects multiple keys
    // in one entry ("has N keys in request while allowed are 1"; verified
    // live 2026-08-14 despite the proto's `repeated Key keys`). Split-point
    // processing is quota'd PER MINUTE, scaled to instance size (a 100-PU
    // instance allows 1/min). On quota: shrink to single-point requests,
    // then pace by the minute window, bounded by a deadline — partial
    // pre-splitting is still a win, and the caller treats this as advisory.
    const deadline =
      Date.now() + Math.max(0, Number(process.env.SPANNERCG_SPLIT_MAX_WAIT_MS ?? 360_000));
    const isSplitQuota = (e: unknown): boolean =>
      (e as { code?: number }).code === 8 && /split point/i.test((e as Error).message ?? '');
    let added = 0;
    let queue = points;
    let batch = Math.min(queue.length, 100);
    while (queue.length > 0) {
      const chunk = queue.slice(0, batch);
      try {
        await admin.addSplitPoints({
          database,
          splitPoints: chunk.map((parts) => ({
            table,
            keys: [{ keyParts: { values: parts.map((v) => ({ stringValue: v })) } }],
          })),
        });
        added += chunk.length;
        queue = queue.slice(chunk.length);
        batch = Math.min(queue.length, 100);
      } catch (e) {
        this.onRpcError(e);
        if (!isSplitQuota(e) || Date.now() >= deadline) {
          if (added > 0) return added; // partial pre-split still helps
          throw e;
        }
        if (batch > 1) {
          batch = 1; // quota counts points, not requests — shrink first
        } else {
          await new Promise((r) => setTimeout(r, 61_000)); // next minute window
        }
      }
    }
    return added;
  }

  async close(): Promise<void> {
    this.dropSearchShim();
    await this.db.close();
    this.client.close();
  }

  /** Per-RPC deadline (ms). Without one, a wedged gRPC stream waits FOREVER —
   *  measured: two runaway graph-query legs parked an explore for 45+ minutes
   *  at 0% CPU, and a dropped idle channel turned the same hang into a silent
   *  process exit. Every read goes through here, so every read is bounded. */
  private static readonly RPC_TIMEOUT_MS = Number(process.env.SPANNERCG_SPANNER_RPC_TIMEOUT_MS ?? 120_000);

  private static readonly isTransient = isRetryableSpannerError;

  /** Parse a positive-integer env knob. Number()/Math.max silently turn a
   *  typo ('six', '6x') into NaN, and Array.from({length: NaN}) spawns ZERO
   *  workers — for a concurrency knob that means the loop it gates silently
   *  never runs (adversarial review: a no-op deleteFiles followed by a
   *  fingerprint-overwriting push orphans stale rows permanently). */
  private static envConcurrency(name: string, def: number, max = 32): number {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(1, Math.trunc(n)));
  }

  // Scoped to the same immutable graph as the search shim. Literal rows from
  // older writers never require a map probe. Fetch misses by owner, not site.
  private readonly positions = new Map<string, Runs>();

  // Remember only which selectors have all their owners cached, never their
  // results. Any eviction invalidates that proof. Bulk reads still batch maps.
  private readonly covered = new Set<string>();
  private legacyFiles = false;

  private cachePositions(path: string, runs: Runs) {
    if (this.positions.size >= 4096) {
      this.covered.clear();
      this.positions.delete(this.positions.keys().next().value!);
    }
    this.positions.set(path, runs);
  }

  private async positionRuns(paths: Set<string>) {
    const maps = new Map<string, Runs>();
    const missing: string[] = [];
    for (const path of paths) {
      const hit = this.positions.get(path);
      if (hit) maps.set(path, hit);
      else missing.push(path);
    }
    for (const keys of chunkByBudget(missing, p => Buffer.byteLength(p), 512, 1 << 20)) {
      const files = await this.q<{path: string; position_map: string}>(
        'SELECT path, position_map FROM files WHERE path IN UNNEST(@keys)', {keys});
      for (const file of files) {
        const runs = parseRuns(file.position_map);
        maps.set(file.path, runs);
        this.cachePositions(file.path, runs);
      }
    }
    if (maps.size !== paths.size) throw Error('Missing position map for anchored graph rows');
    return maps;
  }

  // Fetch the map at the same read timestamp as the first adjacency,
  // point lookup or queue page. LEFT JOIN keeps dangling edges and makes
  // missing receipts detectable. Both tables go through sharedQuery.
  private async located<T>(columns: string, from: string, where: string,
    params?: Record<string, unknown>, owner: 'file_path' | 'source_file_path' | 'e.source_file_path' = 'file_path', key?: string): Promise<T[]> {
    const plain = () => this.q<T>(`SELECT ${columns} FROM ${from} ${where}`, params);
    if (this.legacyFiles || (key && this.covered.has(key))) return plain();
    const neighbor = owner === 'e.source_file_path';
    const receipt = '(SELECT path, position_map FROM files)';
    let rows: T[];
    try {
      rows = await this.rawQuery<T>(
        `SELECT ${columns}, f.position_map AS owner_map` + (neighbor ? ', g.position_map AS neighbor_map' : '') +
        ` FROM ${from} LEFT JOIN ${receipt} f ON f.path = ${owner} ` +
        (neighbor ? `LEFT JOIN ${receipt} g ON g.path = n.file_path ` : '') + where, params);
    } catch (e) {
      // An old literal-only database has no position_map column.
      if (!(e instanceof SpannerBackendError) || ![3, 5].includes(e.grpcCode ?? -1) ||
          !/position_map/i.test(e.message)) throw e;
      this.legacyFiles = true;
      return plain();
    }
    const result = await this.physicalRows(rows, true);
    if (key && this.positions.size < 4096) {
      if (this.covered.size >= 4096) this.covered.clear();
      this.covered.add(key);
    }
    return result;
  }

  private async physicalRows<T>(rows: T[], joined = false): Promise<T[]> {
    const data = rows as Record<string, unknown>[];
    const first = data[0];
    if (!first || !('start_line' in first || 'line' in first || 'handler_line' in first)) return rows;
    const paths = new Set<string>();
    const inline = new Map<string, Runs>();
    const need = (path: string, value: unknown) => {
      if (joined && !paths.has(path)) {
        const runs = parseRuns(value);
        inline.set(path, runs);
        this.cachePositions(path, runs);
      }
      paths.add(path);
    };
    for (const r of data) {
      if (anchored(r.start_line) || anchored(r.line)) need((r.source_file_path ?? r.file_path) as string, r.owner_map);
      if (anchored(r.n_start_line)) need(r.n_file_path as string, r.neighbor_map);
      if (anchored(r.handler_line)) paths.add(r.handler_file as string);
    }
    if (!paths.size) return rows;
    const maps = joined ? inline : await this.positionRuns(paths);
    for (const r of data) {
      if (anchored(r.start_line)) {
        const map = maps.get(r.file_path as string)!;
        decode(r, map, 'start_line', 'start_column');
        decode(r, map, 'end_line', 'end_column');
      }
      if (anchored(r.line)) decode(r, maps.get((r.source_file_path ?? r.file_path) as string)!, 'line', 'col');
      if (anchored(r.n_start_line)) {
        const map = maps.get(r.n_file_path as string)!;
        decode(r, map, 'n_start_line', 'n_start_column');
        decode(r, map, 'n_end_line', 'n_end_column');
      }
      if (anchored(r.handler_line)) decode(r, maps.get(r.handler_file as string)!, 'handler_line', 'handler_column');
    }
    return rows;
  }

  private async q<T>(sql: string, params?: Record<string, unknown>): Promise<T[]> {
    return this.physicalRows(await this.rawQuery<T>(sql, params));
  }

  private async rawQuery<T>(sql: string, params?: Record<string, unknown>): Promise<T[]> {
    try {
      await this.ensureReady();
      const [rows] = await withOmniHealthWatch(this.profile, () =>
        this.db.run({
          ...this.statement(sql, params),
          json: true,
          gaxOptions: { timeout: SpannerStore.RPC_TIMEOUT_MS },
        })
      );
      return rows as T[];
    } catch (err) {
      this.onRpcError(err);
      throw SpannerStore.asBackendError(err);
    }
  }

  /** Streaming counterpart of q(): rows are delivered to `onBatch` in bounded
   *  batches AS THEY ARRIVE from Spanner instead of buffering the whole result
   *  set. Peak memory is one batch regardless of result size — the
   *  volume-heavy hydrate reads (a mega-repo pull can be hundreds of thousands
   *  of rows) ride this so they never hold the full result as JS objects,
   *  which was both the hydrate RSS spike and a giant GC-pressure source.
   *  Returns per-read stats for the [hydrate-timing] instrumentation:
   *  row count, time to first row (network+server), and cumulative time spent
   *  inside onBatch (client-side processing). */
  private async streamQ<T>(
    sql: string,
    params: Record<string, unknown> | undefined,
    onBatch: (rows: T[]) => void,
    batchSize = 2000,
    timeoutMs = SpannerStore.RPC_TIMEOUT_MS,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    try {
      await this.ensureReady();
    } catch (err) {
      this.onRpcError(err);
      throw SpannerStore.asBackendError(err);
    }
    const t0 = Date.now();
    let firstRowMs = 0, procMs = 0, count = 0;
    let batch: T[] = [];
    const flush = async () => {
      const start = Date.now();
      onBatch(await this.physicalRows(batch));
      procMs += Date.now() - start;
      batch = [];
    };
    const stream = this.db.runStream({
      ...this.statement(sql, params), json: true, gaxOptions: { timeout: timeoutMs },
    });
    try {
      for await (const row of stream) {
        if (!count++) firstRowMs = Date.now() - t0;
        batch.push(row as T);
        if (batch.length >= batchSize) await flush();
      }
      if (batch.length) await flush();
      return {rows: count, firstRowMs, procMs};
    } catch (err) {
      this.onRpcError(err);
      throw SpannerStore.asBackendError(err);
    }
  }

  /** Stream node rows matching any of `names` (the hydrate candidates read —
   *  the single biggest pull at mega scale). Batches arrive converted. */
  streamNodesByNames(
    names: string[],
    onBatch: (nodes: Node[]) => void,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (names.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name IN UNNEST(@names)`,
      { names: [...new Set(names)] },
      (rows) => onBatch(rows.map(rowToNode)),
    );
  }

  /** Stream all node rows of the given files (hydrate oldNodes read). */
  streamNodesByFilePaths(
    paths: string[],
    onBatch: (nodes: Node[]) => void,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (paths.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path IN UNNEST(@paths)`,
      { paths },
      (rows) => onBatch(rows.map(rowToNode)),
    );
  }

  /** Stream node rows by id (hydrate incomingSrc / retryFrom / implNodes). */
  streamNodesByIds(
    ids: string[],
    onBatch: (nodes: Node[]) => void,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (ids.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE id IN UNNEST(@ids)`,
      { ids: [...new Set(ids)] },
      (rows) => onBatch(rows.map(rowToNode)),
    );
  }

  /** Stream scip-verified override edges sourced from the given node ids (the
   *  hydrate's final, delta-scoped overrides pull). */
  streamVerifiedOverridesBySourceIds(
    ids: string[],
    onBatch: (edges: Edge[]) => void,
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (ids.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<SpannerEdgeRow>(
      `SELECT ${EDGE_COLS} FROM edges
       WHERE id IN UNNEST(@ids) AND kind = 'overrides' AND provenance = 'scip'`,
      { ids: [...new Set(ids)] },
      (rows) => onBatch(rows.map(rowToEdge)),
    );
  }

  /** Wrap a client/gRPC failure in the typed error the MCP layer classifies
   *  as success-shaped guidance. Non-Error throwables pass through stringified. */
  private static asBackendError(err: unknown): SpannerBackendError {
    if (err instanceof SpannerBackendError) return err;
    const code = (err as { code?: number }).code;
    const msg = err instanceof Error ? err.message : String(err);
    const wrapped = new SpannerBackendError(msg, typeof code === 'number' ? code : undefined);
    const omniHealthCode = (err as { omniHealthCode?: string })?.omniHealthCode;
    if (omniHealthCode !== undefined) {
      Object.assign(wrapped, { omniHealthCode });
    }
    return wrapped;
  }

  // --- node lookups ---

  async getNodeById(id: string): Promise<Node | null> {
    const rows = await this.located<SpannerNodeRow>(
      NODE_COLS, 'nodes', 'WHERE id = @id', { id }, 'file_path', 'node:' + id
    );
    return rows[0] ? rowToNode(rows[0]) : null;
  }

  async getNodesByIds(ids: readonly string[]): Promise<Map<string, Node>> {
    const out = new Map<string, Node>();
    if (ids.length === 0) return out;
    const rows = await this.located<SpannerNodeRow>(
      NODE_COLS, 'nodes', 'WHERE id IN UNNEST(@ids)', { ids: [...new Set(ids)] }
    );
    const byId = new Map<string, Node>();
    for (const row of rows) byId.set(row.id, rowToNode(row));
    // Requested-ids iteration order — the cross-layer contract (see the
    // local QueryBuilder.getNodesByIds); UNNEST returns PK order, which
    // differs from SQLite's row order and from the batching memo's.
    for (const id of ids) {
      if (out.has(id)) continue;
      const n = byId.get(id);
      if (n) out.set(id, n);
    }
    return out;
  }

  /** All node ids — the memory mirror's bulk-load key set (§7). */
  async getAllNodeIds(): Promise<string[]> {
    const rows = await this.q<{ id: string }>('SELECT id FROM nodes');
    return rows.map((r) => r.id);
  }

  async getNodesByFile(filePath: string): Promise<Node[]> {
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path = @p ORDER BY start_line`,
      { p: filePath }
    );
    return rows.map(rowToNode);
  }

  async getNodesByKind(kind: NodeKind): Promise<Node[]> {
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE kind = @k`,
      { k: kind }
    );
    return rows.map(rowToNode);
  }

  async getNodesByName(name: string): Promise<Node[]> {
    const shim = await this.searchShimPromise;
    if (shim) return shim.qb.getNodesByName(name);
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name = @n ORDER BY file_path, start_line, kind, id`,
      { n: name }
    );
    return rows.map(rowToNode);
  }

  /** Many exact names in ONE query, grouped by name — the batched form of
   *  repeated `getNodesByName` (the per-token symbol resolution pattern). */
  async getNodesByNames(names: string[]): Promise<Map<string, Node[]>> {
    const shim = await this.searchShimPromise;
    if (shim) return new Map(names.map((n) => [n, shim.qb.getNodesByName(n)]));
    const out = new Map<string, Node[]>();
    for (const n of names) out.set(n, []);
    if (names.length === 0) return out;
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name IN UNNEST(@names) ORDER BY file_path, start_line, kind, id`,
      { names: [...new Set(names)] }
    );
    for (const row of rows) out.get(row.name)?.push(rowToNode(row));
    return out;
  }

  /** Many lowercased names in ONE query, grouped by lowercased name. */
  async getNodesByLowerNames(lowerNames: string[]): Promise<Map<string, Node[]>> {
    const shim = await this.searchShimPromise;
    if (shim) return new Map(lowerNames.map((n) => [n, shim.qb.getNodesByLowerName(n)]));
    const out = new Map<string, Node[]>();
    for (const n of lowerNames) out.set(n, []);
    if (lowerNames.length === 0) return out;
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name_lower IN UNNEST(@names)`,
      { names: [...new Set(lowerNames.map(n => n.toLowerCase()))] }
    );
    for (const row of await this.inFileOrder(rows)) out.get(sqliteFold(row.name))?.push(rowToNode(row));
    return out;
  }

  async getNodesByNamePrefix(prefix: string, limit = 20): Promise<Node[]> {
    // A prefix LIMIT can cut through a same-name tie. Keep the SQLite
    // range and row order for this non-exact search.
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByNamePrefix(prefix, limit);
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE STARTS_WITH(name, @p) ORDER BY name LIMIT ${intLit(limit)}`,
      { p: prefix }
    );
    return rows.map(rowToNode);
  }

  async getNodesByLowerName(lowerName: string): Promise<Node[]> {
    return (await this.getNodesByLowerNames([lowerName])).get(lowerName) ?? [];
  }

  async getNodesByQualifiedNameExact(qualifiedName: string): Promise<Node[]> {
    const shim = await this.searchShimPromise;
    if (shim) return shim.qb.getNodesByQualifiedNameExact(qualifiedName);
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE qualified_name = @q`,
      { q: qualifiedName }
    );
    return (await this.inFileOrder(rows)).map(rowToNode);
  }

  // --- edge lookups ---

  async getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string): Promise<Edge[]> {
    let sql = 'WHERE id = @src';
    const params: Record<string, unknown> = { src: sourceId };
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (provenance) {
      sql += ' AND provenance = @prov';
      params.prov = provenance;
    }
    sql += ' ORDER BY kind, target, line_key, col_key';
    const rows = await this.located<SpannerEdgeRow>(EDGE_COLS, 'edges', sql, params,
      'source_file_path', kinds?.length || provenance ? undefined : 'out:' + sourceId);
    return rows.map(rowToEdge);
  }

  async getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Promise<Edge[]> {
    let sql = 'WHERE target = @tgt';
    const params: Record<string, unknown> = { tgt: targetId };
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    sql += ' ORDER BY kind, id, line_key, col_key';
    const rows = await this.located<SpannerEdgeRow>(EDGE_COLS, 'edges', sql, params,
      'source_file_path', kinds?.length ? undefined : 'in:' + targetId);
    return rows.map(rowToEdge);
  }

  async getEdgesForNodes(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<Edge[]> {
    if (nodeIds.length === 0) return [];
    const params: Record<string, unknown> = { ids: [...nodeIds] };
    let kindFilter = '';
    if (kinds && kinds.length > 0) {
      kindFilter = ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }

    const out: Edge[] = [];
    if (direction === 'outgoing' || direction === 'both') {
      const rows = await this.located<SpannerEdgeRow>(
        EDGE_COLS, 'edges', `WHERE id IN UNNEST(@ids)${kindFilter} ` +
          'ORDER BY id, kind, target, line_key, col_key',
        params, 'source_file_path'
      );
      for (const row of rows) out.push(rowToEdge(row));
    }
    if (direction === 'incoming' || direction === 'both') {
      const rows = await this.located<SpannerEdgeRow>(
        EDGE_COLS, 'edges', `WHERE target IN UNNEST(@ids)${kindFilter} ` +
          'ORDER BY target, kind, id, line_key, col_key',
        params, 'source_file_path'
      );
      for (const row of rows) out.push(rowToEdge(row));
    }
    return out;
  }

  /**
   * A frontier's edges AND the node record of every neighbour those edges
   * reach, in ONE query per direction.
   *
   * BFS is inherently level-sequential, but each level was costing TWO
   * sequential round trips — fetch the adjacency, wait, then fetch the
   * neighbour nodes the adjacency just revealed. The second hop only exists
   * because the client learns the neighbour ids from the first; joining
   * `edges` to `nodes` server-side removes the dependency and halves the
   * round trips on the critical path. Row order matches `getEdgesForNodes`
   * exactly, so the traverser's kind-first "first edge per node wins"
   * contract is preserved.
   */
  async getEdgesAndNeighbors(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<{ edges: Edge[]; nodes: Map<string, Node> }> {
    const edges: Edge[] = [];
    const nodes = new Map<string, Node>();
    if (nodeIds.length === 0) return { edges, nodes };
    const params: Record<string, unknown> = { ids: [...nodeIds] };
    let kindFilter = '';
    if (kinds && kinds.length > 0) {
      kindFilter = ' AND e.kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    // `nodes` and `edges` share column names (`id`, `kind`), so the node side
    // is aliased under an `n_` prefix and un-prefixed before mapping — an
    // unaliased join would silently let one table's `kind` overwrite the
    // other's in the row object.
    const nodeColNames = NODE_COLS.split(',').map((c) => c.trim());
    const nodeCols = nodeColNames.map((c) => `n.${c} AS n_${c}`).join(', ');
    const edgeCols = EDGE_COLS.split(',')
      .map((c) => {
        const t = c.trim();
        return t.startsWith('id ') ? 'e.id AS source' : `e.${t}`; // parent key `id` IS the source
      })
      .join(', ');
    const stripPrefix = (row: Record<string, unknown>): SpannerNodeRow => {
      const out: Record<string, unknown> = {};
      for (const c of nodeColNames) out[c] = row[`n_${c}`];
      return out as unknown as SpannerNodeRow;
    };

    const leg = (dir: 'outgoing' | 'incoming') => {
      const [anchor, join, order] =
        dir === 'outgoing'
          ? ['e.id', 'e.target', 'e.id, e.kind, e.target, e.line_key, e.col_key']
          : ['e.target', 'e.id', 'e.target, e.kind, e.id, e.line_key, e.col_key'];
      // LEFT JOIN: an edge whose endpoint has no node row (a dangling target
      // left by a deletion) must still be returned — `getEdgesForNodes`
      // returns it, and the traverser relies on seeing the edge even when it
      // cannot follow it. An inner join would silently drop those.
      return this.located<Record<string, unknown>>(
        `${edgeCols}, ${nodeCols}`, `edges e LEFT JOIN nodes n ON n.id = ${join}`,
        `WHERE ${anchor} IN UNNEST(@ids)${kindFilter} ORDER BY ${order}`,
        params, 'e.source_file_path'
      );
    };

    const legs =
      direction === 'both'
        ? await Promise.all([leg('outgoing'), leg('incoming')])
        : [await leg(direction)];
    for (const rows of legs) {
      for (const row of rows) {
        edges.push(rowToEdge(row as unknown as SpannerEdgeRow));
        if (row.n_id == null) continue; // dangling endpoint — edge kept, node absent
        const n = rowToNode(stripPrefix(row));
        if (!nodes.has(n.id)) nodes.set(n.id, n);
      }
    }
    return { edges, nodes };
  }

  async findEdgesBetweenNodes(nodeIds: string[], kinds?: EdgeKind[]): Promise<Edge[]> {
    if (nodeIds.length === 0) return [];
    let sql = 'WHERE id IN UNNEST(@ids) AND target IN UNNEST(@ids)';
    const params: Record<string, unknown> = { ids: nodeIds };
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    sql += ' ORDER BY id, kind, target, line_key, col_key';
    const rows = await this.located<SpannerEdgeRow>(EDGE_COLS, 'edges', sql, params, 'source_file_path');
    return rows.map(rowToEdge);
  }

  // --- search (phase 4: SEARCH/SCORE port of the SQLite FTS pipeline) ---

  /**
   * Full port of QueryBuilder.searchNodes: parse field filters → full-text
   * stage → LIKE fallback → fuzzy (edit-distance) fallback → exact-name
   * supplement → multi-signal rescoring → hard path:/name: filters. The
   * scoring helpers (kindBonus / scorePathRelevance / nameMatchBonus) are
   * the same modules SQLite uses, so ranking behavior stays aligned; only
   * the raw relevance stage differs (Spanner SEARCH()/SCORE() over the
   * tokenlist columns instead of FTS5 bm25 — both tokenize camelCase names
   * as single lowercased tokens, validated in the phase-2 spike).
   */
  async searchNodes(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.searchNodes(query, options);
    const { limit = 100, offset = 0 } = options;

    const parsed = parseQuery(query);
    const kinds =
      parsed.kinds.length > 0
        ? Array.from(new Set([...(options.kinds ?? []), ...parsed.kinds]))
        : options.kinds;
    const languages =
      parsed.languages.length > 0
        ? Array.from(new Set([...(options.languages ?? []), ...parsed.languages]))
        : options.languages;
    const { pathFilters, nameFilters } = parsed;
    const text = parsed.text;

    let results = text
      ? await this.searchNodesFullText(text, { kinds, languages, limit, offset })
      : await this.searchAllByFilters({ kinds, languages, limit: limit * 5 });

    if (results.length === 0 && text.length >= 2) {
      results = await this.searchNodesLike(text, { kinds, languages, limit, offset });
    }

    if (results.length === 0 && text.length >= 3) {
      results = await this.searchNodesFuzzy(text, { kinds, languages, limit });
    }

    // Exact-name supplement: relevance ranking can bury short exact-match
    // names under compound names; make sure they are always candidates. ONE
    // query for every term (was one per term).
    if (results.length > 0 && query) {
      const existingIds = new Set(results.map((r) => r.node.id));
      const maxScore = Math.max(...results.map((r) => r.score));
      const terms = query.split(/\s+/).filter((t) => t.length >= 2);
      if (terms.length > 0) {
        const sp: Record<string, unknown> = { names: terms.map((t) => t.toLowerCase()) };
        let sql = `SELECT ${NODE_COLS} FROM nodes WHERE name_lower IN UNNEST(@names)`;
        if (kinds && kinds.length > 0) {
          sql += ' AND kind IN UNNEST(@kinds)';
          sp.kinds = kinds;
        }
        if (languages && languages.length > 0) {
          sql += ' AND language IN UNNEST(@langs)';
          sp.langs = languages;
        }
        const rows = await this.q<SpannerNodeRow>(sql, sp);
        const perTerm = new Map<string, SpannerNodeRow[]>();
        for (const t of terms) perTerm.set(t.toLowerCase(), []);
        for (const row of rows) perTerm.get(row.name.toLowerCase())?.push(row);
        for (const term of terms) {
          for (const row of (perTerm.get(term.toLowerCase()) ?? []).slice(0, 20)) {
            if (!existingIds.has(row.id)) {
              results.push({ node: rowToNode(row), score: maxScore });
              existingIds.add(row.id);
            }
          }
        }
      }
    }

    // Multi-signal rescoring — identical code and helpers to SQLite.
    if (results.length > 0 && (text || query)) {
      const scoringQuery = text || query;
      results = results.map((r) => ({
        ...r,
        score:
          r.score +
          kindBonus(r.node.kind) +
          scorePathRelevance(r.node.filePath, scoringQuery, this.projectNameTokens) +
          nameMatchBonus(r.node.name, scoringQuery),
      }));
      results.sort((a, b) => b.score - a.score);
      if (results.length > limit) results = results.slice(0, limit);
    }

    if (pathFilters.length > 0) {
      const lowered = pathFilters.map((p) => p.toLowerCase());
      results = results.filter((r) => {
        const fp = r.node.filePath.toLowerCase();
        return lowered.some((p) => fp.includes(p));
      });
    }
    if (nameFilters.length > 0) {
      const lowered = nameFilters.map((n) => n.toLowerCase());
      results = results.filter((r) => {
        const nm = r.node.name.toLowerCase();
        return lowered.some((n) => nm.includes(n));
      });
    }

    return results;
  }

  /**
   * The Spanner full-text stage. Weighted per-tokenlist SCORE sum replaces
   * FTS5's `bm25(nodes_fts, 0, 20, 5, 1, 2)` — Spanner scores each
   * tokenlist independently, so the column weights are explicit:
   * name*20 + qualified_name*5 + signature*2 + docstring*1.
   *
   * Prefix semantics: FTS5 ran `"term"*` against every column; here the
   * n-gram SEARCH_SUBSTRING leg covers the NAME column (weight-20, the one
   * that decides rankings) and the fulltext legs cover whole-token matches
   * everywhere. Substring-only hits score 0 from SCORE() and rank after
   * token matches — then the shared rescoring pass (nameMatchBonus etc.)
   * differentiates them, same as the SQLite pipeline.
   */
  private async searchNodesFullText(
    query: string,
    options: SearchOptions
  ): Promise<SearchResult[]> {
    const { kinds, languages, limit = 100, offset = 0 } = options;

    // Same sanitization as the FTS5 path (#173: `::` splits qualifiers),
    // plus rquery-reserved characters, since terms are joined into one
    // rquery string.
    const terms = query
      .replace(/::/g, ' ')
      .replace(/['"*():^|&-]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .filter((t) => !/^(AND|OR|NOT|NEAR)$/i.test(t));
    if (terms.length === 0) return [];
    const rquery = terms.join(' OR ');

    const ftsLimit = Math.max(limit * 5, 100);
    const params: Record<string, unknown> = { rq: rquery, sub: query };
    let filter = '';
    if (kinds && kinds.length > 0) {
      filter += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      filter += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }

    try {
      const rows = await this.q<SpannerNodeRow & { score: number }>(
        `SELECT ${NODE_COLS},
          (SCORE(name_tokens, @rq) * 20 + SCORE(qname_tokens, @rq) * 5 +
           SCORE(sig_tokens, @rq) * 2 + SCORE(doc_tokens, @rq)) AS score
         FROM nodes
         WHERE (SEARCH(name_tokens, @rq) OR SEARCH(qname_tokens, @rq)
            OR SEARCH(doc_tokens, @rq) OR SEARCH(sig_tokens, @rq)
            OR SEARCH_SUBSTRING(name_prefix_tokens, @sub))${filter}
         ORDER BY score DESC LIMIT ${intLit(ftsLimit)} OFFSET ${intLit(offset)}`,
        params
      );
      return rows.map((row) => ({ node: rowToNode(row), score: row.score }));
    } catch {
      // rquery syntax edge — same contract as the FTS5 path: fall through
      // to the LIKE stage.
      return [];
    }
  }

  /**
   * Run MANY full-text searches in ONE round trip, keeping per-term
   * attribution (a UNION ALL of per-term SELECTs, each tagging its rows with
   * the term). Semantics per term are identical to `searchNodesFullText`;
   * this only removes the per-term RPC. Terms are validated to a safe token
   * shape before inlining (they are already sanitized query fragments).
   */
  async searchNodesMulti(
    queries: string[],
    options: SearchOptions = {}
  ): Promise<Map<string, SearchResult[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(queries.map((qy) => [qy, shim.qb.searchNodes(qy, options)]));
    const out = new Map<string, SearchResult[]>();
    for (const qy of queries) out.set(qy, []);
    const safe = queries.filter((qy) => /^[A-Za-z0-9_$.:\/ -]{1,120}$/.test(qy));
    if (safe.length === 0) return out;

    // ONE full-text query for EVERY term.
    //
    // `SEARCH()`'s rquery argument must be a literal or query parameter — it
    // can NOT be a correlated column, so `UNNEST(@terms)` joins are
    // impossible. What works: OR the terms into a single rquery for the
    // WHERE, and recover per-term attribution with one SCORE() expression
    // per term in the SELECT (each takes its own parameter). Substring
    // (prefix) matching needs its own per-term leg, so those are OR'd in
    // too. Measured on the 100-PU dev instance, 16 terms: 561ms for this
    // one query vs 1,152ms for 16 parallel singles — and it removes 15 RPCs.
    // Set SPANNERCG_SEARCH_UNION=0 to fall back to independent queries.
    if (process.env.SPANNERCG_SEARCH_UNION === '0') {
      const lists = await Promise.all(
        safe.map((qy) => this.searchNodes(qy, options).catch(() => [] as SearchResult[]))
      );
      safe.forEach((qy, i) => out.set(qy, lists[i]!));
      return out;
    }

    const { kinds, languages, limit = 100 } = options;
    const perTerm = Math.max(limit * 5, 100);
    const sanitize = (qy: string) =>
      qy
        .replace(/::/g, ' ')
        .replace(/['"*():^|&-]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(t))
        .join(' OR ');

    const params: Record<string, unknown> = {};
    const rqs: string[] = [];
    safe.forEach((qy, i) => {
      const rq = sanitize(qy);
      rqs.push(rq);
      params[`rq${i}`] = rq;
      params[`sub${i}`] = qy;
    });
    params.rqAll = rqs.filter(Boolean).join(' OR ');
    let filter = '';
    if (kinds && kinds.length > 0) {
      filter += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      filter += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }
    const scoreCols = safe
      .map(
        (_, i) =>
          `(SCORE(name_tokens, @rq${i}) * 20 + SCORE(qname_tokens, @rq${i}) * 5 +` +
          ` SCORE(sig_tokens, @rq${i}) * 2 + SCORE(doc_tokens, @rq${i})) AS s${i}`
      )
      .join(',\n         ');
    const subLegs = safe.map((_, i) => `SEARCH_SUBSTRING(name_prefix_tokens, @sub${i})`).join(' OR ');
    // Global cap. Rows are ordered by their BEST per-term score so the cap
    // keeps what any term would have ranked highest; terms left empty by the
    // cap are re-run individually below, so this trades a little redundancy
    // for a much smaller result transfer (each row carries N score columns).
    const globalLimit = Math.min(Math.max(perTerm, 200) * 2, 1200);
    const bestScore = safe.length === 1 ? 's0' : `GREATEST(${safe.map((_, i) => `s${i}`).join(', ')})`;

    try {
      // SCORE() needs query-optimizer v6+; a query this shape otherwise
      // falls back to an older optimizer and fails.
      const rows = await this.q<SpannerNodeRow & Record<string, number>>(
        `@{optimizer_version=6}
         SELECT ${NODE_COLS},
         ${scoreCols}
         FROM nodes
         WHERE (SEARCH(name_tokens, @rqAll) OR SEARCH(qname_tokens, @rqAll)
            OR SEARCH(doc_tokens, @rqAll) OR SEARCH(sig_tokens, @rqAll)
            OR ${subLegs})${filter}
         ORDER BY ${bestScore} DESC
         LIMIT ${intLit(globalLimit)}`,
        params
      );
      // Per-term extraction reproducing each single query's result set: a row
      // belongs to term i when its full-text score is non-zero OR its name
      // contains the term (what SEARCH_SUBSTRING matched on). Ordering and
      // the per-term LIMIT are then applied exactly as the single query did.
      safe.forEach((qy, i) => {
        const needle = qy.toLowerCase();
        const hits: SearchResult[] = [];
        for (const row of rows) {
          const score = Number(row[`s${i}`] ?? 0);
          const substringHit = row.name.toLowerCase().includes(needle);
          if (score <= 0 && !substringHit) continue;
          hits.push({ node: rowToNode(row), score });
        }
        hits.sort((a, b) => b.score - a.score);
        out.set(qy, hits.slice(0, perTerm));
      });
    } catch {
      // Any shape/optimizer edge — fall back to independent queries.
      const lists = await Promise.all(
        safe.map((qy) => this.searchNodes(qy, options).catch(() => [] as SearchResult[]))
      );
      safe.forEach((qy, i) => out.set(qy, lists[i]!));
      return out;
    }

    // Exact-name supplement for EVERY term in one query (each single query
    // ran its own), then the shared rescoring pass per term.
    const supplementNames = safe.map((qy) => qy.toLowerCase());
    let supplement: Map<string, SpannerNodeRow[]> = new Map();
    try {
      const sp: Record<string, unknown> = { names: supplementNames };
      let sql = `SELECT ${NODE_COLS} FROM nodes WHERE name_lower IN UNNEST(@names)`;
      if (kinds && kinds.length > 0) {
        sql += ' AND kind IN UNNEST(@kinds)';
        sp.kinds = kinds;
      }
      if (languages && languages.length > 0) {
        sql += ' AND language IN UNNEST(@langs)';
        sp.langs = languages;
      }
      const rows = await this.q<SpannerNodeRow>(sql, sp);
      supplement = new Map();
      for (const n of supplementNames) supplement.set(n, []);
      for (const row of rows) supplement.get(row.name.toLowerCase())?.push(row);
    } catch {
      supplement = new Map();
    }

    for (const qy of safe) {
      let results = out.get(qy) ?? [];
      const supp = supplement.get(qy.toLowerCase()) ?? [];
      if (results.length > 0 && supp.length > 0) {
        const existing = new Set(results.map((r) => r.node.id));
        const maxScore = Math.max(...results.map((r) => r.score));
        for (const row of supp.slice(0, 20)) {
          if (existing.has(row.id)) continue;
          existing.add(row.id);
          results.push({ node: rowToNode(row), score: maxScore });
        }
      }
      if (results.length > 0) {
        results = results.map((r) => ({
          ...r,
          score:
            r.score +
            kindBonus(r.node.kind) +
            scorePathRelevance(r.node.filePath, qy, this.projectNameTokens) +
            nameMatchBonus(r.node.name, qy),
        }));
        results.sort((a, b) => b.score - a.score);
        if (results.length > limit) results = results.slice(0, limit);
      }
      out.set(qy, results);
    }

    // Terms with nothing yet fall back to the full single-term pipeline
    // (LIKE, then fuzzy) — rare, and only for those terms.
    const empties = safe.filter((qy) => (out.get(qy) ?? []).length === 0);
    if (empties.length > 0) {
      const lists = await Promise.all(
        empties.map((qy) => this.searchNodes(qy, options).catch(() => [] as SearchResult[]))
      );
      empties.forEach((qy, i) => out.set(qy, lists[i]!));
    }
    return out;
  }

  /** Filters-only path (`kind:function` with no text). */
  private async searchAllByFilters(options: {
    kinds?: NodeKind[];
    languages?: Language[];
    limit: number;
  }): Promise<SearchResult[]> {
    const { kinds, languages, limit } = options;
    const params: Record<string, unknown> = {};
    let sql = `SELECT ${NODE_COLS} FROM nodes WHERE 1=1`;
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      sql += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }
    sql += ` ORDER BY name LIMIT ${intLit(limit)}`;
    const rows = await this.q<SpannerNodeRow>(sql, params);
    return rows.map((row) => ({ node: rowToNode(row), score: 1 }));
  }

  /**
   * LIKE fallback, matched through LOWER()/name_lower to replicate SQLite
   * LIKE's ASCII case-insensitivity (GoogleSQL LIKE is case-sensitive).
   */
  private async searchNodesLike(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const { kinds, languages, limit = 100, offset = 0 } = options;
    const lowered = query.toLowerCase();
    const params: Record<string, unknown> = {
      exact: lowered,
      startsWith: `${lowered}%`,
      contains: `%${lowered}%`,
    };
    let sql = `
      SELECT ${NODE_COLS},
        CASE
          WHEN name_lower = @exact THEN 1.0
          WHEN name_lower LIKE @startsWith THEN 0.9
          WHEN name_lower LIKE @contains THEN 0.8
          WHEN LOWER(qualified_name) LIKE @contains THEN 0.7
          ELSE 0.5
        END AS score
      FROM nodes
      WHERE (name_lower LIKE @contains OR LOWER(qualified_name) LIKE @contains)`;
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      sql += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }
    sql += ` ORDER BY score DESC, LENGTH(name) ASC LIMIT ${intLit(limit)} OFFSET ${intLit(offset)}`;
    const rows = await this.q<SpannerNodeRow & { score: number }>(sql, params);
    return rows.map((row) => ({ node: rowToNode(row), score: row.score }));
  }

  /** Fuzzy fallback: bounded edit distance over the distinct name set. */
  private async searchNodesFuzzy(
    text: string,
    options: { kinds?: NodeKind[]; languages?: Language[]; limit: number }
  ): Promise<SearchResult[]> {
    const { kinds, languages, limit } = options;
    const lowered = text.toLowerCase();
    const maxDist = lowered.length <= 4 ? 1 : 2;

    if (this.namesCache === null) {
      if (!this.namesCacheInFlight) {
        this.namesCacheInFlight = this.q<{ name: string }>('SELECT DISTINCT name FROM nodes')
          .then((rows) => {
            const names = rows.map((r) => r.name);
            this.namesCache = names;
            this.namesCacheInFlight = null;
            return names;
          });
      }
      await this.namesCacheInFlight;
    }
    const allNames = this.namesCache ?? [];
    const candidates: Array<{ name: string; dist: number }> = [];
    for (const name of allNames) {
      const dist = boundedEditDistance(name.toLowerCase(), lowered, maxDist);
      if (dist <= maxDist) candidates.push({ name, dist });
    }
    candidates.sort((a, b) => a.dist - b.dist);
    const capped = candidates.slice(0, Math.max(limit * 2, 50));

    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const c of capped) {
      if (results.length >= limit) break;
      const params: Record<string, unknown> = { n: c.name };
      let sql = `SELECT ${NODE_COLS} FROM nodes WHERE name = @n`;
      if (kinds && kinds.length > 0) {
        sql += ' AND kind IN UNNEST(@kinds)';
        params.kinds = kinds;
      }
      if (languages && languages.length > 0) {
        sql += ' AND language IN UNNEST(@langs)';
        params.langs = languages;
      }
      sql += ' LIMIT 5';
      const rows = await this.q<SpannerNodeRow>(sql, params);
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        results.push({ node: rowToNode(row), score: 1 / (1 + c.dist) });
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  async findNodesByExactName(names: string[], options: SearchOptions = {}): Promise<SearchResult[]> {
    if (!names.length) return [];
    const shim = await this.searchShimPromise;
    if (shim) return shim.qb.findNodesByExactName(names, options);
    const { kinds, languages, limit = 50 } = options;
    const lowered = names.map(sqliteFold);

    // Both ranking passes need only the matching names. Pass one deliberately
    // includes all languages, mirroring the SQLite co-location boost.
    const kindFilter = kinds && kinds.length > 0 ? ' AND kind IN UNNEST(@kinds)' : '';
    const params: Record<string, unknown> = { names: [...new Set(lowered.map(n => n.toLowerCase()))] };
    if (kinds?.length) params.kinds = kinds;
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name_lower IN UNNEST(@names)${kindFilter}`,
      params
    );
    const nameToFiles = new Map<string, Set<string>>();
    const byName = new Map<string, Node[]>();
    for (const n of lowered) {
      nameToFiles.set(n, new Set());
      byName.set(n, []);
    }
    for (const row of await this.inFileOrder(rows)) {
      const key = sqliteFold(row.name);
      nameToFiles.get(key)?.add(row.file_path);
      if (!languages?.length || languages.includes(row.language as Language)) byName.get(key)?.push(rowToNode(row));
    }
    const distinctiveFiles = new Set<string>();
    for (const [, files] of nameToFiles) {
      if (files.size > 0 && files.size < 10) for (const f of files) distinctiveFiles.add(f);
    }

    const perNameLimit = Math.max(8, Math.ceil(limit / names.length));
    const allResults: SearchResult[] = [];
    const seenIds = new Set<string>();
    for (const name of names) {
      const nameResults: SearchResult[] = [];
      for (const node of (byName.get(sqliteFold(name)) ?? []).slice(0, Math.max(perNameLimit * 3, 50))) {
        if (seenIds.has(node.id)) continue;
        nameResults.push({ node, score: 1.0 + (distinctiveFiles.has(node.filePath) ? 20 : 0) });
      }
      nameResults.sort((a, b) => b.score - a.score);
      for (const r of nameResults.slice(0, perNameLimit)) {
        seenIds.add(r.node.id);
        allResults.push(r);
      }
    }
    allResults.sort((a, b) => b.score - a.score);
    return allResults.slice(0, limit);
  }

  /**
   * Many substring lookups in ONE round trip (per-term attribution kept via
   * a parenthesized UNION ALL of per-term legs) — the batched form of the
   * camel-infix / compound-term scans, which issue two lookups per query
   * token.
   */
  async findNodesByNameSubstringMulti(
    substrings: string[],
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<Map<string, SearchResult[]>> {
    const shimM = await this.shimQB();
    if (shimM) return new Map(substrings.map((sub) => [sub, shimM.qb.findNodesByNameSubstring(sub, options)]));
    const out = new Map<string, SearchResult[]>();
    for (const sub of substrings) out.set(sub, []);
    const safe = substrings.filter((x) => /^[A-Za-z0-9_$]{1,80}$/.test(x));
    if (safe.length === 0) return out;
    const { kinds, languages, limit = 30, excludePrefix } = options;
    const params: Record<string, unknown> = {};
    let filter = '';
    if (kinds && kinds.length > 0) {
      filter += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      filter += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }
    const legs = safe.map((sub, i) => {
      const lower = sub.toLowerCase();
      params[`pat${i}`] = `%${lower}%`;
      params[`sub${i}`] = lower;
      params[`term${i}`] = sub;
      const prefixClause = excludePrefix ? ` AND NOT STARTS_WITH(name_lower, @sub${i})` : '';
      return `(SELECT @term${i} AS term, ${NODE_COLS} FROM nodes
         WHERE name_lower LIKE @pat${i}${prefixClause}${filter}
         ORDER BY LENGTH(name) ASC LIMIT ${intLit(limit)})`;
    });
    try {
      const rows = await this.q<SpannerNodeRow & { term: string }>(legs.join('\nUNION ALL\n'), params);
      for (const row of rows) out.get(row.term)?.push({ node: rowToNode(row), score: 1.0 });
      return out;
    } catch {
      const results = await Promise.all(
        substrings.map((sub) => this.findNodesByNameSubstring(sub, options).catch(() => [] as SearchResult[]))
      );
      substrings.forEach((sub, i) => out.set(sub, results[i]!));
      return out;
    }
  }

  async findNodesByNameSubstring(
    substring: string,
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<SearchResult[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.findNodesByNameSubstring(substring, options);
    const { kinds, languages, limit = 30, excludePrefix } = options;
    // SQLite LIKE is ASCII-case-insensitive; GoogleSQL LIKE is not — match
    // through the name_lower generated column to keep behavior identical.
    const sub = substring.toLowerCase().replace(/[%_]/g, '');
    const params: Record<string, unknown> = { pat: `%${sub}%` };
    let sql = `SELECT ${NODE_COLS} FROM nodes WHERE name_lower LIKE @pat`;
    if (excludePrefix) {
      sql += ' AND NOT STARTS_WITH(name_lower, @sub)';
      params.sub = sub;
    }
    if (kinds && kinds.length > 0) {
      sql += ' AND kind IN UNNEST(@kinds)';
      params.kinds = kinds;
    }
    if (languages && languages.length > 0) {
      sql += ' AND language IN UNNEST(@langs)';
      params.langs = languages;
    }
    sql += ` ORDER BY LENGTH(name) ASC LIMIT ${intLit(limit)}`;
    const rows = await this.q<SpannerNodeRow>(sql, params);
    return rows.map((row) => ({ node: rowToNode(row), score: 1.0 }));
  }

  // --- files ---

  async getFileByPath(filePath: string): Promise<FileRecord | null> {
    const rows = await this.q<SpannerFileRow>(
      'SELECT * FROM files WHERE path = @p',
      { p: filePath }
    );
    return rows[0] ? rowToFileRecord(rows[0]) : null;
  }

  /** Many file records in one round trip (batched `getFileByPath`). */
  async getFilesByPaths(paths: readonly string[]): Promise<Map<string, FileRecord>> {
    const out = new Map<string, FileRecord>();
    if (paths.length === 0) return out;
    const rows = await this.q<SpannerFileRow>(
      this.fileInventory() + ' WHERE path IN UNNEST(@paths)',
      { paths: [...new Set(paths)] }
    );
    for (const r of rows) {
      const rec = rowToFileRecord(r);
      out.set(rec.path, rec);
    }
    return out;
  }

  // A packed group's diagnostics always include the table name, even on
  // errors such as a permission denial. Only old schemas may omit bodies.
  private static missingContentTable(err: unknown): boolean {
    const failure = SpannerStore.asBackendError(err);
    if (failure.grpcCode !== undefined && ![3, 5].includes(failure.grpcCode)) return false;
    return /table not found:\s*[`'"]?(?:pool_)?file_contents\b/i.test(failure.message) ||
      /\btable\s+[`'"]?(?:pool_)?file_contents[`'"]?\s+(?:not found|does not exist)/i.test(failure.message);
  }

  /**
   * Stored source bodies, batched by path (E3 / task #54). Returns only paths
   * that HAVE a stored non-null body — a missing key means "no stored content"
   * (older push, or a file whose content exceeded the store cap). The
   * SourceProvider layer treats absence as "fall back to disk or as-built".
   */
  async getFileContents(paths: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (paths.length === 0) return out;
    // JOIN files and require the stored body's content_hash to EQUAL the
    // current files-row hash. A body left behind by an interrupted or
    // best-effort-skipped push (its hash no longer matches the marker) is
    // filtered out — served as ABSENT, never as the file's current source.
    // So a body is either exactly the indexed source or nothing.
    let rows: Array<{ path: string; content: string | null }>;
    try {
      rows = await this.q<{ path: string; content: string | null }>(
        `SELECT fc.path AS path, fc.content AS content
           FROM file_contents fc JOIN files f ON f.path = fc.path
          WHERE fc.path IN UNNEST(@paths) AND fc.content_hash = f.content_hash`,
        { paths: [...new Set(paths)] }
      );
    } catch (err) {
      if (SpannerStore.missingContentTable(err)) return out;
      throw err;
    }
    for (const r of rows) {
      if (typeof r.content === 'string') out.set(r.path, r.content);
    }
    return out;
  }

  /**
   * Write stored source bodies for the given files (E3 / task #54). One
   * batched write of packed upserts, mirroring the slab stages. Rows
   * interleave in `files` (ON DELETE CASCADE), so they MUST be written AFTER
   * the parent `files` rows exist — callers invoke this only post-slab.
   * content_hash is the file's authoritative raw-text hash (identical to the
   * `files` row); never re-hash here.
   */
  async putFileContents(entries: Array<{ path: string; content: string; contentHash: string }>): Promise<void> {
    if (entries.length === 0) return;
    try {
      await this.upsertStage({ file_contents: entries.map(e => ({
        path: e.path, content: e.content, content_hash: e.contentHash,
      })) });
    } catch (err) {
      if (!SpannerStore.missingContentTable(err)) throw err;
    }
  }

  /** LIMIT-1 probe: does the remote graph carry ANY SCIP coverage? Cheap
   *  input to the #37 downgrade guard — never fetch the files table for it. */
  async scipCoverageExists(): Promise<boolean> {
    const rows = await this.q<{ one: number }>(
      "SELECT 1 AS one FROM files WHERE scip_doc_hash IS NOT NULL AND scip_doc_hash != '' LIMIT 1"
    );
    return rows.length > 0;
  }

  /** LIMIT-1 probe: does the remote graph contain ANY node or unresolved-ref
   *  rows? Distinguishes a genuinely empty database from a crash after
   *  Slab 0 Stage 1 (`nodes`/`unresolved_refs` written, `files` still empty). */
  async hasAnyGraphRows(): Promise<boolean> {
    const nodeRows = await this.q<{ one: number }>('SELECT 1 AS one FROM nodes LIMIT 1');
    if (nodeRows.length > 0) return true;
    const refRows = await this.q<{ one: number }>('SELECT 1 AS one FROM unresolved_refs LIMIT 1');
    return refRows.length > 0;
  }

  /** Return the subset of `filePaths` that currently have at least one `nodes`
   *  row in Spanner (served by `idx_nodes_file_line`'s `file_path` prefix —
   *  never scans `unresolved_refs`). Used by `pushGraphToSpanner` to avoid
   *  sending brand-new or untouched un-receipted files into `deleteFiles`. */
  async filterPathsWithRemoteNodes(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    const CHUNK = 1000;
    const found: string[] = [];
    for (let i = 0; i < filePaths.length; i += CHUNK) {
      const paths = filePaths.slice(i, i + CHUNK);
      const rows = await this.q<{ file_path: string }>(
        'SELECT DISTINCT file_path FROM nodes WHERE file_path IN UNNEST(@paths)',
        { paths }
      );
      for (const r of rows) found.push(r.file_path);
    }
    return found;
  }

  // Bind the optional column during inventory, before any destructive
  // reconciliation. A writer with an unmigrated schema must fail early.
  private fileInventory() {
    return positionMaps() ? 'SELECT * EXCEPT(position_map), position_map FROM files' : 'SELECT * FROM files';
  }

  async getAllFiles(): Promise<FileRecord[]> {
    const rows = await this.q<SpannerFileRow>(this.fileInventory() + ' ORDER BY path');
    return rows.map(rowToFileRecord);
  }

  /**
   * Stateless-writer hydration reads (task #25). Each is one batched query
   * scoped to the sync's changed-file set — never the whole graph.
   */

  /** ALL edges INTO any of `paths` (all kinds except contains), with target
   *  name/kind and source file for the #899 reattach snapshot. Deliberately
   *  does NOT exclude sources inside `paths`: the old `source_file_path NOT IN
   *  UNNEST(@paths)` referenced the key set negatively, which forbade splitting
   *  a large key list into concurrent chunks (a chunk-local NOT IN admits
   *  edges between chunks). The hydrate caller filters cross-file client-side
   *  against the FULL affected set instead — same result, and the query stays
   *  single-positive-IN and therefore chunkable. */
  async getIncomingEdgesForFiles(paths: string[]): Promise<Array<Edge & { targetName: string; targetKind: string; sourceFilePath: string }>> {
    if (paths.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow & { target_name: string; target_kind: string; source_file_path: string }>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata,
              tgt.name AS target_name, tgt.kind AS target_kind, e.source_file_path
       FROM edges e
       JOIN nodes tgt ON tgt.id = e.target
       WHERE tgt.file_path IN UNNEST(@paths)
         AND e.kind != 'contains'
       ORDER BY e.id, e.target, e.kind`,
      { paths }
    );
    return rows.map((r) => ({
      ...rowToEdge(r),
      targetName: r.target_name,
      targetKind: r.target_kind,
      sourceFilePath: r.source_file_path,
    }));
  }

  /** All node rows of the given files (the changed set's OLD rows, so the
   *  #899 snapshot/delete path behaves exactly like the stateful writer). */
  async getNodesByFilePaths(paths: string[]): Promise<Node[]> {
    if (paths.length === 0) return [];
    const rows = await this.q<SpannerNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path IN UNNEST(@paths) ORDER BY id`,
      { paths }
    );
    return rows.map(rowToNode);
  }

  /** All edges SOURCED from nodes of the given files (bundle-shaped read,
   *  for the stateless writer's pre-push dirty-file re-hydration). */
  async getEdgesBySourceFiles(paths: string[]): Promise<Edge[]> {
    if (paths.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata, e.source_file_path
       FROM edges e JOIN nodes s ON s.id = e.id
       WHERE s.file_path IN UNNEST(@paths)
       ORDER BY e.id, e.target, e.kind`,
      { paths }
    );
    return rows.map(rowToEdge);
  }

  /** implements/extends edges whose TARGET is named one of `baseNames`,
   *  for the sync-scoped bridge re-synthesis family pull. */
  async getImplementsEdgesByTargetNames(baseNames: string[]): Promise<Edge[]> {
    if (baseNames.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata, e.source_file_path
       FROM edges e JOIN nodes t ON t.id = e.target
       WHERE e.kind IN ('implements', 'extends') AND t.name IN UNNEST(@names)
       ORDER BY e.id, e.target`,
      { names: baseNames }
    );
    return rows.map(rowToEdge);
  }

  /** contains edges + contained method nodes for a set of class ids.
   *  Projects the node side through the canonical NODE_COLS — a hand-written
   *  column list here previously named columns the Spanner schema doesn't have
   *  (start_col/doc_comment/parent_id), so the query failed the moment a
   *  changed file defined a supertype with remote implementers. Only the
   *  edge's parent key is aliased (e.id AS source); e.kind is not selected, so
   *  the node's own `kind` comes through unaliased for rowToNode. */
  async getMethodsOfClasses(classIds: string[]): Promise<{ edges: Edge[]; methods: Node[] }> {
    if (classIds.length === 0) return { edges: [], methods: [] };
    const nodeColsN = NODE_COLS.split(', ').map((c) => `n.${c}`).join(', ');
    const rows = await this.q<SpannerNodeRow & { source: string; target: string }>(
      `SELECT e.id AS source, e.target, ${nodeColsN}
       FROM edges e JOIN nodes n ON n.id = e.target
       WHERE e.kind = 'contains' AND e.id IN UNNEST(@ids) AND n.kind = 'method'
       ORDER BY e.id, e.target`,
      { ids: classIds }
    );
    const edges: Edge[] = [];
    const methods: Node[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      edges.push({ source: r.source, target: r.target, kind: 'contains' });
      if (!seen.has(r.id)) {
        seen.add(r.id);
        methods.push(rowToNode(r));
      }
    }
    return { edges, methods };
  }

  /** Failed retry-queue rows whose name_tail is in `tails` (the #1240 pull).
   *  `seq` is selected so a chunked caller can restore the global seq order
   *  after merging per-chunk results. */
  async getFailedRefsByTails(tails: string[]): Promise<Array<Record<string, unknown>>> {
    if (tails.length === 0) return [];
    return await this.q<Record<string, unknown>>(
      `SELECT seq, from_node_id, reference_name, reference_kind, line, col, candidates,
              file_path, language, status, name_tail
       FROM unresolved_refs WHERE status = 'failed' AND name_tail IN UNNEST(@tails)
       ORDER BY seq`,
      { tails }
    );
  }

  /** scip-verified override edges SOURCED from the given node ids — the
   *  hydrate pull, scoped to the nodes the scratch actually holds. (The old
   *  repo-wide variant selected every fact in the graph and relied on the
   *  scratch's FK drop to discard the unattached ones; at mega scale that read
   *  grew with total repo size while a delta sync kept only a sliver.)
   *  Chunkable: single positive IN on the interleave parent key. */
  async getVerifiedOverridesBySourceIds(ids: string[]): Promise<Edge[]> {
    if (ids.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow>(
      `SELECT ${EDGE_COLS} FROM edges
       WHERE id IN UNNEST(@ids) AND kind = 'overrides' AND provenance = 'scip'
       ORDER BY target, id`,
      { ids: [...new Set(ids)] }
    );
    return rows.map(rowToEdge);
  }

  /** Integration-test / debug helper: the whole remote graph as name-based
   *  tuples, deterministically ordered — the golden-oracle comparison shape
   *  (same as the local dump-graph script). Never used on the serving path. */
  async dumpGraphForVerification(): Promise<{ nodes: string[]; edges: string[] }> {
    const nodeRows = await this.q<{ kind: string; name: string; file_path: string; start_line: number; end_line: number }>(
      'SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name'
    );
    const edgeRows = await this.q<{ src: string; tgt: string; kind: string; line: number | null; source_file_path: string; prov: string }>(
      `SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt,
              e.kind AS kind, e.line AS line, e.source_file_path, COALESCE(e.provenance, '') AS prov
       FROM edges e JOIN nodes s ON s.id = e.id JOIN nodes t ON t.id = e.target
       ORDER BY src, tgt, kind, line`
    );
    return {
      nodes: nodeRows.map((r) => JSON.stringify(r)),
      edges: edgeRows.map(({source_file_path: _, ...r}) => JSON.stringify(r)),
    };
  }

  async getAllFilePaths(): Promise<string[]> {
    const rows = await this.q<{ path: string }>('SELECT path FROM files ORDER BY path');
    return rows.map((r) => r.path);
  }

  async getDependentFilePaths(filePath: string): Promise<string[]> {
    const rows = await this.q<{ fp: string }>(
      `SELECT DISTINCT src.file_path AS fp
       FROM edges e
       JOIN nodes tgt ON tgt.id = e.target
       JOIN nodes src ON src.id = e.id
       WHERE tgt.file_path = @p
         AND e.kind != 'contains'
         AND src.file_path != @p`,
      { p: filePath }
    );
    return rows.map((r) => r.fp);
  }

  async getDependencyFilePaths(filePath: string): Promise<string[]> {
    const rows = await this.q<{ fp: string }>(
      `SELECT DISTINCT tgt.file_path AS fp
       FROM edges e
       JOIN nodes src ON src.id = e.id
       JOIN nodes tgt ON tgt.id = e.target
       WHERE src.file_path = @p
         AND e.kind != 'contains'
         AND tgt.file_path != @p`,
      { p: filePath }
    );
    return rows.map((r) => r.fp);
  }

  async getNodeNamesByFiles(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    const rows = await this.q<{ name: string }>(
      'SELECT DISTINCT name FROM nodes WHERE file_path IN UNNEST(@paths)',
      { paths: filePaths }
    );
    return rows.map((r) => r.name);
  }

  /** Which files contain a node named one of `lowerNames` (lowercased) —
   *  the INVERTED form of per-file name-set loading. The corroboration check
   *  only ever tests the query's ~16 tokens, so fetching (file, token) pairs
   *  is complete AND bounded by tokens, not by candidate-file count — the
   *  per-file form needed a cap, and the cap re-created a 9,788-RPC ladder
   *  on a query whose tokens define thousands of files. Indexed lookup. */
  async getFilesContainingLowerNames(lowerNames: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (lowerNames.length === 0) return out;
    const rows = await this.q<{ file_path: string; name_lower: string }>(
      'SELECT DISTINCT file_path, name_lower FROM nodes WHERE name_lower IN UNNEST(@names)',
      { names: [...new Set(lowerNames)] }
    );
    for (const r of rows) {
      let set = out.get(r.file_path);
      if (!set) out.set(r.file_path, (set = new Set()));
      set.add(r.name_lower);
    }
    return out;
  }

  /** DISTINCT node names per file for MANY files in one query — the batched
   *  form of the per-file name-set loads (tier corroboration was measured
   *  issuing 92 per-file round trips on one vscode explore). */
  async getNodeNamesGroupedByFile(filePaths: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    for (const p of filePaths) out.set(p, new Set());
    if (filePaths.length === 0) return out;
    const rows = await this.q<{ file_path: string; name: string }>(
      'SELECT DISTINCT file_path, name FROM nodes WHERE file_path IN UNNEST(@paths)',
      { paths: [...new Set(filePaths)] }
    );
    for (const r of rows) out.get(r.file_path)?.add(r.name);
    return out;
  }

  // --- stats / status / analytics ---

  async getStats(): Promise<GraphStats> {
    if (this.statsCache) return this.statsCache;
    const p = this.readAggregate<GraphStats>('agg_graph_stats')
      .then((hit) => (hit !== undefined ? hit : this.computeStats()));
    // Cache only on success — a transient failure must not pin an error for
    // the life of the process.
    this.statsCache = p;
    p.catch(() => {
      if (this.statsCache === p) this.statsCache = null;
    });
    return p;
  }

  /** Push-time precomputed aggregate from project_metadata; `undefined` when
   *  absent (old pushes) or unreadable — callers fall back to the live
   *  aggregate. One tiny indexed read replaces multi-second scans. */
  private async readAggregate<T>(key: string): Promise<T | undefined> {
    try {
      const raw = await this.getMetadata(key);
      if (raw === null) return undefined;
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private async computeStats(): Promise<GraphStats> {
    // Four independent aggregate scans — issued together; the by-kind scans
    // also cover the totals, and the whole result is cached (see getStats).
    const [counts, nodeKindRows, edgeKindRows, langRows] = await Promise.all([
      this.q<{ node_count: number; edge_count: number; file_count: number }>(
        `SELECT
          (SELECT COUNT(*) FROM nodes) AS node_count,
          (SELECT COUNT(*) FROM edges) AS edge_count,
          (SELECT COUNT(*) FROM files) AS file_count`
      ).then((r) => r[0]),
      this.q<{ kind: string; count: number }>('SELECT kind, COUNT(*) AS count FROM nodes GROUP BY kind'),
      this.q<{ kind: string; count: number }>('SELECT kind, COUNT(*) AS count FROM edges GROUP BY kind'),
      this.q<{ language: string; count: number }>('SELECT language, COUNT(*) AS count FROM files GROUP BY language'),
    ]);
    const nodesByKind = {} as Record<NodeKind, number>;
    for (const row of nodeKindRows) nodesByKind[row.kind as NodeKind] = row.count;
    const edgesByKind = {} as Record<EdgeKind, number>;
    for (const row of edgeKindRows) edgesByKind[row.kind as EdgeKind] = row.count;
    const filesByLanguage = {} as Record<Language, number>;
    for (const row of langRows) filesByLanguage[row.language as Language] = row.count;
    return {
      nodeCount: counts?.node_count ?? 0,
      edgeCount: counts?.edge_count ?? 0,
      fileCount: counts?.file_count ?? 0,
      nodesByKind,
      edgesByKind,
      filesByLanguage,
      dbSizeBytes: 0, // meaningless for a network backend
      walSizeBytes: 0,
      lastUpdated: Date.now(),
    };
  }

  async getNodeAndEdgeCount(): Promise<{ nodes: number; edges: number }> {
    const [row] = await this.q<{ nodes: number; edges: number }>(
      'SELECT (SELECT COUNT(*) FROM nodes) AS nodes, (SELECT COUNT(*) FROM edges) AS edges'
    );
    return { nodes: row?.nodes ?? 0, edges: row?.edges ?? 0 };
  }

  async getUnresolvedReferencesCount(): Promise<number> {
    const [row] = await this.q<{ n: number }>('SELECT COUNT(*) AS n FROM unresolved_refs');
    return row?.n ?? 0;
  }

  /** The biggest contributors to the known-gaps backlog — which names the
   *  code keeps referencing without a definition in the graph (libc calls,
   *  vanishing macros, test-framework asserts…). Powers the portal's
   *  "top gaps" row so "why is unresolved so high" is answerable at a
   *  glance. Ties break alphabetically so the list is stable across polls. */
  async getTopUnresolvedRefNames(limit = 10): Promise<Array<{ name: string; count: number }>> {
    const rows = await this.q<{ name: string; n: number }>(
      `SELECT reference_name AS name, COUNT(*) AS n FROM unresolved_refs
       GROUP BY reference_name ORDER BY n DESC, name ASC LIMIT ${intLit(limit)}`
    );
    return rows.map((r) => ({ name: r.name, count: r.n }));
  }

  /** How many DISTINCT names make up the backlog — the "occurrences vs unique
   *  symbols" split. valkey: ~19.8k occurrences across ~1.7k names, because a
   *  handful (ASSERT_EQ, assert…) recur thousands of times. */
  async getUnresolvedDistinctCount(): Promise<number> {
    const [row] = await this.q<{ n: number }>(
      'SELECT COUNT(*) AS n FROM (SELECT DISTINCT reference_name FROM unresolved_refs)'
    );
    return row?.n ?? 0;
  }

  /** Edge count by provenance — the status portal's "compiler-verified %"
   *  differentiator. `scip` = compiler-verified, `tree-sitter` = syntactic,
   *  `heuristic` = a synthesizer's bridge. NULL provenance folds into
   *  `tree-sitter` so the split always sums to the edge total. */
  async getEdgeProvenanceCounts(kinds?: EdgeKind[]): Promise<Array<{ provenance: string; count: number }>> {
    const where = kinds && kinds.length > 0 ? 'WHERE kind IN UNNEST(@kinds)' : '';
    return this.q<{ provenance: string; count: number }>(
      `SELECT COALESCE(provenance, 'tree-sitter') AS provenance, COUNT(*) AS count
       FROM edges ${where} GROUP BY COALESCE(provenance, 'tree-sitter') ORDER BY count DESC`,
      where ? { kinds } : undefined
    );
  }

  /** Most-called node ids (calls-edge fan-in) — feeds the dashboard's
   *  repo-aware "e.g. <popular symbol>" search placeholder. */
  async getTopCallTargets(limit = 20): Promise<Array<{ id: string; count: number }>> {
    return this.q<{ id: string; count: number }>(
      `SELECT target AS id, COUNT(*) AS count FROM edges WHERE kind = 'calls'
       GROUP BY target ORDER BY count DESC LIMIT ${intLit(limit)}`
    );
  }

  async getLastIndexedAt(): Promise<number | null> {
    const [row] = await this.q<{ t: number | null }>('SELECT MAX(indexed_at) AS t FROM files');
    return row?.t ?? null;
  }

  /** Per-process cache for the dominant-file aggregate — a full edges scan
   *  (~390ms of explore wall at 100 PU) whose answer is constant between
   *  pushes. Same lifecycle as statsCache: shared in-flight, cleared on
   *  write, dropped on failure. */
  private dominantCache: Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> | null = null;

  async getDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    if (this.dominantCache) return this.dominantCache;
    const p = this.readAggregate<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null>(
      'agg_dominant_file'
    ).then((hit) => (hit !== undefined ? hit : this.computeDominantFile()));
    this.dominantCache = p;
    p.catch(() => {
      if (this.dominantCache === p) this.dominantCache = null;
    });
    return p;
  }

  private async computeDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    const rows = await this.q<{ file_path: string; edge_count: number }>(
      `SELECT n.file_path AS file_path, COUNT(*) AS edge_count
       FROM edges e
       JOIN nodes n ON e.id = n.id
       JOIN nodes m ON e.target = m.id
       WHERE n.file_path = m.file_path
       GROUP BY n.file_path
       ORDER BY edge_count DESC
       LIMIT 20`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.file_path));
    if (filtered.length === 0 || filtered[0]!.edge_count < 20) return null;
    return {
      filePath: filtered[0]!.file_path,
      edgeCount: filtered[0]!.edge_count,
      nextEdgeCount: filtered[1]?.edge_count ?? 0,
    };
  }

  async getTopRouteFile(): Promise<{ filePath: string; routeCount: number; totalRoutes: number } | null> {
    const rows = await this.q<{ file_path: string; cnt: number }>(
      `SELECT file_path, COUNT(*) AS cnt
       FROM nodes
       WHERE kind = 'route'
       GROUP BY file_path
       ORDER BY cnt DESC
       LIMIT 20`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.file_path));
    if (filtered.length === 0) return null;
    const totalRoutes = filtered.reduce((sum, r) => sum + r.cnt, 0);
    const top = filtered[0]!;
    if (totalRoutes < 3 || top.cnt < 3) return null;
    if (top.cnt / totalRoutes < 0.3) return null;
    return { filePath: top.file_path, routeCount: top.cnt, totalRoutes };
  }

  async getRoutingManifest(limit = 40): Promise<{
    entries: Array<{ url: string; handler: string; handlerFile: string; handlerLine: number; handlerKind: string }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null> {
    const rows = await this.q<{
      url: string;
      handler: string;
      handler_file: string;
      handler_line: number;
      handler_kind: string;
    }>(
      `SELECT
        r.name AS url,
        h.name AS handler,
        h.file_path AS handler_file,
        h.start_line AS handler_line,
        h.kind AS handler_kind
       FROM nodes r
       JOIN edges e ON e.id = r.id
       JOIN nodes h ON e.target = h.id
       WHERE r.kind = 'route'
         AND e.kind IN ('references', 'calls')
         AND h.kind IN ('function', 'method', 'class')
       ORDER BY r.file_path, r.start_line
       LIMIT ${intLit(limit)}`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.handler_file));
    if (filtered.length < 3) return null;
    const fileCounts = new Map<string, number>();
    for (const r of filtered) {
      fileCounts.set(r.handler_file, (fileCounts.get(r.handler_file) ?? 0) + 1);
    }
    let topHandlerFile: string | null = null;
    let topHandlerFileCount = 0;
    for (const [file, count] of fileCounts) {
      if (count > topHandlerFileCount) {
        topHandlerFile = file;
        topHandlerFileCount = count;
      }
    }
    return {
      entries: filtered.map((r) => ({
        url: r.url,
        handler: r.handler,
        handlerFile: r.handler_file,
        handlerLine: r.handler_line,
        handlerKind: r.handler_kind,
      })),
      topHandlerFile,
      topHandlerFileCount,
      totalRoutes: filtered.length,
    };
  }

  // --- metadata / segment vocab ---

  async readSegments(keys: string[]): Promise<Map<string, string>> {
    type Part = {digest: string; payload: string};
    const rows = await this.readPrefixes<Part>('graph_segments', ['digest', 'payload'], {keys}) ?? await this.q<Part>(
      'SELECT digest, payload FROM graph_segments WHERE digest IN UNNEST(@keys)', {keys});
    return new Map(rows.map(r => [r.digest, r.payload]));
  }

  // Insert only absent digests. A retry or revert never overwrites a
  // published object. Even a writer that lost its lease can only add garbage.
  async stageSegments(objects: Map<string, string>, required: Set<string>): Promise<number> {
    await this.ensureReady();
    try {
      return await this.db.runTransactionAsync(async txn => {
        // Keep the existence check and corruption fence inside the transaction.
        // A generated column shifts hashing to mutation time, including repairs.
        const actual = process.env.SPANNERCG_STORED_DIGEST === '1' ? 'payload_digest' : 'LOWER(TO_HEX(SHA256(payload)))';
        const [rows] = await txn.run({
          ...this.statement(`SELECT digest, ${actual} AS actual
            FROM graph_segments WHERE digest IN UNNEST(@keys)`, {keys: [...required]}),
          json: true,
        });
        if (rows.some(r => r.digest !== r.actual)) {
          await releaseTransaction(txn);
          throw Error('Corrupt graph segment');
        }
        const existing = new Set(rows.map(row => row.digest));
        const fresh = [];
        for (const digest of required) {
          if (existing.has(digest)) continue;
          const payload = objects.get(digest);
          if (!payload) {
            await releaseTransaction(txn);
            throw Error('Missing shared graph segment. Rebuild before publishing.');
          }
          fresh.push({digest, payload});
        }
        if (fresh.length) (this.repoId ? sharedMutations(this.repoId, txn) : txn).upsert('graph_segments', fresh);
        await txn.commit();
        return fresh.length;
      });
    } catch (err) {
      this.onRpcError(err);
      throw err;
    }
  }

  async getMetadata(key: string): Promise<string | null> {
    const rows = await this.q<{ value: string }>(
      'SELECT value FROM project_metadata WHERE key = @k',
      { k: key }
    );
    return rows[0]?.value ?? null;
  }

  async setMetadata(key: string, value: string): Promise<void> {
    await this.ensureReady();
    try {
      await this.db.table(this.metadataTable).upsert(this.metadataRow(key, value));
    } catch (err) {
      this.onRpcError(err);
      throw err;
    }
  }

  /**
   * Compare-and-set a metadata key in ONE read-write transaction (registry
   * design §4.1 step 3 — the per-repo fence key). `allow` decides from the
   * current value (null = absent) whether the write may proceed; returns
   * whether it did. The read acquires the row's lock, so two racing CAS
   * calls serialize — exactly one of `allow(old)` views can win.
   */
  async casMetadata(
    key: string,
    next: string,
    allow: (current: string | null, observed: string | null) => boolean,
    observeKey = key,
    publication?: { entries: Record<string, string>; apply?: GraphPatch }
  ): Promise<boolean> {
    await this.ensureReady();
    try {
      return await this.db.runTransactionAsync(async (txn) => {
        const [rows] = await txn.run({
          ...this.statement('SELECT key, value FROM project_metadata WHERE key IN (@k, @other)', { k: key, other: observeKey }),
          json: true,
        });
        // The prior checkpoint and fence are observed at the same serializable read.
        const values = new Map(rows.map(row => [row.key as string, row.value as string]));
        if (!allow(values.get(key) ?? null, values.get(observeKey) ?? null)) {
          await releaseTransaction(txn);
          return false;
        }
        // Use the same scoped serializer as BatchWrite. The predicate,
        // patch, checkpoint and new fence all share one commit or abort.
        if (publication) {
          publication.apply?.(this.repoId ? sharedMutations(this.repoId, txn) : txn);
          const now = Date.now();
          txn.upsert(this.metadataTable, Object.entries(publication.entries)
            .map(([k, v]) => this.metadataRow(k, v, now)));
        }
        txn.upsert(this.metadataTable, this.metadataRow(key, next));
        await txn.commit();
        return true;
      });
    } catch (err) {
      this.onRpcError(err);
      throw err;
    }
  }

  /**
   * Upsert a batch of metadata entries atomically, optionally guarded by a
   * predicate over another key read IN the same transaction (registry
   * design §4.3 rule 3: stampMetadata must not let a finishing zombie
   * overwrite a newer writer's values). Returns false — writing nothing —
   * when the guard rejects.
   */
  async stampMetadataAtomic(
    entries: Record<string, string>,
    guard?: { key: string; expect: (current: string | null) => boolean }
  ): Promise<boolean> {
    await this.ensureReady();
    try {
      return await this.db.runTransactionAsync(async (txn) => {
        if (guard) {
          const [rows] = await txn.run({
            ...this.statement('SELECT value FROM project_metadata WHERE key = @k', { k: guard.key }),
            json: true,
          });
          const current = (rows[0]?.value as string | undefined) ?? null;
          if (!guard.expect(current)) {
            await releaseTransaction(txn);
            return false;
          }
        }
        const now = Date.now();
        txn.upsert(
          this.metadataTable,
          Object.entries(entries).map(([key, value]) => this.metadataRow(key, value, now))
        );
        await txn.commit();
        return true;
      });
    } catch (err) {
      this.onRpcError(err);
      throw err;
    }
  }

  async getSegmentNameCounts(segments: string[]): Promise<Map<string, number>> {
    if (segments.length === 0) return new Map();
    const rows = await this.q<{ segment: string; n: number }>(
      `SELECT segment, COUNT(*) AS n FROM name_segment_vocab
       WHERE segment IN UNNEST(@segs) GROUP BY segment`,
      { segs: segments }
    );
    return new Map(rows.map((r) => [r.segment, r.n]));
  }

  async getSegmentCoOccurrence(
    variants: Array<{ segment: string; word: string }>,
    minWords: number,
    limit: number
  ): Promise<Array<{ name: string; matches: number }>> {
    if (variants.length === 0) return [];
    // Fold variants back to their original word inside SQL, same as SQLite
    // (#1146) — via an UNNEST(STRUCT) join instead of a CASE ladder.
    const rows = await this.q<{ name: string; matches: number }>(
      `SELECT v.name, COUNT(DISTINCT m.word) AS matches
       FROM name_segment_vocab v
       JOIN UNNEST(@pairs) AS m ON v.segment = m.segment
       GROUP BY v.name
       HAVING matches >= ${intLit(minWords)}
       ORDER BY matches DESC, LENGTH(v.name) ASC
       LIMIT ${intLit(limit)}`,
      { pairs: variants }
    );
    return rows;
  }

  async getNamesForSegment(segment: string, limit: number): Promise<string[]> {
    const rows = await this.q<{ name: string }>(
      `SELECT name FROM name_segment_vocab WHERE segment = @s ORDER BY LENGTH(name) ASC LIMIT ${intLit(limit)}`,
      { s: segment }
    );
    return rows.map((r) => r.name);
  }

  async getDistinctNodeNames(limit: number, offset: number): Promise<string[]> {
    const rows = await this.q<{ name: string }>(
      `SELECT DISTINCT name FROM nodes WHERE kind NOT IN ('file', 'import')
       ORDER BY name LIMIT ${intLit(limit)} OFFSET ${intLit(offset)}`
    );
    return rows.map((r) => r.name);
  }

  // ===========================================================================
  // Write path (phase 3 — docs/design/spanner-backend.md §5)
  // ===========================================================================

  /**
   * Pack within one dependency stage. Charge 128 mutations per node for the
   * generated columns and search/secondary indexes, 32 for the other tables
   * (including composite and pooled keys). Leave margin below 80k mutations
   * and bound bytes separately. Indexed cascades have unknown fan-out, so
   * node deletes must never go through this packer.
   */
  private async upsertStage(tables: Parameters<SpannerStore['writeGroups']>[0]): Promise<void> {
    const groups = this.writeGroups(tables);
    const parallelism = SpannerStore.envConcurrency('SPANNERCG_BATCHWRITE_CONCURRENCY', 1);
    await this.batchWrite(groups, Math.ceil(groups.length / parallelism));
  }

  private writeGroups(tables: Partial<Record<
    'nodes' | 'edges' | 'unresolved_refs' | 'name_segment_vocab' | 'files' | 'file_contents',
    Record<string, unknown>[]
  >>, operation: 'upsert' | 'update' = 'upsert'): SpannerMutationGroup[] {
    const parallelism = SpannerStore.envConcurrency('SPANNERCG_BATCHWRITE_CONCURRENCY', 1);
    const maxBytes = Math.min(resolveByteBudget(), 2 * 1024 * 1024);
    const overhead = 128 + Buffer.byteLength(this.repoId ?? '');
    const groups: SpannerMutationGroup[] = [];
    const pending = new Map<string, object[]>();
    let mods = 0, bytes = 0;
    const flush = () => {
      if (!pending.size) return;
      groups.push(this.group(g => {
        for (const [table, rows] of pending) g[operation](table, rows);
      }));
      pending.clear();
      mods = bytes = 0;
    };
    // Sort owned staging arrays by leading physical key before dividing the
    // work into contiguous ranges. file_seq and ref seq are already assigned.
    const key = (r: Record<string, unknown>) => String(r.id ?? r.ref_id ?? r.path ?? r.segment);
    for (const [table, rows] of Object.entries(tables)) {
      if (parallelism > 1) rows.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
      const charge = table === 'nodes' ? 128 : 32;
      for (const row of rows) {
        const size = estimateUtf8Bytes(row) + overhead;
        if (mods + charge > 60_000 || bytes + size > maxBytes) flush();
        if (!pending.has(table)) pending.set(table, []);
        pending.get(table)!.push(row);
        mods += charge;
        bytes += size;
      }
    }
    flush();
    return groups;
  }

  // Node keys are only safe here after draining all their outgoing edges.
  private deleteGroups(table: 'edges' | 'unresolved_refs' | 'files' | 'nodes' | 'file_contents',
    keys: Parameters<SpannerMutationGroup['deleteRows']>[1]): SpannerMutationGroup[] {
    const overhead = 128 + Buffer.byteLength(this.repoId ?? '');
    return chunkByBudget(keys, k => estimateUtf8Bytes(k) + overhead, table === 'nodes' ? 400 : 1024, Math.min(resolveByteBudget(), 2 * 1024 * 1024))
      .map(slice => this.group(g => g.deleteRows(table, slice)));
  }

  // Retry at group granularity. The SDK may commit groups in any order.
  private async batchWrite(
    groups: SpannerMutationGroup[], rangeSize = Infinity, guard?: () => Promise<void>
  ): Promise<void> {
    if (!groups.length) return;
    const GROUPS_PER_REQUEST = Math.min(rangeSize,
      SpannerStore.envConcurrency('SPANNERCG_BATCHWRITE_GROUPS', 10_000, 10_000));
    // Transient failures (codes 4/8/10/13/14, excluding message-size 8, plus
    // dropped connections) retry only the uncommitted subset of each chunk.
    const MAX_ATTEMPTS = 4;
    const sendChunk = (chunk: SpannerMutationGroup[]): Promise<void> =>
      runBatchWriteChunkWithRetry({
        label: 'Spanner',
        chunk,
        maxAttempts: MAX_ATTEMPTS,
        backoffMs: (attempt) => jitteredBackoffMs(attempt),
        beforeAttempt: async () => {
          await this.ensureReady();
          // A claimed writer can lose its lease during retry backoff.
          await guard?.();
        },
        openStream: (reqGroups) => this.db.batchWriteAtLeastOnce(reqGroups),
        onRpcError: (e) => this.onRpcError(e),
        wrapStreamError: (e) => SpannerStore.asBackendError(e),
        getGroupTargets: (g) => this.groupTargets.get(g),
      });
    // Concurrent in-flight requests WITHIN this call: groups are independent
    // atomic units using idempotent mutations (`upsert`/`deleteRows`/`update`),
    // so parallel chunks cannot interleave into wrong state — and callers
    // already sequence dependent stages (nodes→edges→files) across separate
    // batchWrite calls. Default 1 preserves historical behavior.
    const CONCURRENCY = SpannerStore.envConcurrency('SPANNERCG_BATCHWRITE_CONCURRENCY', 1);
    // Requests are bounded by BYTES as well as by group count: Spanner rejects
    // any request over 100MiB, and count alone says nothing about size — a
    // stored-source push of ~24KB average file bodies (roslyn) built a ~237MB
    // request at 10,000 groups and failed deterministically. Group sizes were
    // estimated at construction (see group()); a group with no recorded size
    // charges a conservative default.
    const MAX_BYTES = resolveByteBudget();
    const sizeOf = (g: SpannerMutationGroup): number => this.groupBytes.get(g) ?? 1024;
    for (const g of groups) {
      const est = sizeOf(g);
      if (est > SPANNER_REQUEST_HARD_LIMIT * 0.95) {
        throw new Error(
          `A single Spanner mutation group is ~${Math.round(est / 1024 / 1024)}MB — over Spanner's 100MiB ` +
          `per-request limit and impossible to send. This indicates a single oversized row; please report it.`
        );
      }
    }
    const chunks = chunkByBudget(groups, sizeOf, GROUPS_PER_REQUEST, MAX_BYTES);
    let next = 0;
    let firstError: unknown = null;
    const worker = async (): Promise<void> => {
      while (firstError === null) {
        const mine = next++;
        if (mine >= chunks.length) return;
        try {
          await sendChunk(chunks[mine]!);
        } catch (e) {
          if (firstError === null) firstError = e;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length || 1) }, () => worker()));
    if (firstError !== null) throw firstError;
  }

  /** Per-group serialized-size estimates and `{ table, key }` target metadata,
   *  recorded as groups are built. WeakMap so group lifetime is unchanged. */
  private groupBytes = new WeakMap<SpannerMutationGroup, number>();
  private groupTargets = new WeakMap<SpannerMutationGroup, GroupTargetMeta[]>();

  private group(build: (g: SpannerMutationGroup) => void): SpannerMutationGroup {
    const g = new this.mod.MutationGroup();
    let bytes = 0;
    const targets: GroupTargetMeta[] = [];
    const metered = withByteMeter(g, (n) => { bytes += n; }, { onMutation: (m) => targets.push(m) });
    build(this.repoId ? sharedMutations(this.repoId, metered) : metered);
    this.groupBytes.set(g, bytes);
    this.groupTargets.set(g, targets);
    return g;
  }

  private static fileToRow(file: FileRecord, nodes: number): Record<string, unknown> {
    return {
      path: file.path,
      content_hash: file.contentHash,
      language: file.language,
      size: Math.trunc(file.size),
      modified_at: Math.trunc(file.modifiedAt),
      indexed_at: Math.trunc(file.indexedAt),
      node_count: Math.trunc(file.nodeCount ?? nodes),
      errors: file.errors ? JSON.stringify(file.errors) : null,
      scip_doc_hash: file.scipDocHash ?? null,
      extractor_version: file.extractorVersion ?? null,
    };
  }

  private static nodeToRow(node: Node, fileSeq: number): Record<string, unknown> {
    return {
      id: node.id,
      kind: node.kind,
      name: clampIndexedString(node.name),
      qualified_name: clampIndexedString(node.qualifiedName, 4000),
      file_path: clampIndexedString(node.filePath),
      language: node.language,
      start_line: Math.trunc(node.startLine),
      end_line: Math.trunc(node.endLine),
      start_column: Math.trunc(node.startColumn),
      end_column: Math.trunc(node.endColumn),
      docstring: node.docstring ?? null,
      signature: node.signature ?? null,
      visibility: node.visibility ?? null,
      is_exported: node.isExported === true,
      is_async: node.isAsync === true,
      is_static: node.isStatic === true,
      is_abstract: node.isAbstract === true,
      decorators: node.decorators ? JSON.stringify(node.decorators) : null,
      type_parameters: node.typeParameters ? JSON.stringify(node.typeParameters) : null,
      return_type: node.returnType ?? null,
      file_seq: fileSeq,
      updated_at: Math.trunc(node.updatedAt ?? Date.now()),
    };
  }

  /**
   * Vocab rows for one node — the (segment → name) pairs prose search looks
   * up. Both columns form name_segment_vocab's PRIMARY KEY, so the pair
   * counts toward Spanner's 8,192-byte key cap: the name must go through the
   * SAME clamp nodeToRow applies, or a single pathological identifier kills
   * the entire push (valkey's valkeymodule.h — a macro-collapsed 21,838-byte
   * "function" name — did exactly that). Clamping before splitting keeps
   * every vocab row pointing at the name as remotely stored; segments are
   * ≤32 chars by construction, so the clamped pair sits far inside budget.
   */
  static vocabRowsForNode(node: Pick<Node, 'name' | 'kind'>): Array<{ segment: string; name: string }> {
    if (node.kind === 'file' || node.kind === 'import') return [];
    const name = clampIndexedString(node.name);
    return splitIdentifierSegments(name).map((segment) => ({ segment, name }));
  }

  private static edgeToRow(edge: Edge, sourceFilePath?: string, slot?: number): Record<string, unknown> {
    const sfp = sourceFilePath ?? edge.sourceFilePath;
    if (!sfp) {
      // NOT NULL column: every writer must know the source's file. Bundles
      // pass their own file path; restored fan-in edges carry it from the
      // local join. Failing loudly beats writing a lie.
      throw new Error(`edge ${edge.source}→${edge.target} (${edge.kind}) has no source file path`);
    }
    return {
      id: edge.source, // interleave parent key = source node id
      target: edge.target,
      kind: edge.kind,
      line_key: slot ?? Math.trunc(edge.line ?? -1),
      col_key: slot === undefined ? Math.trunc(edge.column ?? -1) : OCCURRENCE_TAG,
      line: edge.line == null ? null : Math.trunc(edge.line),
      col: edge.column == null ? null : Math.trunc(edge.column),
      provenance: edge.provenance ?? null,
      metadata: edge.metadata ? JSON.stringify(edge.metadata) : null,
      source_file_path: sfp,
    };
  }

  private static edgeRows(edges: Edge[], sourceFilePath?: string) {
    // Match SQLite's exact-site dedup before numbering repeated relationships.
    const seen = new Set<string>();
    const unique = edges.filter(e => {
      const key = JSON.stringify([e.source, e.target, e.kind, e.line ?? -1, e.column ?? -1]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const slots = symbolIdentity() ? occurrenceSlots(unique, relationship) : undefined;
    return unique.map((edge, i) => SpannerStore.edgeToRow(edge, sourceFilePath, slots?.[i]));
  }

  /**
   * Deterministic 36-char UUIDv8-shaped key for an `unresolved_refs` row.
   * Hash the unclamped owner and reference. In semantic mode the ordinal
   * identifies an occurrence within that group. Legacy mode also hashes the
   * coordinates and only numbers exact duplicates. This ensures:
   *  1. Replaying a `MutationGroup` or re-pushing an un-receipted file after
   *     a Stage-1 crash hits the exact same PK via `upsert()` (zero
   *     `ALREADY_EXISTS` and zero duplicate rows).
   *  2. Distinct exact-duplicate unresolved refs within the same file bundle
   *     receive monotonically increasing `dupOrdinal` (`0, 1, ...`), keeping
   *     local SQLite and remote Spanner row counts 1:1 without schema changes.
   */
  static deterministicRefId(ref: UnresolvedReference, dupOrdinal = 0, anchor?: Record<string, unknown>): string {
    const d = createHash('sha256')
      .update(ref.filePath ?? '').update('\0')
      .update(ref.fromNodeId).update('\0')
      .update(ref.referenceName).update('\0')
      .update(ref.referenceKind).update('\0')
      .update(anchor ? `map1\0${anchor.line}\0${anchor.col}\0` : symbolIdentity() ? 'occ1\0' : `${Math.trunc(ref.line)}\0${Math.trunc(ref.column)}\0`)
      .update(String(dupOrdinal))
      .digest();
    // Stamp RFC 9562 version 8 (custom deterministic) + variant 10xx bits.
    d[6] = (d[6]! & 0x0f) | 0x80;
    d[8] = (d[8]! & 0x3f) | 0x80;
    const hex = d.subarray(0, 16).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  private refToRow(ref: UnresolvedReference, dupOrdinal: number | undefined): Record<string, unknown> {
    return {
      ref_id: dupOrdinal == null ? '' : SpannerStore.deterministicRefId(ref, dupOrdinal),
      seq: this.refSeq++,
      from_node_id: ref.fromNodeId,
      reference_name: clampIndexedString(ref.referenceName),
      reference_kind: ref.referenceKind,
      line: Math.trunc(ref.line),
      col: Math.trunc(ref.column),
      candidates: ref.candidates ? JSON.stringify(ref.candidates) : null,
      file_path: clampIndexedString(ref.filePath ?? ''),
      language: ref.language ?? 'unknown',
      // Preserve retry-queue state when present (stateless writer, task #25):
      // a parked-as-failed ref must round-trip through Spanner with its tail,
      // or the #1240 second-chance retry dies with the local database.
      status: (ref as { status?: string }).status ?? 'pending',
      name_tail: clampIndexedString((ref as { nameTail?: string }).nameTail ?? ''),
    };
  }

  /**
   * Store extraction output for a batch of files — the Spanner equivalent of
   * per-file `storeFileBundle` transactions, restructured as the THREE-STAGE
   * flush the interleaved schema requires (an interleaved edge's parent node
   * must exist at insert):
   *   1. node rows + unresolved refs + segment vocab
   *   2. edge rows (only after every stage-1 group landed)
   *   3. `files` rows (only after stage 2) — a crash between stages leaves
   *      orphan rows but no `files` row, so the file re-indexes and
   *      idempotent `upsert` + pre-push cleanup heals everything.
   *
   * A bundle's `edges` are the edges its file OWNS (source node lives in the
   * file). `file_seq` stamps extraction order per file — the Spanner
   * replacement for SQLite rowid ordering (§4.4).
   */
  async storeFileBundles(
    bundles: Array<{ nodes: Node[]; edges: Edge[]; refs: UnresolvedReference[]; file: FileRecord }>
  ): Promise<void> {
    if (bundles.length === 0) return;
    this.namesCache = null;
    this.statsCache = null;
    this.dominantCache = null;
    this.dropSearchShim();

    const {nodes, vocab, refs, edges, files} = this.bundleRows(bundles);
    const positions = positionMaps() && anchorRows({nodes, refs, edges, files});
    if (positions) this.mappedRefIds(bundles, refs);
    await this.upsertStage({ nodes, name_segment_vocab: vocab, unresolved_refs: refs });
    await this.upsertStage({ edges });
    await this.upsertStage({ files });
    if (positions) for (const [path, runs] of positions.maps) this.cachePositions(path, runs);
  }

  // Hash the unclamped reference and logical site only after fitting. Only
  // exact duplicates at that site require numbering.
  private mappedRefIds(bundles: Parameters<SpannerStore['storeFileBundles']>[0], rows: Record<string, unknown>[]) {
    const counts = new Map<string, number>();
    let i = 0;
    for (const b of bundles) for (const ref of b.refs) {
      const row = rows[i++]!;
      const key = JSON.stringify([ref.filePath ?? '', ref.fromNodeId, ref.referenceName, ref.referenceKind, row.line, row.col]);
      const ordinal = counts.get(key) ?? 0;
      counts.set(key, ordinal + 1);
      row.ref_id = SpannerStore.deterministicRefId(ref, ordinal, row);
    }
  }

  private bundleRows(bundles: Parameters<SpannerStore['storeFileBundles']>[0]) {
    // --- stage 1: nodes + refs + vocab ---
    const nodes: Record<string, unknown>[] = [];
    const vocab: Record<string, unknown>[] = [];
    const refs: Record<string, unknown>[] = [];
    const vocabSeen = new Set<string>();
    const refTupleCounts = new Map<string, number>();
    const edges: Record<string, unknown>[] = [];
    const stable = symbolIdentity(), mapped = positionMaps();
    for (const bundle of bundles) {
      bundle.nodes.forEach((node, i) => {
        nodes.push(SpannerStore.nodeToRow(node, i));
        for (const row of SpannerStore.vocabRowsForNode(node)) {
          const key = `${row.segment}|${row.name}`;
          if (vocabSeen.has(key)) continue;
          vocabSeen.add(key);
          vocab.push(row);
        }
      });
      const slots = stable && !mapped && occurrenceSlots(bundle.refs, r =>
        JSON.stringify([r.filePath ?? '', r.fromNodeId, r.referenceName, r.referenceKind]));
      bundle.refs.forEach((ref, i) => {
        if (mapped || slots) {
          refs.push(this.refToRow(ref, slots ? slots[i] : undefined));
          return;
        }
        const sig =
          `${ref.filePath ?? ''}\0${ref.fromNodeId}\0${ref.referenceName}\0` +
          `${ref.referenceKind}\0${Math.trunc(ref.line)}\0${Math.trunc(ref.column)}`;
        const dupOrdinal = refTupleCounts.get(sig) ?? 0;
        refTupleCounts.set(sig, dupOrdinal + 1);
        refs.push(this.refToRow(ref, dupOrdinal));
      });
      for (const row of SpannerStore.edgeRows(bundle.edges, bundle.file.path)) edges.push(row);
    }
    return {nodes, vocab, refs, edges, files: bundles.map(b => SpannerStore.fileToRow(b.file, b.nodes.length))};
  }

  /** The claimed path has every changed owner (including incoming edges)
   * in the durable recovery plan. A direct unclaimed call can only patch
   * stable node sets, as it cannot prove coverage of other owners. */
  async patchBundles(
    bundles: Parameters<SpannerStore['storeFileBundles']>[0],
    bodies: Array<{path: string; content: string; contentHash: string}>,
    guard?: () => Promise<void>,
    plan?: { prior?: Parameters<SpannerStore['storeFileBundles']>[0]; removed: string[];
      bodyPaths: string[]; stats: PatchStats; receipts?: Map<string, FileRecord>; commit?: CommitPatch }
  ): Promise<boolean> {
    type Row = Record<string, unknown>;
    const stats = plan?.stats;
    const fallback = (reason: string) => {
      if (stats) stats.fallback = reason;
      return false;
    };
    const removed = plan?.removed ?? [];
    const paths = [...bundles.map(b => b.file.path), ...removed];
    if (paths.some(p => clampIndexedString(p) !== p) ||
        bundles.some(b => b.nodes.some(n => n.filePath !== b.file.path))) return fallback('owner');

    const current = this.bundleRows(bundles);
    if (!plan && (current.nodes.length > 256 || current.refs.length + current.edges.length > 1500)) return false;
    let before: {nodes: Row[]; refs: Row[]; edges: Row[]; files?: Row[]};
    if (plan?.prior) {
      const seq = this.refSeq;
      before = this.bundleRows(plan.prior);
      this.refSeq = seq;
    } else {
      // Structural edits must scan edges by OLD source keys. The legacy
      // stable-only path can overlap all three reads and reject new keys.
      const nodeLimit = plan ? 65536 : 256, rowLimit = plan ? 65536 : 1500;
      const outgoing = (ids: unknown[]) => ids.length ? this.rawQuery<Row>(
        `SELECT id, target, kind, line_key, col_key, line, col, provenance, metadata, source_file_path
         FROM edges WHERE id IN UNNEST(@ids) LIMIT ${rowLimit + 1}`, {ids}) : [];
      const [nodes, refs, stable] = await Promise.all([
        this.rawQuery<Row>(`SELECT ${NODE_COLS} FROM nodes WHERE file_path IN UNNEST(@paths) LIMIT ${nodeLimit + 1}`, {paths}),
        this.rawQuery<Row>(`SELECT ref_id, from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language, status, name_tail
          FROM unresolved_refs WHERE file_path IN UNNEST(@paths) LIMIT ${rowLimit + 1}`, {paths}),
        plan ? undefined : outgoing(current.nodes.map(n => n.id)),
      ]);
      if (nodes.length > nodeLimit || refs.length > rowLimit) return fallback('read-limit');
      const edges = stable ?? await outgoing(nodes.map(n => n.id));
      if (edges.length > rowLimit) return fallback('read-limit');
      before = {nodes, refs, edges};
    }

    if (!plan) {
      const prior = new Map(before.nodes.map(n => [n.id, n]));
      if (prior.size !== current.nodes.length || current.nodes.some(n => {
        const old = prior.get(n.id);
        return !old || old.file_path !== n.file_path || old.name !== n.name || old.kind !== n.kind;
      })) return false;
    }
    let positions: ReturnType<typeof anchorRows> | undefined;
    if (positionMaps()) {
      const receipts = plan?.receipts ?? await this.getFilesByPaths(paths);
      const images = new Map<string, Runs>();
      for (const f of before.files ?? []) {
        const receipt = receipts.get(f.path as string);
        if (receipt?.positionMap == null) return fallback('position-format');
        f.position_map = receipt.positionMap;
        images.set(receipt.path, parseRuns(receipt.positionMap));
      }
      positions = anchorRows(current, before, plan?.prior ? images : undefined);
      this.mappedRefIds(bundles, current.refs);
      if (plan?.prior) this.mappedRefIds(plan.prior, before.refs);
      if (stats) {
        stats.compactions = (stats.compactions ?? 0) + positions.compactions;
        stats.positionMaps = (stats.positionMaps ?? 0) + current.files.filter(f =>
          f.position_map !== receipts.get(f.path as string)?.positionMap).length;
      }
    }
    // Preserve the last actual node update time on extraction-only refreshes.
    // file_seq is observable in search tie breaks. Reference seq is synthetic.
    const stable = symbolIdentity();
    const diff = (old: Row[], next: Row[], key: (row: Row) => unknown,
      project?: (row: Row) => Row) => {
      const moved: Row[] = [];
      const missing = new Map(old.map(r => [key(r), r]));
      const upsert = next.filter(row => {
        const k = key(row), prev = missing.get(k);
        missing.delete(k);
        if (!prev) return true;
        let location = false;
        for (const f in prev) {
          if (f === 'updated_at' || f === 'seq' || prev[f] === row[f]) continue;
          if (!stable || !project || !locationFields.has(f)) return true;
          location = true;
        }
        if (location && project) moved.push(project(row));
        return false;
      });
      return {upsert, moved, missing: [...missing.values()]};
    };
    // Use absolute replacement values, never increments. BatchWrite can
    // deliver a group more than once. Compare stored anchors after mapping.
    const locationFields = new Set(['line', 'col', 'start_line', 'end_line', 'start_column', 'end_column', 'file_seq']);
    const nodes = diff(before.nodes, current.nodes, n => n.id,
      ({id, start_line, end_line, start_column, end_column, file_seq, updated_at}) =>
        ({id, start_line, end_line, start_column, end_column, file_seq, updated_at}));
    const edges = diff(before.edges, current.edges, e => JSON.stringify(edgeKey(e)),
      ({id, target, kind, line_key, col_key, line, col}) => ({id, target, kind, line_key, col_key, line, col}));
    const refs = diff(before.refs, current.refs, r => r.ref_id, ({ref_id, line, col}) => ({ref_id, line, col}));
    const moves = {nodes: nodes.moved, edges: edges.moved, unresolved_refs: refs.moved};
    const relocations = nodes.moved.length + edges.moved.length + refs.moved.length;
    const files = diff(before.files ?? [], current.files, f => f.path).upsert;
    // Vocab is append-only. A new or renamed symbol needs its segments.
    const names = new Set(before.nodes.filter(n => n.kind !== 'file' && n.kind !== 'import').map(n => n.name));
    const vocab = current.vocab.filter(v => !names.has(v.name));
    const dead = nodes.missing.map(n => n.id as string);
    const obsolete = refs.missing.map(r => r.ref_id as string);
    const content = bodies.map(b => ({path: b.path, content: b.content, content_hash: b.contentHash}));
    const present = new Set(bodies.map(b => b.path));
    const absent = (plan?.bodyPaths ?? paths).filter(p => !present.has(p));
    const upserts = nodes.upsert.length + edges.upsert.length + refs.upsert.length;
    const deletes = dead.length + edges.missing.length + obsolete.length;
    const auxiliary = files.length + removed.length + vocab.length + absent.length + content.length;
    if (stats) {
      stats.beforeRows += before.nodes.length + before.edges.length + before.refs.length;
      stats.afterRows += current.nodes.length + current.edges.length + current.refs.length;
      stats.upserts += upserts;
      stats.relocations = (stats.relocations ?? 0) + relocations;
      stats.deletes += deletes;
      stats.auxiliary += auxiliary;
    }
    if (!upserts && !relocations && !deletes && !auxiliary) return true;

    const stages: SpannerMutationGroup[][] = [];
    let atomic: {apply: GraphPatch; commit: CommitPatch} | undefined;
    const cost = 32 * (upserts + relocations + deletes + auxiliary) + 96 * (nodes.upsert.length + nodes.moved.length + dead.length);
    if (cost <= 60_000) {
      // Count every cascaded edge against the budget, but let Spanner
      // remove it with the source. No delete ever targets a retained node.
      const doomed = new Set(dead);
      const stale = edges.missing.filter(e => !doomed.has(e.id as string)).map(edgeKey);
      const apply: GraphPatch = g => {
        if (stale.length) g.deleteRows('edges', stale);
        if (dead.length) g.deleteRows('nodes', dead);
        if (obsolete.length) g.deleteRows('unresolved_refs', obsolete);
        if (nodes.upsert.length) g.upsert('nodes', nodes.upsert);
        if (vocab.length) g.upsert('name_segment_vocab', vocab);
        if (edges.upsert.length) g.upsert('edges', edges.upsert);
        if (refs.upsert.length) g.upsert('unresolved_refs', refs.upsert);
        for (const [table, rows] of Object.entries(moves)) if (rows.length) g.update(table, rows);
        if (removed.length) g.deleteRows('files', removed);
        if (files.length) g.upsert('files', files);
        if (content.length) g.upsert('file_contents', content);
        if (absent.length) g.deleteRows('file_contents', absent);
      };
      const limit = Math.min(resolveByteBudget(), 4 * 1024 * 1024);
      if (plan?.commit) {
        // Meter scoped keys without encoding a throwaway BatchWrite proto.
        let bytes = 0;
        const skip = () => {};
        const meter = withByteMeter({insert: skip, update: skip, upsert: skip, deleteRows: skip}, n => bytes += n);
        apply(this.repoId ? sharedMutations(this.repoId, meter) : meter);
        if (bytes <= limit) {
          atomic = {apply, commit: plan.commit};
          plan.stats.groups++;
          plan.stats.estimatedBytes += bytes;
        }
      } else {
        const group = this.group(apply);
        if ((this.groupBytes.get(group) ?? Infinity) <= limit) stages.push([group]);
      }
    }
    if (!atomic && !stages.length) {
      if (!plan) return false;
      // Each stage may replay in arbitrary order. Drain outgoing edges
      // before packing node deletes so cascades cannot exceed the budget.
      stages.push([
        ...this.deleteGroups('edges', edges.missing.map(edgeKey)),
        ...this.deleteGroups('unresolved_refs', obsolete),
        ...this.writeGroups(moves, 'update'),
        ...this.writeGroups({nodes: nodes.upsert, name_segment_vocab: vocab, unresolved_refs: refs.upsert}),
      ], [
        ...this.deleteGroups('nodes', dead),
        ...this.writeGroups({edges: edges.upsert}),
      ], [
        ...this.deleteGroups('files', removed),
        ...this.writeGroups({files}),
      ], [
        ...this.deleteGroups('file_contents', absent),
        ...this.writeGroups({file_contents: content}),
      ]);
    }

    this.namesCache = this.statsCache = this.dominantCache = null;
    this.dropSearchShim();
    if (atomic) {
      try {
        if (!await atomic.commit(atomic.apply)) await this.batchWrite([this.group(atomic.apply)], Infinity, guard);
      } catch (err) {
        if (SpannerStore.missingContentTable(err)) return fallback('content-schema');
        throw err;
      }
    }
    for (const groups of stages) {
      if (stats) {
        stats.groups += groups.length;
        for (const g of groups) stats.estimatedBytes += this.groupBytes.get(g) ?? 0;
      }
      try {
        await this.batchWrite(groups, Infinity, guard);
      } catch (err) {
        // No writes landed if the sole atomic group was rejected. A partial
        // staged failure must instead be recovered through the durable plan.
        if (SpannerStore.missingContentTable(err)) {
          if (stages.length === 1) return fallback('content-schema');
          if (groups === stages.at(-1)) continue; // Only optional source rows remain on legacy databases.
        }
        throw err;
      }
    }
    if (positions) for (const [path, runs] of positions.maps) this.cachePositions(path, runs);
    return true;
  }

  /**
   * Remove files and every row hanging off them — the Spanner
   * delete-by-file. Outgoing edges cascade with their source nodes
   * (interleave `ON DELETE CASCADE`); INCOMING cross-file edges into the
   * deleted nodes are collected and deleted explicitly FIRST, so no dangling
   * edge ever points at a missing node. Refs and file rows go by key range.
   */
  async deleteFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    this.namesCache = null;
    this.statsCache = null;
    this.dominantCache = null;
    this.dropSearchShim();
    // Bounded requests throughout: an unbounded UNNEST over tens of
    // thousands of paths exceeded Omni's read deadline outright (observed
    // healing a partially-pushed IntelliJ database), and even on real
    // Spanner giant reads/planning are the wrong shape. Per-chunk deletes
    // are idempotent, so a death converges on retry regardless of which
    // subset of chunks completed — a finished chunk's files are simply
    // un-receipted and re-push later; an interrupted chunk's marker rows
    // survive (marker-last below) and re-enter it into toDelete.
    // An incoming edge whose doomed SOURCE lives in another chunk gets an
    // explicit delete here AND dies with its node there: also idempotent.
    const PATH_CHUNK = 500;
    const ID_CHUNK = 5000;

    // The chunk READS get the same transient-retry batchWrite has: 6
    // concurrent read+commit chains materially raise UNAVAILABLE exposure on
    // a memory-capped local endpoint (Omni), and a single dropped read would
    // otherwise abort the whole delete phase. Reads are side-effect-free, so
    // retrying is strictly safe.
    const indexRows = async <T>(
      table: 'nodes' | 'edges' | 'unresolved_refs', index: string, columns: string,
      field: 'file_path' | 'target', keys: string[]
    ): Promise<T[]> => {
      for (let attempt = 1; ; attempt++) {
        try {
          const rows = await this.readPrefixes<T>(table, columns.split(', '), { index, keys });
          if (rows) return rows;
          return await this.q<T>(
            `SELECT ${columns} FROM ${table} WHERE ${field} IN UNNEST(@keys)`, { keys }
          );
        } catch (e) {
          if (attempt >= 4 || !SpannerStore.isTransient(e)) throw e;
          await new Promise((r) => setTimeout(r, jitteredBackoffMs(attempt)));
        }
      }
    };

    const chunks: string[][] = [];
    for (let i = 0; i < filePaths.length; i += PATH_CHUNK) {
      chunks.push(filePaths.slice(i, i + PATH_CHUNK));
    }

    const deleteChunk = async (paths: string[]): Promise<void> => {
      const nodeRows = await indexRows<{ id: string }>(
        'nodes', 'idx_nodes_file_line', 'id', 'file_path', paths
      );
      const nodeIds = nodeRows.map((r) => r.id);
      const deleted = new Set(nodeIds);

      if (nodeIds.length > 0) {
        // Incoming edges into the doomed nodes from SURVIVING sources — the
        // cascade only covers edges whose SOURCE dies. Under concurrent
        // chunks the source may die in a PARALLEL chunk between our read and
        // this delete; deleting an already-cascaded edge row is a legal
        // no-op in Spanner, so either interleaving converges.
        for (let j = 0; j < nodeIds.length; j += ID_CHUNK) {
          const ids = nodeIds.slice(j, j + ID_CHUNK);
          const incoming = await indexRows<{
            id: string;
            target: string;
            kind: string;
            line_key: number;
            col_key: number;
          }>(
            'edges', 'idx_edges_target_kind', 'id, target, kind, line_key, col_key', 'target', ids
          );
          const crossFile = incoming.filter((e) => !deleted.has(e.id));
          if (crossFile.length > 0) {
            await this.batchWrite(this.deleteGroups('edges',
              crossFile.map(e => [e.id, e.target, e.kind, e.line_key, e.col_key])));
          }
        }
      }

      // Served directly by `idx_unresolved_file_path` in schema.spanner.sql
      // without scanning all `unresolved_refs` rows or filtering client-side.
      const refIds = (
        await indexRows<{ ref_id: string }>(
          'unresolved_refs', 'idx_unresolved_file_path', 'ref_id', 'file_path', paths
        )
      ).map((r) => r.ref_id);

      // Data rows first, files marker rows in a SEPARATE request afterwards
      // (marker-last). BatchWrite groups commit independently and unordered,
      // so a single request could land a file's marker delete before its
      // node deletes; a kill in that window would leave stale nodes with no
      // files row — the re-diff would then classify the file as fresh
      // (nothing to delete) and the stale nodes would linger forever.
      // Marker-last means a kill always leaves the marker behind, the
      // fingerprint mismatch re-enters the file into toDelete, and this
      // chunk re-runs to convergence. (The historical caveat here — files
      // selected by --force-full carrying marker fingerprints EQUAL to local,
      // unreachable by a plain-push retry — died with the flag: rebuilds are
      // now drop-repo + index, where every delete happens database-wide and
      // the re-index starts from an empty remote.)
      const dataStage: SpannerMutationGroup[] = [
        ...nodeIds.map((id) => this.group((g) => g.deleteRows('nodes', [id]))),
        ...this.deleteGroups('unresolved_refs', refIds),
      ];
      if (dataStage.length > 0) await this.batchWrite(dataStage);
      await this.batchWrite(this.deleteGroups('files', paths));
    };
    // Chunks run CONCURRENTLY (bounded pool): they are independent by
    // construction — nodes/refs/files rows partition by file path, so the
    // only rows two chunks can both touch are cross-chunk edges, and those
    // deletes are idempotent (see above). Sequential dispatch made a
    // migration-scale delete (55K files on the 10-node validation run) a
    // chain of ~550 round trips: 9 minutes with the instance mostly idle.
    const CONCURRENCY = SpannerStore.envConcurrency('SPANNERCG_DELETE_CONCURRENCY', 6);
    // In-flight visibility for migration-scale deletes: persistent per-10%
    // lines as chunks COMPLETE, quiet for ordinary incremental tiers.
    const progressStep = filePaths.length >= 5000 ? Math.max(1, Math.floor(filePaths.length / 10)) : 0;
    let filesDone = 0;
    let nextProgress = progressStep;
    let next = 0;
    let firstError: unknown = null;
    const worker = async (): Promise<void> => {
      while (firstError === null) {
        const mine = next++;
        if (mine >= chunks.length) return;
        try {
          await deleteChunk(chunks[mine]!);
        } catch (e) {
          if (firstError === null) firstError = e;
          return;
        }
        filesDone += chunks[mine]!.length;
        if (progressStep && filesDone >= nextProgress && filesDone < filePaths.length) {
          console.log(`Spanner push: ${filesDone}/${filePaths.length} stale files deleted`);
          while (nextProgress <= filesDone) nextProgress += progressStep;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length || 1) }, () => worker()));
    if (firstError !== null) throw firstError;
  }

  /**
   * Persist resolved edges (the resolution pass's output). InsertOrUpdate on
   * the identity PK = SQLite's `INSERT OR IGNORE` against
   * idx_edges_identity. Returns how many DISTINCT edges were written.
   */
  async insertEdges(edges: Edge[], options?: { completeGroups: true }): Promise<number> {
    if (!edges.length) return 0;
    this.covered.clear();
    // A standalone append can insert a site before slot zero. Merge with
    // existing siblings and renumber atomically so retries cannot lose one.
    // Complete fan-in restores need only the source files’ maps.
    if (symbolIdentity() && !options?.completeGroups) {
      await this.ensureReady();
      const groups = new Map<string, Edge[]>();
      for (const edge of edges) {
        const k = relationship(edge);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(edge);
      }
      let count = 0;
      for (const added of groups.values()) {
        const {source, target, kind} = added[0]!;
        const query = this.statement(`SELECT ${EDGE_COLS}, col_key FROM edges
          WHERE id=@src AND target=@tgt AND kind=@kind`, { src: source, tgt: target, kind });
        await this.db.runTransactionAsync(async txn => {
          const [prior] = await txn.run({ ...query, json: true });
          let runs: Runs | undefined;
          if (positionMaps() || prior.some(r => anchored(r.line))) {
            const path = added[0]!.sourceFilePath;
            if (!path || prior.some(r => r.source_file_path !== path) || added.some(e => e.sourceFilePath !== path))
              throw Error('Inconsistent edge owner');
            const [files] = await txn.run({...this.statement('SELECT position_map FROM files WHERE path=@path', {path}), json:true});
            runs = parseRuns(files[0]?.position_map);
            for (const row of prior) decode(row, runs, 'line', 'col');
          }
          const old = prior.map(r => {
            if (r.col_key !== OCCURRENCE_TAG) throw Error('Reconcile legacy edge keys before appending');
            return {...rowToEdge(r as unknown as SpannerEdgeRow), sourceFilePath: r.source_file_path as string};
          });
          const rows = SpannerStore.edgeRows([...added, ...old]);
          if (runs) for (const row of rows) encode(row, runs);
          if (this.repoId) txn.upsert('pool_edges', rows.map(r => ({...r, repo_id: this.repoId})));
          else txn.upsert('edges', rows);
          await txn.commit();
        });
        count += SpannerStore.edgeRows(added).length;
      }
      return count;
    }
    const rows = SpannerStore.edgeRows(edges);
    if (positionMaps()) {
      const maps = await this.positionRuns(new Set(rows.map(r => r.source_file_path as string)));
      for (const row of rows) encode(row, maps.get(row.source_file_path as string)!);
    }
    await this.upsertStage({ edges: rows });
    return rows.length;
  }

  /** Read unresolved refs in `(seq, ref_id)` order. Pass `afterRefId` alongside
   *  `afterSeq` for exact composite keyset pagination when `seq` ties exist
   *  across multiple writer processes (`refSeq` restarts at 0 per process). */
  async getUnresolvedRefs(
    afterSeq = -1,
    limit = 1000,
    afterRefId?: string
  ): Promise<Array<UnresolvedReference & { refId: string; seq: number }>> {
    const cursorPred =
      afterRefId !== undefined
        ? `(seq > ${intLit(afterSeq)} OR (seq = ${intLit(afterSeq)} AND ref_id > @afterRefId))`
        : `seq > ${intLit(afterSeq)}`;
    const rows = await this.located<{
      ref_id: string;
      seq: number;
      from_node_id: string;
      reference_name: string;
      reference_kind: string;
      line: number;
      col: number;
      candidates: string | null;
      file_path: string;
      language: string;
    }>(
      `ref_id, seq, from_node_id, reference_name, reference_kind, line, col,
              candidates, file_path, language`, 'unresolved_refs',
      `WHERE status = 'pending' AND ${cursorPred}
       ORDER BY seq, ref_id LIMIT ${intLit(limit)}`,
      afterRefId !== undefined ? { afterRefId } : undefined, 'file_path',
      afterRefId === undefined ? `refs:${afterSeq}:${limit}` : undefined
    );
    return rows.map((r) => ({
      refId: r.ref_id,
      seq: r.seq,
      fromNodeId: r.from_node_id,
      referenceName: r.reference_name,
      referenceKind: r.reference_kind as UnresolvedReference['referenceKind'],
      line: r.line,
      column: r.col,
      candidates: r.candidates ? (JSON.parse(r.candidates) as string[]) : undefined,
      filePath: r.file_path,
      language: r.language as Language,
    }));
  }

  // ===========================================================================
  // Server-side graph traversal (GQL over the cg_graph property graph) —
  // spanner-backend.md §10.1. Used by the remote-attach serving path; every
  // query is anchored on the low-cardinality side (the maintainer's tuning
  // rule: 6.9s -> 62ms on a dense hub) and parameterized for plan caching.
  // ===========================================================================

  /**
   * One shortest-path WITNESS per reachable named sink from a seed, deepest
   * first — the server-side replacement for explore's per-node flow BFS. The
   * ≤1-unnamed-bridge rule is validated by the CALLER on the returned path
   * ids (GQL cannot express adjacent-pair constraints in a quantified path).
   */
  async gqlFlowWitnesses(
    seedId: string,
    sinkIds: string[]
  ): Promise<Array<{ sink: string; hops: number; pathIds: string[] }>> {
    if (sinkIds.length === 0) return [];
    const rows = await this.q<{ sink: string; hops: number; pj: unknown }>(
      `GRAPH cg_graph
       MATCH p = ANY SHORTEST (a:Symbol WHERE a.id = @a)-[e:Ref WHERE e.kind = 'calls']->{1,7}(b:Symbol WHERE b.id IN UNNEST(@sinks) AND b.id <> @a)
       RETURN b.id AS sink, ARRAY_LENGTH(EDGES(p)) AS hops, SAFE_TO_JSON(p) AS pj
       ORDER BY hops DESC`,
      { a: seedId, sinks: sinkIds }
    );
    return rows.map((r) => {
      const pathIds: string[] = [];
      try {
        for (const el of r.pj as Array<{ kind?: string; properties?: { id?: string } }>) {
          if (el.kind === 'node' && el.properties?.id) pathIds.push(el.properties.id);
        }
      } catch {
        /* path JSON shape drift — caller treats empty as unverifiable */
      }
      return { sink: r.sink, hops: r.hops, pathIds };
    });
  }

  /**
   * MULTI-SEED flow witnesses: one query for every (seed, sink) pair instead
   * of one query per seed. Same `ANY SHORTEST` semantics; the caller groups
   * by seed and keeps the deepest VALID witness per seed exactly as before.
   * Measured: 8 per-seed queries cost ~8x a single query's CPU on a small
   * instance — merging removes that multiplier.
   */
  async gqlFlowWitnessesMulti(
    seedIds: string[],
    sinkIds: string[]
  ): Promise<Map<string, Array<{ sink: string; hops: number; pathIds: string[] }>>> {
    const out = new Map<string, Array<{ sink: string; hops: number; pathIds: string[] }>>();
    for (const id of seedIds) out.set(id, []);
    if (seedIds.length === 0 || sinkIds.length === 0) return out;
    const rows = await this.q<{ seed: string; sink: string; hops: number; pj: unknown }>(
      `GRAPH cg_graph
       MATCH p = ANY SHORTEST (a:Symbol WHERE a.id IN UNNEST(@seeds))-[e:Ref WHERE e.kind = 'calls']->{1,7}(b:Symbol WHERE b.id IN UNNEST(@sinks))
       WHERE a.id <> b.id
       RETURN a.id AS seed, b.id AS sink, ARRAY_LENGTH(EDGES(p)) AS hops, SAFE_TO_JSON(p) AS pj
       ORDER BY hops DESC`,
      { seeds: seedIds, sinks: sinkIds }
    );
    for (const r of rows) {
      const pathIds: string[] = [];
      try {
        for (const el of r.pj as Array<{ kind?: string; properties?: { id?: string } }>) {
          if (el.kind === 'node' && el.properties?.id) pathIds.push(el.properties.id);
        }
      } catch {
        /* path JSON shape drift */
      }
      out.get(r.seed)?.push({ sink: r.sink, hops: r.hops, pathIds });
    }
    return out;
  }

  /**
   * The ≤2-hop mixed-direction neighborhood of MANY anchors in one wave —
   * six direction-sequence legs, each covering every anchor via UNNEST, so
   * the whole prefetch is 6 queries regardless of anchor count.
   */
  async gqlNeighborhoodIdsMulti(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const H = '@{FORCE_INDEX=_BASE_TABLE}';
    const legs = [
      `MATCH TRAIL (a:Symbol WHERE a.id IN UNNEST(@ids))-[${H}e:Ref]->(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id IN UNNEST(@ids))<-[${H}e:Ref]-(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id IN UNNEST(@ids))-[${H}e1:Ref]->(m:Symbol)-[${H}e2:Ref]->(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id IN UNNEST(@ids))<-[${H}e1:Ref]-(m:Symbol)<-[${H}e2:Ref]-(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id IN UNNEST(@ids))-[${H}e1:Ref]->(m:Symbol)<-[${H}e2:Ref]-(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id IN UNNEST(@ids))<-[${H}e1:Ref]-(m:Symbol)-[${H}e2:Ref]->(n:Symbol) RETURN DISTINCT n.id`,
    ];
    const results = await Promise.all(
      legs.map((leg) => this.q<{ id: string }>(`GRAPH cg_graph\n${leg}`, { ids }).catch(() => []))
    );
    const out = new Set<string>(ids);
    for (const rows of results) for (const r of rows) out.add(r.id);
    return [...out];
  }

  /**
   * The ≤2-hop mixed-direction neighborhood of a node — six direction-
   * sequence legs (out, in, out-out, in-in, out-in, in-out) fired in
   * PARALLEL; their union equals the client's `both`-direction BFS
   * reachability exactly (parity-verified; the naive undirected quantifier
   * measured 10-15s on hub anchors, this form 165-900ms).
   */
  async gqlNeighborhoodIds(id: string): Promise<string[]> {
    const H = '@{FORCE_INDEX=_BASE_TABLE}';
    const legs = [
      `MATCH TRAIL (a:Symbol WHERE a.id = @id)-[${H}e:Ref]->(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id = @id)<-[${H}e:Ref]-(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id = @id)-[${H}e1:Ref]->(m:Symbol)-[${H}e2:Ref]->(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id = @id)<-[${H}e1:Ref]-(m:Symbol)<-[${H}e2:Ref]-(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id = @id)-[${H}e1:Ref]->(m:Symbol)<-[${H}e2:Ref]-(n:Symbol) RETURN DISTINCT n.id`,
      `MATCH TRAIL (a:Symbol WHERE a.id = @id)<-[${H}e1:Ref]-(m:Symbol)-[${H}e2:Ref]->(n:Symbol) RETURN DISTINCT n.id`,
    ];
    const results = await Promise.all(
      legs.map((leg) => this.q<{ id: string }>(`GRAPH cg_graph
${leg}`, { id }).catch(() => []))
    );
    const out = new Set<string>();
    for (const rows of results) for (const r of rows) out.add(r.id);
    out.delete(id);
    return [...out];
  }

  /**
   * Directed reachability closure (node ids) from an anchor over the given
   * edge kinds — hierarchy walks (extends/implements up or down) and the
   * caller-side test-coverage closure. Anchored-first, single query.
   */
  async gqlDirectedClosureIds(
    id: string,
    direction: 'outgoing' | 'incoming',
    kinds: EdgeKind[],
    maxDepth: number
  ): Promise<string[]> {
    const pat =
      direction === 'outgoing'
        ? `(a:Symbol WHERE a.id = @id)-[e:Ref WHERE e.kind IN UNNEST(@kinds)]->{1,${intLit(maxDepth)}}(n:Symbol)`
        : `(a:Symbol WHERE a.id = @id)<-[e:Ref WHERE e.kind IN UNNEST(@kinds)]-{1,${intLit(maxDepth)}}(n:Symbol)`;
    const rows = await this.q<{ id: string }>(
      `GRAPH cg_graph MATCH ANY ${pat} RETURN DISTINCT n.id`,
      { id, kinds }
    );
    return rows.map((r) => r.id);
  }

  /**
   * For each given node: its extends/implements supertargets, and for each
   * such supertype how many implementers it has graph-wide — one relational
   * join replacing the render stage's per-node polymorphism probes.
   */
  async gqlSupertypeImplCounts(
    ids: string[]
  ): Promise<Array<{ node: string; supertype: string; implementers: number }>> {
    if (ids.length === 0) return [];
    return this.q<{ node: string; supertype: string; implementers: number }>(
      `SELECT e.id AS node, e.target AS supertype,
              (SELECT COUNT(*) FROM edges i
                WHERE i.target = e.target AND i.kind IN ('implements','extends')) AS implementers
       FROM edges e
       WHERE e.id IN UNNEST(@ids) AND e.kind IN ('implements','extends')`,
      { ids }
    );
  }

  /** Graph-wide implementer/extender counts OF the given nodes (as
   *  supertypes) — the definesPolymorphicSupertype probe, batched. */
  async gqlImplementerCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.q<{ node: string; c: number }>(
      `SELECT target AS node, COUNT(*) AS c FROM edges
       WHERE target IN UNNEST(@ids) AND kind IN ('implements','extends')
       GROUP BY target`,
      { ids }
    );
    return new Map(rows.map((r) => [r.node, r.c]));
  }

  /** Synthesized edges incident to the given node set, with endpoint names —
   *  one scan replacing per-node caller/callee probes in the synth-links
   *  section. */
  async gqlSynthEdges(
    ids: string[],
    limit = 64
  ): Promise<Array<Edge & { sourceName: string; targetName: string }>> {
    if (ids.length === 0) return [];
    const rows = await this.q<SpannerEdgeRow & { source_name: string; target_name: string }>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata, e.source_file_path,
              src.name AS source_name, tgt.name AS target_name
       FROM edges e
       JOIN nodes src ON src.id = e.id
       JOIN nodes tgt ON tgt.id = e.target
       WHERE e.provenance = 'heuristic'
         AND (e.id IN UNNEST(@ids) OR e.target IN UNNEST(@ids))
         -- Same edge kinds getCallers/getCallees expose: the client-side
         -- scan this replaces only ever saw caller/callee edges, so widening
         -- here would surface links the original never reported.
         AND e.kind IN ('calls', 'references', 'imports', 'instantiates')
       ORDER BY e.id, e.kind, e.target LIMIT ${intLit(limit)}`,
      { ids }
    );
    return rows.map((r) => ({
      ...rowToEdge(r),
      sourceName: r.source_name,
      targetName: r.target_name,
    }));
  }

  /** Which of the given nodes touch at least one synthesized edge — one
   *  relational scan replacing per-node caller/callee probes. */
  async gqlHeuristicTouchIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.q<{ nid: string }>(
      `SELECT DISTINCT CASE WHEN e.id IN UNNEST(@ids) THEN e.id ELSE e.target END AS nid
       FROM edges e
       WHERE (e.id IN UNNEST(@ids) OR e.target IN UNNEST(@ids))
         AND e.provenance = 'heuristic'
         AND e.kind IN ('calls', 'references', 'imports', 'instantiates')`,
      { ids }
    );
    return new Set(rows.map((r) => r.nid));
  }

  /** Delete refs a resolution pass consumed (they resolved into edges). */
  async deleteRefsByIds(refIds: string[]): Promise<void> {
    if (refIds.length === 0) return;
    await this.batchWrite(this.deleteGroups('unresolved_refs', refIds));
  }

  /**
   * Park refs a pass attempted but couldn't match, so a later sync can retry
   * them when new symbols appear (#1240). `name_tail` mirrors SQLite: the
   * last segment of the dotted reference name, set at park time.
   */
  async markRefsFailedByIds(refs: Array<{ refId: string; referenceName: string }>): Promise<void> {
    if (refs.length === 0) return;
    await this.batchWrite(
      refs.map(({ refId, referenceName }) =>
        this.group((g) =>
          g.update('unresolved_refs', {
            ref_id: refId,
            status: 'failed',
            name_tail: clampIndexedString(referenceName.split('.').pop() ?? referenceName),
          })
        )
      )
    );
  }
}
