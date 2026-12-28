/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * PostgreSQL implementation of the remote graph store (`RemoteGraphStore`) —
 * the counterpart of SpannerStore, with the same contracts:
 *  - edge reads keep the kind-first ordering the traverser depends on,
 *  - writes are idempotent upserts (a re-push converges),
 *  - the exact-parity SearchShim is built from the nodes table at every size.
 *
 * PgBouncer transaction-pooling rules apply (see postgres-client.ts): every
 * identifier is schema-qualified, timeouts are `SET LOCAL`, and there is no
 * session state. SQL is hand-written PostgreSQL; there is no translator.
 */

import {
  Node, Edge, NodeKind, EdgeKind, Language, FileRecord, SearchOptions, SearchResult, GraphStats,
  UnresolvedReference,
} from '../types';
import type { GraphStore } from './driver';
import { isLowValueFile } from './queries';
import { SearchShim, type ShimNodeRow } from './search-shim';
import { kindBonus, nameMatchBonus, scorePathRelevance } from '../search/query-utils';
import { parseQuery, boundedEditDistance } from '../search/query-parser';
import {
  clampIndexedString, deterministicRefId, edgeIdentity, NODE_COLS, rowToEdge, rowToFileRecord, rowToNode,
  vocabRowsForNode, type RemoteEdgeRow, type RemoteFileRow, type RemoteNodeRow,
} from './remote-rows';
import {
  assertPgIdentifier, pgPasswordFromEnv, quotePgIdent, type PostgresBackendConfig,
} from './pg-config';
import { grantPgSchemaToRoles } from './pg-roles';
import {
  bootstrapPgSchema, ensurePgSearchIndexes, getGraphPgDDL, GRAPH_SCHEMA_VERSION, PG_FTS_RANK_WEIGHTS, PG_FTS_SCORE_SCALE, PG_FTS_VECTOR_SQL,
} from './pg-schema';
import { PgPool, PgTxnAbort, withPgRetry, type PgPoolOptions, type PgTxnClient } from './postgres-client';

const COMPONENT = 'graph';

/** Postgres `text` cannot hold U+0000 (Spanner and SQLite can). */
const NUL = /\u0000/g;
const noNul = (s: string): string => (s.includes('\u0000') ? s.replace(NUL, '') : s);
const noNulOrNull = (s: string | null | undefined): string | null => (s == null ? null : noNul(s));

/** Postgres clamp for indexed text: the btree row limit is 2704 bytes, so
 *  qualified_name is clamped at 2000 (Spanner uses 4000 there). */
const CLAMP = 2000;

/** Rows per multi-row statement (each unnest argument is one array parameter). */
const WRITE_CHUNK = 2000;

/** Bundles (files) per write transaction. */
const BUNDLES_PER_TXN = 200;

/** Parameter collector: `p.add(v)` returns the next `$n` placeholder. */
class Params {
  readonly values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

const NODE_COL_LIST = NODE_COLS.split(',').map((c) => c.trim());
const nodeColsAs = (alias: string): string => NODE_COL_LIST.map((c) => `${alias}.${c}`).join(', ');
const EDGE_COLS = 'source, target, kind, line, col, provenance, metadata';

function dedupeLast<T>(rows: T[], keyOf: (r: T) => string): T[] {
  const m = new Map<string, T>();
  for (const r of rows) m.set(keyOf(r), r);
  return [...m.values()];
}

function envInt(name: string, def: number, max = 64): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1 ? Math.min(max, Math.trunc(n)) : def;
}

export interface PostgresStoreOptions extends PgPoolOptions {
  /** Defaults to SPANNERCG_PG_PASSWORD / PGPASSWORD. */
  password?: string;
}

export class PostgresStore implements GraphStore {
  closurePrefetchUnprofitable = false;

  private refSeq = 0;
  private projectNameTokens: Set<string> = new Set();
  private statsCache: Promise<GraphStats> | null = null;
  private dominantCache: Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> | null = null;
  private namesCache: string[] | null = null;
  private namesCacheInFlight: Promise<string[]> | null = null;
  private searchShimPromise: Promise<SearchShim | null> | null = null;

  private readonly T: Record<'files' | 'file_contents' | 'nodes' | 'edges' | 'unresolved_refs' | 'name_segment_vocab' | 'project_metadata', string>;

  constructor(readonly pool: PgPool, readonly schema: string) {
    assertPgIdentifier(schema, 'graph schema');
    const q = quotePgIdent(schema);
    const t = (n: string): string => `${q}.${quotePgIdent(n)}`;
    this.T = {
      files: t('files'), file_contents: t('file_contents'), nodes: t('nodes'), edges: t('edges'),
      unresolved_refs: t('unresolved_refs'), name_segment_vocab: t('name_segment_vocab'),
      project_metadata: t('project_metadata'),
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /** Open a store on an EXISTING graph schema (creates nothing). */
  static open(cfg: PostgresBackendConfig, opts: PostgresStoreOptions = {}): PostgresStore {
    return new PostgresStore(
      new PgPool(cfg.conn, { password: opts.password ?? pgPasswordFromEnv(), max: opts.max, queryTimeoutMs: opts.queryTimeoutMs }),
      cfg.schema
    );
  }

  /** Create the schema and tables (idempotent) and open a store on it. */
  static async create(cfg: PostgresBackendConfig, opts: PostgresStoreOptions = {}): Promise<PostgresStore> {
    const store = PostgresStore.open(cfg, opts);
    try {
      const created = await withPgRetry(() => bootstrapPgSchema(store.pool, store.schema, COMPONENT, GRAPH_SCHEMA_VERSION, getGraphPgDDL()));
      // A brand-new graph is visible to readers (and owned by the writer group) without a DBA, when the roles exist.
      if (created) await grantPgSchemaToRoles(store.pool, store.schema, 'graph');
      await ensurePgSearchIndexes(store.pool, store.schema);
    } catch (err) {
      await store.close().catch(() => undefined);
      throw err;
    }
    return store;
  }

  static async openOrCreate(cfg: PostgresBackendConfig, opts: PostgresStoreOptions = {}): Promise<PostgresStore> {
    return PostgresStore.create(cfg, opts); // bootstrap is itself idempotent and race-safe
  }

  /** Drop the repo's whole graph schema (DROP needs ACCESS EXCLUSIVE: retry behind readers). */
  async dropGraph(): Promise<void> {
    const q = quotePgIdent(this.schema);
    for (let attempt = 1; ; attempt++) {
      try {
        await this.pool.withTxn(async (c) => {
          await c.query(`SET LOCAL lock_timeout = '5s'`);
          await c.query(`DROP SCHEMA IF EXISTS ${q} CASCADE`);
        });
        break;
      } catch (err) {
        if (attempt >= 6 || (err as { sqlstate?: string }).sqlstate !== '55P03') throw err;
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
    this.invalidate();
  }

  async close(): Promise<void> {
    this.dropSearchShim();
    await this.pool.end();
  }

  // ---------------------------------------------------------------------------
  // Query plumbing
  // ---------------------------------------------------------------------------

  private async q<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> {
    const res = await withPgRetry(() => this.pool.query<R>(sql, params));
    return res.rows;
  }

  /** Write transaction, retried as a whole on transient errors (statements are idempotent). */
  private tx<T>(fn: (c: PgTxnClient) => Promise<T>): Promise<T> {
    return withPgRetry(() => this.pool.withTxn(fn));
  }

  private invalidate(): void {
    this.namesCache = null;
    this.statsCache = null;
    this.dominantCache = null;
    this.dropSearchShim();
  }

  // ---------------------------------------------------------------------------
  // Search shim (exact SQLite search parity, built from the nodes table)
  // ---------------------------------------------------------------------------

  startSearchShim(): void {
    if (this.searchShimPromise) return;
    if (process.env.SPANNERCG_NO_SEARCH_SHIM === '1') {
      this.searchShimPromise = Promise.resolve(null);
      return;
    }
    this.searchShimPromise = (async (): Promise<SearchShim | null> => {
      try {
        const rows = await this.fetchAllNodeRows();
        const orderRaw = await this.getMetadata('agg_file_order').catch(() => null);
        let fileOrder: string[] | null = null;
        if (orderRaw) {
          try { fileOrder = JSON.parse(orderRaw) as string[]; } catch { fileOrder = null; }
        }
        const maxNodes = Number(process.env.SPANNERCG_SHIM_MAX_NODES ?? 500_000);
        if (Number.isFinite(maxNodes) && rows.length > maxNodes) {
          console.error(
            `[SpannerCG] Search index over ${rows.length} nodes (above SPANNERCG_SHIM_MAX_NODES=${maxNodes}): ` +
            'startup is slow and memory-heavy but stays on for exact search parity.'
          );
        }
        const shim = SearchShim.build(rows as unknown as ShimNodeRow[], fileOrder);
        shim.setProjectNameTokens(this.projectNameTokens);
        return shim;
      } catch (e) {
        console.error(
          '[SpannerCG] Search-index build FAILED — falling back to approximate server-side search ' +
          '(ranking may differ from local indexes). Reason: ' + (e instanceof Error ? e.message : String(e))
        );
        return null;
      }
    })();
  }

  /** Keyset-paginated full read of the nodes table (no cursor, no long transaction). */
  private async fetchAllNodeRows(pageSize = 5000): Promise<RemoteNodeRow[]> {
    const out: RemoteNodeRow[] = [];
    let last: string | null = null;
    for (;;) {
      const rows: RemoteNodeRow[] = await this.q<RemoteNodeRow>(
        `SELECT ${NODE_COLS} FROM ${this.T.nodes} ${last === null ? '' : 'WHERE id > $2'} ORDER BY id LIMIT $1`,
        last === null ? [pageSize] : [pageSize, last]
      );
      for (const r of rows) out.push(r);
      if (rows.length < pageSize) return out;
      last = rows[rows.length - 1]!.id;
    }
  }

  private shimQB(): Promise<SearchShim | null> {
    this.startSearchShim();
    return this.searchShimPromise!;
  }

  async hasSearchShim(): Promise<boolean> {
    return (await this.shimQB()) !== null;
  }

  private dropSearchShim(): void {
    const p = this.searchShimPromise;
    this.searchShimPromise = null;
    p?.then((s) => s?.close()).catch(() => undefined);
  }

  setProjectNameTokens(tokens: Set<string>): void {
    this.projectNameTokens = tokens;
    this.searchShimPromise?.then((s) => s?.setProjectNameTokens(tokens)).catch(() => undefined);
  }

  getProjectNameTokens(): Set<string> {
    return this.projectNameTokens;
  }

  // ---------------------------------------------------------------------------
  // Streaming (keyset pages; the graph is immutable between pushes)
  // ---------------------------------------------------------------------------

  private async streamNodes(
    where: string, arg: unknown, onBatch: (nodes: Node[]) => void, batch = 2000
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    const t0 = Date.now();
    let first = -1; let proc = 0; let count = 0; let last: string | null = null;
    for (;;) {
      const rows: RemoteNodeRow[] = await this.q<RemoteNodeRow>(
        `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE ${where}${last === null ? '' : ' AND id > $3'} ORDER BY id LIMIT $2`,
        last === null ? [arg, batch] : [arg, batch, last]
      );
      if (first < 0) first = Date.now() - t0;
      if (rows.length > 0) {
        const p0 = Date.now();
        onBatch(rows.map(rowToNode));
        proc += Date.now() - p0;
        count += rows.length;
      }
      if (rows.length < batch) return { rows: count, firstRowMs: first < 0 ? 0 : first, procMs: proc };
      last = rows[rows.length - 1]!.id;
    }
  }

  streamNodesByNames(names: string[], onBatch: (nodes: Node[]) => void) {
    if (names.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamNodes('name = ANY($1::text[])', [...new Set(names)], onBatch);
  }

  streamNodesByFilePaths(paths: string[], onBatch: (nodes: Node[]) => void) {
    if (paths.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamNodes('file_path = ANY($1::text[])', paths, onBatch);
  }

  streamNodesByIds(ids: string[], onBatch: (nodes: Node[]) => void) {
    if (ids.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamNodes('id = ANY($1::text[])', [...new Set(ids)], onBatch);
  }

  async streamVerifiedOverridesBySourceIds(
    ids: string[], onBatch: (edges: Edge[]) => void
  ): Promise<{ rows: number; firstRowMs: number; procMs: number }> {
    if (ids.length === 0) return { rows: 0, firstRowMs: 0, procMs: 0 };
    const t0 = Date.now();
    const uniq = [...new Set(ids)];
    const batch = 2000;
    let first = -1; let proc = 0; let count = 0;
    let after: [string, string, number, number] | null = null; // (source, target, line_key, col_key); kind is fixed
    for (;;) {
      const rows: Array<RemoteEdgeRow & { line_key: number; col_key: number }> = await this.q(
        `SELECT ${EDGE_COLS}, line_key, col_key FROM ${this.T.edges}
         WHERE source = ANY($1::text[]) AND kind = 'overrides' AND provenance = 'scip'
         ${after ? 'AND (source, target, line_key, col_key) > ($3, $4, $5, $6)' : ''}
         ORDER BY source, target, line_key, col_key LIMIT $2`,
        after ? [uniq, batch, ...after] : [uniq, batch]
      );
      if (first < 0) first = Date.now() - t0;
      if (rows.length > 0) {
        const p0 = Date.now();
        onBatch(rows.map(rowToEdge));
        proc += Date.now() - p0;
        count += rows.length;
      }
      if (rows.length < batch) return { rows: count, firstRowMs: first < 0 ? 0 : first, procMs: proc };
      const l = rows[rows.length - 1]!;
      after = [l.source, l.target, Number(l.line_key), Number(l.col_key)];
    }
  }

  // ---------------------------------------------------------------------------
  // Node lookups
  // ---------------------------------------------------------------------------

  async getNodeById(id: string): Promise<Node | null> {
    const rows = await this.q<RemoteNodeRow>(`SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE id = $1`, [id]);
    return rows[0] ? rowToNode(rows[0]) : null;
  }

  async getNodesByIds(ids: readonly string[]): Promise<Map<string, Node>> {
    const out = new Map<string, Node>();
    if (ids.length === 0) return out;
    const rows = await this.q<RemoteNodeRow>(
      `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE id = ANY($1::text[])`, [[...new Set(ids)]]
    );
    const byId = new Map<string, Node>();
    for (const row of rows) byId.set(row.id, rowToNode(row));
    for (const id of ids) {
      if (out.has(id)) continue;
      const n = byId.get(id);
      if (n) out.set(id, n);
    }
    return out;
  }

  async getAllNodeIds(): Promise<string[]> {
    const ids: string[] = [];
    let last: string | null = null;
    for (;;) {
      const rows: Array<{ id: string }> = await this.q<{ id: string }>(
        `SELECT id FROM ${this.T.nodes} ${last === null ? '' : 'WHERE id > $2'} ORDER BY id LIMIT $1`,
        last === null ? [20000] : [20000, last]
      );
      for (const r of rows) ids.push(r.id);
      if (rows.length < 20000) return ids;
      last = rows[rows.length - 1]!.id;
    }
  }

  async getNodesByFile(filePath: string): Promise<Node[]> {
    const rows = await this.q<RemoteNodeRow>(
      `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE file_path = $1 ORDER BY start_line, file_seq, id`, [filePath]
    );
    return rows.map(rowToNode);
  }

  async getNodesByKind(kind: NodeKind): Promise<Node[]> {
    const rows = await this.q<RemoteNodeRow>(`SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE kind = $1 ORDER BY id`, [kind]);
    return rows.map(rowToNode);
  }

  async getNodesByName(name: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByName(name);
    const rows = await this.q<RemoteNodeRow>(`SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE name = $1 ORDER BY id`, [name]);
    return rows.map(rowToNode);
  }

  async getNodesByNames(names: string[]): Promise<Map<string, Node[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(names.map((n) => [n, shim.qb.getNodesByName(n)]));
    const out = new Map<string, Node[]>();
    for (const n of names) out.set(n, []);
    if (names.length === 0) return out;
    const rows = await this.q<RemoteNodeRow>(
      `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE name = ANY($1::text[]) ORDER BY id`, [[...new Set(names)]]
    );
    for (const row of rows) out.get(row.name)?.push(rowToNode(row));
    return out;
  }

  async getNodesByLowerNames(lowerNames: string[]): Promise<Map<string, Node[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(lowerNames.map((n) => [n, shim.qb.getNodesByLowerName(n)]));
    const out = new Map<string, Node[]>();
    for (const n of lowerNames) out.set(n, []);
    if (lowerNames.length === 0) return out;
    const rows = await this.q<RemoteNodeRow>(
      `SELECT ${NODE_COLS}, name_lower FROM ${this.T.nodes} WHERE name_lower = ANY($1::text[]) ORDER BY id`,
      [[...new Set(lowerNames)]]
    );
    for (const row of rows as Array<RemoteNodeRow & { name_lower: string }>) out.get(row.name_lower)?.push(rowToNode(row));
    return out;
  }

  async getNodesByNamePrefix(prefix: string, limit = 20): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByNamePrefix(prefix, limit);
    const rows = await this.q<RemoteNodeRow>(
      `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE starts_with(name, $1) ORDER BY name, id LIMIT $2`, [prefix, limit]
    );
    return rows.map(rowToNode);
  }

  async getNodesByLowerName(lowerName: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByLowerName(lowerName);
    const rows = await this.q<RemoteNodeRow>(
      `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE name_lower = $1 ORDER BY id`, [lowerName]
    );
    return rows.map(rowToNode);
  }

  async getNodesByQualifiedNameExact(qualifiedName: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByQualifiedNameExact(qualifiedName);
    const rows = await this.q<RemoteNodeRow>(
      `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE qualified_name = $1 ORDER BY id`, [clampIndexedString(qualifiedName, CLAMP)]
    );
    return rows.map(rowToNode);
  }

  // ---------------------------------------------------------------------------
  // Edge lookups — every query orders kind-first (the traverser's contract)
  // ---------------------------------------------------------------------------

  async getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string): Promise<Edge[]> {
    const p = new Params();
    let sql = `SELECT ${EDGE_COLS} FROM ${this.T.edges} WHERE source = ${p.add(sourceId)}`;
    if (kinds && kinds.length > 0) sql += ` AND kind = ANY(${p.add(kinds)}::text[])`;
    if (provenance) sql += ` AND provenance = ${p.add(provenance)}`;
    sql += ' ORDER BY kind, target, line_key, col_key';
    return (await this.q<RemoteEdgeRow>(sql, p.values)).map(rowToEdge);
  }

  async getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Promise<Edge[]> {
    const p = new Params();
    let sql = `SELECT ${EDGE_COLS} FROM ${this.T.edges} WHERE target = ${p.add(targetId)}`;
    if (kinds && kinds.length > 0) sql += ` AND kind = ANY(${p.add(kinds)}::text[])`;
    sql += ' ORDER BY kind, source, line_key, col_key';
    return (await this.q<RemoteEdgeRow>(sql, p.values)).map(rowToEdge);
  }

  async getEdgesForNodes(
    nodeIds: readonly string[], direction: 'outgoing' | 'incoming' | 'both', kinds?: EdgeKind[]
  ): Promise<Edge[]> {
    if (nodeIds.length === 0) return [];
    const ids = [...nodeIds];
    const kindFilter = kinds && kinds.length > 0 ? ' AND kind = ANY($2::text[])' : '';
    const params = kinds && kinds.length > 0 ? [ids, kinds] : [ids];
    const out: Edge[] = [];
    if (direction === 'outgoing' || direction === 'both') {
      const rows = await this.q<RemoteEdgeRow>(
        `SELECT ${EDGE_COLS} FROM ${this.T.edges} WHERE source = ANY($1::text[])${kindFilter} ` +
          'ORDER BY source, kind, target, line_key, col_key', params
      );
      for (const r of rows) out.push(rowToEdge(r));
    }
    if (direction === 'incoming' || direction === 'both') {
      const rows = await this.q<RemoteEdgeRow>(
        `SELECT ${EDGE_COLS} FROM ${this.T.edges} WHERE target = ANY($1::text[])${kindFilter} ` +
          'ORDER BY target, kind, source, line_key, col_key', params
      );
      for (const r of rows) out.push(rowToEdge(r));
    }
    return out;
  }

  async getEdgesAndNeighbors(
    nodeIds: readonly string[], direction: 'outgoing' | 'incoming' | 'both', kinds?: EdgeKind[]
  ): Promise<{ edges: Edge[]; nodes: Map<string, Node> }> {
    const edges: Edge[] = [];
    const nodes = new Map<string, Node>();
    if (nodeIds.length === 0) return { edges, nodes };
    const ids = [...nodeIds];
    const kindFilter = kinds && kinds.length > 0 ? ' AND e.kind = ANY($2::text[])' : '';
    const params = kinds && kinds.length > 0 ? [ids, kinds] : [ids];
    const edgeCols = EDGE_COLS.split(', ').map((c) => `e.${c}`).join(', ');
    const nodeCols = NODE_COL_LIST.map((c) => `n.${c} AS n_${c}`).join(', ');
    const strip = (row: Record<string, unknown>): RemoteNodeRow => {
      const o: Record<string, unknown> = {};
      for (const c of NODE_COL_LIST) o[c] = row[`n_${c}`];
      return o as unknown as RemoteNodeRow;
    };
    const leg = (dir: 'outgoing' | 'incoming') => {
      const [anchor, join, order] = dir === 'outgoing'
        ? ['e.source', 'e.target', 'e.source, e.kind, e.target, e.line_key, e.col_key']
        : ['e.target', 'e.source', 'e.target, e.kind, e.source, e.line_key, e.col_key'];
      // LEFT JOIN: a dangling endpoint must still return its edge (see SpannerStore).
      return this.q<Record<string, unknown>>(
        `SELECT ${edgeCols}, ${nodeCols} FROM ${this.T.edges} e LEFT JOIN ${this.T.nodes} n ON n.id = ${join} ` +
          `WHERE ${anchor} = ANY($1::text[])${kindFilter} ORDER BY ${order}`, params
      );
    };
    const legs = direction === 'both' ? await Promise.all([leg('outgoing'), leg('incoming')]) : [await leg(direction)];
    for (const rows of legs) {
      for (const row of rows) {
        edges.push(rowToEdge(row as unknown as RemoteEdgeRow));
        if (row.n_id == null) continue;
        const n = rowToNode(strip(row));
        if (!nodes.has(n.id)) nodes.set(n.id, n);
      }
    }
    return { edges, nodes };
  }

  async findEdgesBetweenNodes(nodeIds: string[], kinds?: EdgeKind[]): Promise<Edge[]> {
    if (nodeIds.length === 0) return [];
    const p = new Params();
    const ids = p.add(nodeIds);
    let sql = `SELECT ${EDGE_COLS} FROM ${this.T.edges} WHERE source = ANY(${ids}::text[]) AND target = ANY(${ids}::text[])`;
    if (kinds && kinds.length > 0) sql += ` AND kind = ANY(${p.add(kinds)}::text[])`;
    sql += ' ORDER BY source, kind, target, line_key, col_key';
    return (await this.q<RemoteEdgeRow>(sql, p.values)).map(rowToEdge);
  }

  // ---------------------------------------------------------------------------
  // Search. The exact-parity shim answers every query; the code below is the
  // fallback for SPANNERCG_NO_SEARCH_SHIM=1 or an FTS5-less runtime: native
  // tsvector full-text, then LIKE, then fuzzy, then the shared rescoring.
  // ---------------------------------------------------------------------------

  private filters(p: Params, kinds?: NodeKind[], languages?: Language[], alias = ''): string {
    const a = alias ? `${alias}.` : '';
    let f = '';
    if (kinds && kinds.length > 0) f += ` AND ${a}kind = ANY(${p.add(kinds)}::text[])`;
    if (languages && languages.length > 0) f += ` AND ${a}language = ANY(${p.add(languages)}::text[])`;
    return f;
  }

  async searchNodes(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.searchNodes(query, options);
    const { limit = 100, offset = 0 } = options;
    const parsed = parseQuery(query);
    const kinds = parsed.kinds.length > 0 ? Array.from(new Set([...(options.kinds ?? []), ...parsed.kinds])) : options.kinds;
    const languages = parsed.languages.length > 0
      ? Array.from(new Set([...(options.languages ?? []), ...parsed.languages])) : options.languages;
    const { pathFilters, nameFilters } = parsed;
    const text = parsed.text;

    let results: SearchResult[] = text
      ? await this.searchNodesFullText(text, { kinds, languages, limit, offset })
      : await this.searchAllByFilters({ kinds, languages, limit: limit * 5 });
    if (results.length === 0 && text.length >= 2) results = await this.searchNodesLike(text, { kinds, languages, limit, offset });
    if (results.length === 0 && text.length >= 3) results = await this.searchNodesFuzzy(text, { kinds, languages, limit });

    if (results.length > 0 && query) {
      const existing = new Set(results.map((r) => r.node.id));
      const maxScore = Math.max(...results.map((r) => r.score));
      const terms = query.split(/\s+/).filter((t) => t.length >= 2);
      if (terms.length > 0) {
        const p = new Params();
        const sql = `SELECT ${NODE_COLS}, name_lower FROM ${this.T.nodes} WHERE name_lower = ANY(${p.add(terms.map((t) => t.toLowerCase()))}::text[])` +
          this.filters(p, kinds, languages) + ' ORDER BY id';
        const rows = await this.q<RemoteNodeRow & { name_lower: string }>(sql, p.values);
        const perTerm = new Map<string, Array<RemoteNodeRow & { name_lower: string }>>();
        for (const t of terms) perTerm.set(t.toLowerCase(), []);
        for (const row of rows) perTerm.get(row.name_lower)?.push(row);
        for (const term of terms) {
          for (const row of (perTerm.get(term.toLowerCase()) ?? []).slice(0, 20)) {
            if (!existing.has(row.id)) {
              results.push({ node: rowToNode(row), score: maxScore });
              existing.add(row.id);
            }
          }
        }
      }
    }
    if (results.length > 0 && (text || query)) {
      const scoringQuery = text || query;
      results = results.map((r) => ({
        ...r,
        score: r.score + kindBonus(r.node.kind) + scorePathRelevance(r.node.filePath, scoringQuery, this.projectNameTokens) +
          nameMatchBonus(r.node.name, scoringQuery),
      }));
      results.sort((a, b) => b.score - a.score);
      if (results.length > limit) results = results.slice(0, limit);
    }
    if (pathFilters.length > 0) {
      const lowered = pathFilters.map((x) => x.toLowerCase());
      results = results.filter((r) => lowered.some((x) => r.node.filePath.toLowerCase().includes(x)));
    }
    if (nameFilters.length > 0) {
      const lowered = nameFilters.map((x) => x.toLowerCase());
      results = results.filter((r) => lowered.some((x) => r.node.name.toLowerCase().includes(x)));
    }
    return results;
  }

  async searchNodesMulti(queries: string[], options: SearchOptions = {}): Promise<Map<string, SearchResult[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(queries.map((qy) => [qy, shim.qb.searchNodes(qy, options)]));
    const out = new Map<string, SearchResult[]>();
    const lists = await Promise.all(queries.map((qy) => this.searchNodes(qy, options).catch(() => [] as SearchResult[])));
    queries.forEach((qy, i) => out.set(qy, lists[i]!));
    return out;
  }

  /**
   * Native full-text stage (fallback when the shim is off). Same shape as the Spanner stage:
   * terms are sanitised like the FTS5 path, matched as OR of prefix lexemes over the weighted
   * tsvector (name 20, qualified name 5, signature 2, docstring 1), plus a substring leg on the
   * lower-cased name. Substring-only hits rank 0 and are ordered after token hits; the shared
   * rescoring in `searchNodes` then differentiates them, as in the SQLite pipeline.
   */
  private async searchNodesFullText(query: string, o: SearchOptions): Promise<SearchResult[]> {
    const { kinds, languages, limit = 100, offset = 0 } = o;
    const terms = query
      .replace(/::/g, ' ')
      .replace(/['"*():^|&-]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .filter((t) => !/^(AND|OR|NOT|NEAR)$/i.test(t))
      .slice(0, 12);
    if (terms.length === 0) return [];
    const p = new Params();
    // A quoted lexeme with a prefix mark; only `'` and `\` are special inside the quotes.
    const tq = terms
      .map((t) => `to_tsquery('simple', ${p.add(`'${t.replace(/[\\']/g, (m) => m + m)}':*`)})`)
      .join(' || ');
    const sub = p.add(`%${query.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    const ftsLimit = Math.max(limit * 5, 100);
    const sql = `SELECT ${NODE_COLS},
        ts_rank('${PG_FTS_RANK_WEIGHTS}'::float4[], ${PG_FTS_VECTOR_SQL}, ${tq}) * ${PG_FTS_SCORE_SCALE} AS score
      FROM ${this.T.nodes}
      WHERE (${PG_FTS_VECTOR_SQL} @@ (${tq}) OR name_lower LIKE ${sub})${this.filters(p, kinds, languages)}
      ORDER BY score DESC, id ASC LIMIT ${p.add(ftsLimit)} OFFSET ${p.add(offset)}`;
    try {
      const rows = await this.q<RemoteNodeRow & { score: number | string }>(sql, p.values);
      return rows.map((row) => ({ node: rowToNode(row), score: Number(row.score) }));
    } catch {
      // Same contract as the FTS5 path: a query the tsquery parser rejects falls through to LIKE.
      return [];
    }
  }

  private async searchAllByFilters(o: { kinds?: NodeKind[]; languages?: Language[]; limit: number }): Promise<SearchResult[]> {
    const p = new Params();
    const sql = `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE true${this.filters(p, o.kinds, o.languages)} ORDER BY name, id LIMIT ${p.add(o.limit)}`;
    return (await this.q<RemoteNodeRow>(sql, p.values)).map((row) => ({ node: rowToNode(row), score: 1 }));
  }

  private async searchNodesLike(query: string, o: SearchOptions): Promise<SearchResult[]> {
    const { kinds, languages, limit = 100, offset = 0 } = o;
    const lowered = query.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`);
    const p = new Params();
    const exact = p.add(query.toLowerCase());
    const starts = p.add(`${lowered}%`);
    const contains = p.add(`%${lowered}%`);
    const sql = `SELECT ${NODE_COLS},
        CASE WHEN name_lower = ${exact} THEN 1.0
             WHEN name_lower LIKE ${starts} THEN 0.9
             WHEN name_lower LIKE ${contains} THEN 0.8
             WHEN lower(qualified_name) LIKE ${contains} THEN 0.7
             ELSE 0.5 END AS score
      FROM ${this.T.nodes}
      WHERE (name_lower LIKE ${contains} OR lower(qualified_name) LIKE ${contains})${this.filters(p, kinds, languages)}
      ORDER BY score DESC, length(name) ASC, id ASC LIMIT ${p.add(limit)} OFFSET ${p.add(offset)}`;
    const rows = await this.q<RemoteNodeRow & { score: number | string }>(sql, p.values);
    return rows.map((row) => ({ node: rowToNode(row), score: Number(row.score) }));
  }

  private async searchNodesFuzzy(
    text: string, o: { kinds?: NodeKind[]; languages?: Language[]; limit: number }
  ): Promise<SearchResult[]> {
    const lowered = text.toLowerCase();
    const maxDist = lowered.length <= 4 ? 1 : 2;
    if (this.namesCache === null) {
      if (!this.namesCacheInFlight) {
        this.namesCacheInFlight = this.q<{ name: string }>(`SELECT DISTINCT name FROM ${this.T.nodes}`).then((rows) => {
          const names = rows.map((r) => r.name);
          this.namesCache = names;
          this.namesCacheInFlight = null;
          return names;
        });
      }
      await this.namesCacheInFlight;
    }
    const candidates: Array<{ name: string; dist: number }> = [];
    for (const name of this.namesCache ?? []) {
      const dist = boundedEditDistance(name.toLowerCase(), lowered, maxDist);
      if (dist <= maxDist) candidates.push({ name, dist });
    }
    candidates.sort((a, b) => a.dist - b.dist);
    const capped = candidates.slice(0, Math.max(o.limit * 2, 50));
    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const c of capped) {
      if (results.length >= o.limit) break;
      const p = new Params();
      const sql = `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE name = ${p.add(c.name)}${this.filters(p, o.kinds, o.languages)} ORDER BY id LIMIT 5`;
      for (const row of await this.q<RemoteNodeRow>(sql, p.values)) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        results.push({ node: rowToNode(row), score: 1 / (1 + c.dist) });
        if (results.length >= o.limit) break;
      }
    }
    return results;
  }

  async findNodesByExactName(names: string[], options: SearchOptions = {}): Promise<SearchResult[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.findNodesByExactName(names, options);
    if (names.length === 0) return [];
    const { kinds, languages, limit = 50 } = options;
    const lowered = names.map((n) => n.toLowerCase());
    const uniq = [...new Set(lowered)];

    const p1 = new Params();
    const fileRows = await this.q<{ name_lower: string; file_path: string }>(
      `SELECT DISTINCT name_lower, file_path FROM ${this.T.nodes} WHERE name_lower = ANY(${p1.add(uniq)}::text[])${this.filters(p1, kinds, undefined)}`,
      p1.values
    );
    const nameToFiles = new Map<string, Set<string>>();
    for (const n of lowered) nameToFiles.set(n, new Set());
    for (const r of fileRows) nameToFiles.get(r.name_lower)?.add(r.file_path);
    const distinctive = new Set<string>();
    for (const [, files] of nameToFiles) if (files.size > 0 && files.size < 10) for (const f of files) distinctive.add(f);

    const p2 = new Params();
    const nodeRows = await this.q<RemoteNodeRow & { name_lower: string }>(
      `SELECT ${NODE_COLS}, name_lower FROM ${this.T.nodes} WHERE name_lower = ANY(${p2.add(uniq)}::text[])${this.filters(p2, kinds, languages)} ORDER BY id`,
      p2.values
    );
    const byName = new Map<string, Node[]>();
    for (const n of lowered) byName.set(n, []);
    for (const row of nodeRows) byName.get(row.name_lower)?.push(rowToNode(row));

    const perNameLimit = Math.max(8, Math.ceil(limit / names.length));
    const all: SearchResult[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      const nameResults: SearchResult[] = [];
      for (const node of (byName.get(name.toLowerCase()) ?? []).slice(0, Math.max(perNameLimit * 3, 50))) {
        if (seen.has(node.id)) continue;
        nameResults.push({ node, score: 1.0 + (distinctive.has(node.filePath) ? 20 : 0) });
      }
      nameResults.sort((a, b) => b.score - a.score);
      for (const r of nameResults.slice(0, perNameLimit)) {
        seen.add(r.node.id);
        all.push(r);
      }
    }
    all.sort((a, b) => b.score - a.score);
    return all.slice(0, limit);
  }

  async findNodesByNameSubstringMulti(
    substrings: string[], options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<Map<string, SearchResult[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(substrings.map((sub) => [sub, shim.qb.findNodesByNameSubstring(sub, options)]));
    const out = new Map<string, SearchResult[]>();
    const lists = await Promise.all(substrings.map((s) => this.findNodesByNameSubstring(s, options).catch(() => [] as SearchResult[])));
    substrings.forEach((s, i) => out.set(s, lists[i]!));
    return out;
  }

  async findNodesByNameSubstring(
    substring: string, options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<SearchResult[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.findNodesByNameSubstring(substring, options);
    const { kinds, languages, limit = 30, excludePrefix } = options;
    const sub = substring.toLowerCase().replace(/[%_]/g, '');
    const p = new Params();
    let sql = `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE name_lower LIKE ${p.add(`%${sub}%`)}`;
    if (excludePrefix) sql += ` AND NOT starts_with(name_lower, ${p.add(sub)})`;
    sql += this.filters(p, kinds, languages) + ` ORDER BY length(name) ASC, id ASC LIMIT ${p.add(limit)}`;
    return (await this.q<RemoteNodeRow>(sql, p.values)).map((row) => ({ node: rowToNode(row), score: 1.0 }));
  }

  // ---------------------------------------------------------------------------
  // Files
  // ---------------------------------------------------------------------------

  async getFileByPath(filePath: string): Promise<FileRecord | null> {
    const rows = await this.q<RemoteFileRow>(`SELECT * FROM ${this.T.files} WHERE path = $1`, [filePath]);
    return rows[0] ? rowToFileRecord(rows[0]) : null;
  }

  async getFilesByPaths(paths: readonly string[]): Promise<Map<string, FileRecord>> {
    const out = new Map<string, FileRecord>();
    if (paths.length === 0) return out;
    const rows = await this.q<RemoteFileRow>(`SELECT * FROM ${this.T.files} WHERE path = ANY($1::text[])`, [[...new Set(paths)]]);
    for (const r of rows) {
      const rec = rowToFileRecord(r);
      out.set(rec.path, rec);
    }
    return out;
  }

  async getFileContents(paths: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (paths.length === 0) return out;
    // A body whose hash no longer matches the files row is served as ABSENT.
    const rows = await this.q<{ path: string; content: string | null }>(
      `SELECT fc.path AS path, fc.content AS content
         FROM ${this.T.file_contents} fc JOIN ${this.T.files} f ON f.path = fc.path
        WHERE fc.path = ANY($1::text[]) AND fc.content_hash = f.content_hash`,
      [[...new Set(paths)]]
    );
    for (const r of rows) if (typeof r.content === 'string') out.set(r.path, r.content);
    return out;
  }

  /**
   * Store source bodies. A body containing U+0000 cannot be stored (Postgres
   * text): it is SKIPPED, never altered — so a stored body is exactly the
   * indexed source or absent, and the SourceProvider falls back to disk.
   */
  async putFileContents(entries: Array<{ path: string; content: string; contentHash: string }>): Promise<void> {
    const ok = dedupeLast(entries.filter((e) => !e.content.includes('\u0000')), (e) => e.path);
    for (let i = 0; i < ok.length; i += 200) {
      const chunk = ok.slice(i, i + 200);
      await this.tx((c) => c.query(
        `INSERT INTO ${this.T.file_contents} (path, content, content_hash)
         SELECT path, content, content_hash FROM unnest($1::text[], $2::text[], $3::text[]) AS t(path, content, content_hash) ORDER BY path
         ON CONFLICT (path) DO UPDATE SET content = EXCLUDED.content, content_hash = EXCLUDED.content_hash
         WHERE (${this.T.file_contents}.content, ${this.T.file_contents}.content_hash) IS DISTINCT FROM (EXCLUDED.content, EXCLUDED.content_hash)`,
        [chunk.map((e) => e.path), chunk.map((e) => e.content), chunk.map((e) => e.contentHash)]
      ));
    }
  }

  async scipCoverageExists(): Promise<boolean> {
    const rows = await this.q(`SELECT 1 AS one FROM ${this.T.files} WHERE scip_doc_hash IS NOT NULL AND scip_doc_hash <> '' LIMIT 1`);
    return rows.length > 0;
  }

  async hasAnyGraphRows(): Promise<boolean> {
    if ((await this.q(`SELECT 1 AS one FROM ${this.T.nodes} LIMIT 1`)).length > 0) return true;
    return (await this.q(`SELECT 1 AS one FROM ${this.T.unresolved_refs} LIMIT 1`)).length > 0;
  }

  async filterPathsWithRemoteNodes(filePaths: string[]): Promise<string[]> {
    const found: string[] = [];
    for (let i = 0; i < filePaths.length; i += 1000) {
      const rows = await this.q<{ file_path: string }>(
        `SELECT DISTINCT file_path FROM ${this.T.nodes} WHERE file_path = ANY($1::text[])`, [filePaths.slice(i, i + 1000)]
      );
      for (const r of rows) found.push(r.file_path);
    }
    return found;
  }

  async getAllFiles(): Promise<FileRecord[]> {
    return (await this.q<RemoteFileRow>(`SELECT * FROM ${this.T.files} ORDER BY path`)).map(rowToFileRecord);
  }

  // ---------------------------------------------------------------------------
  // Stateless-writer hydration reads
  // ---------------------------------------------------------------------------

  async getIncomingEdgesForFiles(paths: string[]): Promise<Array<Edge & { targetName: string; targetKind: string; sourceFilePath: string }>> {
    if (paths.length === 0) return [];
    const rows = await this.q<RemoteEdgeRow & { target_name: string; target_kind: string; source_file_path: string }>(
      `SELECT e.source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata,
              tgt.name AS target_name, tgt.kind AS target_kind, e.source_file_path
       FROM ${this.T.edges} e JOIN ${this.T.nodes} tgt ON tgt.id = e.target
       WHERE tgt.file_path = ANY($1::text[]) AND e.kind <> 'contains'
       ORDER BY e.source, e.target, e.kind, e.line_key, e.col_key`, [paths]
    );
    return rows.map((r) => ({ ...rowToEdge(r), targetName: r.target_name, targetKind: r.target_kind, sourceFilePath: r.source_file_path }));
  }

  async getNodesByFilePaths(paths: string[]): Promise<Node[]> {
    if (paths.length === 0) return [];
    return (await this.q<RemoteNodeRow>(
      `SELECT ${NODE_COLS} FROM ${this.T.nodes} WHERE file_path = ANY($1::text[]) ORDER BY id`, [paths]
    )).map(rowToNode);
  }

  async getEdgesBySourceFiles(paths: string[]): Promise<Edge[]> {
    if (paths.length === 0) return [];
    return (await this.q<RemoteEdgeRow>(
      `SELECT e.source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata
       FROM ${this.T.edges} e JOIN ${this.T.nodes} s ON s.id = e.source
       WHERE s.file_path = ANY($1::text[]) ORDER BY e.source, e.target, e.kind, e.line_key, e.col_key`, [paths]
    )).map(rowToEdge);
  }

  async getImplementsEdgesByTargetNames(baseNames: string[]): Promise<Edge[]> {
    if (baseNames.length === 0) return [];
    return (await this.q<RemoteEdgeRow>(
      `SELECT e.source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata
       FROM ${this.T.edges} e JOIN ${this.T.nodes} t ON t.id = e.target
       WHERE e.kind IN ('implements', 'extends') AND t.name = ANY($1::text[])
       ORDER BY e.source, e.target, e.kind, e.line_key, e.col_key`, [baseNames]
    )).map(rowToEdge);
  }

  async getMethodsOfClasses(classIds: string[]): Promise<{ edges: Edge[]; methods: Node[] }> {
    if (classIds.length === 0) return { edges: [], methods: [] };
    const rows = await this.q<RemoteNodeRow & { source: string; target: string }>(
      `SELECT e.source AS source, e.target AS target, ${nodeColsAs('n')}
       FROM ${this.T.edges} e JOIN ${this.T.nodes} n ON n.id = e.target
       WHERE e.kind = 'contains' AND e.source = ANY($1::text[]) AND n.kind = 'method'
       ORDER BY e.source, e.target`, [classIds]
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

  async getFailedRefsByTails(tails: string[]): Promise<Array<Record<string, unknown>>> {
    if (tails.length === 0) return [];
    return this.q(
      `SELECT seq, from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language, status, name_tail
       FROM ${this.T.unresolved_refs} WHERE status = 'failed' AND name_tail = ANY($1::text[]) ORDER BY seq, ref_id`, [tails]
    );
  }

  async getVerifiedOverridesBySourceIds(ids: string[]): Promise<Edge[]> {
    if (ids.length === 0) return [];
    return (await this.q<RemoteEdgeRow>(
      `SELECT ${EDGE_COLS} FROM ${this.T.edges}
       WHERE source = ANY($1::text[]) AND kind = 'overrides' AND provenance = 'scip' ORDER BY target, source, line_key, col_key`,
      [[...new Set(ids)]]
    )).map(rowToEdge);
  }

  async dumpGraphForVerification(): Promise<{ nodes: string[]; edges: string[] }> {
    // Byte-order collation and NULLS FIRST reproduce SQLite's BINARY ordering, so dumps compare 1:1.
    const nodeRows = await this.q<{ kind: string; name: string; file_path: string; start_line: number; end_line: number }>(
      `SELECT kind, name, file_path, start_line, end_line FROM ${this.T.nodes}
        ORDER BY file_path COLLATE "C", start_line, kind COLLATE "C", name COLLATE "C"`
    );
    const edgeRows = await this.q<{ src: string; tgt: string; kind: string; line: number | null; prov: string }>(
      `SELECT src, tgt, kind, line, prov FROM (
         SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt,
                e.kind AS kind, e.line AS line, COALESCE(e.provenance, '') AS prov
           FROM ${this.T.edges} e JOIN ${this.T.nodes} s ON s.id = e.source JOIN ${this.T.nodes} t ON t.id = e.target
       ) x ORDER BY src COLLATE "C", tgt COLLATE "C", kind COLLATE "C", line NULLS FIRST`
    );
    return { nodes: nodeRows.map((r) => JSON.stringify(r)), edges: edgeRows.map((r) => JSON.stringify(r)) };
  }

  async getAllFilePaths(): Promise<string[]> {
    return (await this.q<{ path: string }>(`SELECT path FROM ${this.T.files} ORDER BY path`)).map((r) => r.path);
  }

  async getDependentFilePaths(filePath: string): Promise<string[]> {
    return (await this.q<{ fp: string }>(
      `SELECT DISTINCT src.file_path AS fp FROM ${this.T.edges} e
       JOIN ${this.T.nodes} tgt ON tgt.id = e.target JOIN ${this.T.nodes} src ON src.id = e.source
       WHERE tgt.file_path = $1 AND e.kind <> 'contains' AND src.file_path <> $1`, [filePath]
    )).map((r) => r.fp);
  }

  async getDependencyFilePaths(filePath: string): Promise<string[]> {
    return (await this.q<{ fp: string }>(
      `SELECT DISTINCT tgt.file_path AS fp FROM ${this.T.edges} e
       JOIN ${this.T.nodes} src ON src.id = e.source JOIN ${this.T.nodes} tgt ON tgt.id = e.target
       WHERE src.file_path = $1 AND e.kind <> 'contains' AND tgt.file_path <> $1`, [filePath]
    )).map((r) => r.fp);
  }

  async getNodeNamesByFiles(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    return (await this.q<{ name: string }>(
      `SELECT DISTINCT name FROM ${this.T.nodes} WHERE file_path = ANY($1::text[])`, [filePaths]
    )).map((r) => r.name);
  }

  async getFilesContainingLowerNames(lowerNames: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (lowerNames.length === 0) return out;
    const rows = await this.q<{ file_path: string; name_lower: string }>(
      `SELECT DISTINCT file_path, name_lower FROM ${this.T.nodes} WHERE name_lower = ANY($1::text[])`, [[...new Set(lowerNames)]]
    );
    for (const r of rows) {
      let set = out.get(r.file_path);
      if (!set) out.set(r.file_path, (set = new Set()));
      set.add(r.name_lower);
    }
    return out;
  }

  async getNodeNamesGroupedByFile(filePaths: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    for (const p of filePaths) out.set(p, new Set());
    if (filePaths.length === 0) return out;
    const rows = await this.q<{ file_path: string; name: string }>(
      `SELECT DISTINCT file_path, name FROM ${this.T.nodes} WHERE file_path = ANY($1::text[])`, [[...new Set(filePaths)]]
    );
    for (const r of rows) out.get(r.file_path)?.add(r.name);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Stats / analytics
  // ---------------------------------------------------------------------------

  async getStats(): Promise<GraphStats> {
    if (this.statsCache) return this.statsCache;
    const p = this.readAggregate<GraphStats>('agg_graph_stats').then((hit) => (hit !== undefined ? hit : this.computeStats()));
    this.statsCache = p;
    p.catch(() => { if (this.statsCache === p) this.statsCache = null; });
    return p;
  }

  private async readAggregate<T>(key: string): Promise<T | undefined> {
    try {
      const raw = await this.getMetadata(key);
      return raw === null ? undefined : (JSON.parse(raw) as T);
    } catch {
      return undefined;
    }
  }

  private async computeStats(): Promise<GraphStats> {
    const [counts, nodeKindRows, edgeKindRows, langRows] = await Promise.all([
      this.q<{ node_count: number; edge_count: number; file_count: number }>(
        `SELECT (SELECT COUNT(*) FROM ${this.T.nodes}) AS node_count,
                (SELECT COUNT(*) FROM ${this.T.edges}) AS edge_count,
                (SELECT COUNT(*) FROM ${this.T.files}) AS file_count`
      ).then((r) => r[0]),
      this.q<{ kind: string; count: number }>(`SELECT kind, COUNT(*) AS count FROM ${this.T.nodes} GROUP BY kind`),
      this.q<{ kind: string; count: number }>(`SELECT kind, COUNT(*) AS count FROM ${this.T.edges} GROUP BY kind`),
      this.q<{ language: string; count: number }>(`SELECT language, COUNT(*) AS count FROM ${this.T.files} GROUP BY language`),
    ]);
    const nodesByKind = {} as Record<NodeKind, number>;
    for (const r of nodeKindRows) nodesByKind[r.kind as NodeKind] = r.count;
    const edgesByKind = {} as Record<EdgeKind, number>;
    for (const r of edgeKindRows) edgesByKind[r.kind as EdgeKind] = r.count;
    const filesByLanguage = {} as Record<Language, number>;
    for (const r of langRows) filesByLanguage[r.language as Language] = r.count;
    return {
      nodeCount: counts?.node_count ?? 0, edgeCount: counts?.edge_count ?? 0, fileCount: counts?.file_count ?? 0,
      nodesByKind, edgesByKind, filesByLanguage, dbSizeBytes: 0, walSizeBytes: 0, lastUpdated: Date.now(),
    };
  }

  async getNodeAndEdgeCount(): Promise<{ nodes: number; edges: number }> {
    const [row] = await this.q<{ nodes: number; edges: number }>(
      `SELECT (SELECT COUNT(*) FROM ${this.T.nodes}) AS nodes, (SELECT COUNT(*) FROM ${this.T.edges}) AS edges`
    );
    return { nodes: row?.nodes ?? 0, edges: row?.edges ?? 0 };
  }

  async getUnresolvedReferencesCount(): Promise<number> {
    const [row] = await this.q<{ n: number }>(`SELECT COUNT(*) AS n FROM ${this.T.unresolved_refs}`);
    return row?.n ?? 0;
  }

  async getTopUnresolvedRefNames(limit = 10): Promise<Array<{ name: string; count: number }>> {
    const rows = await this.q<{ name: string; n: number }>(
      `SELECT reference_name AS name, COUNT(*) AS n FROM ${this.T.unresolved_refs}
       GROUP BY reference_name ORDER BY n DESC, reference_name COLLATE "C" ASC LIMIT $1`, [limit]
    );
    return rows.map((r) => ({ name: r.name, count: r.n }));
  }

  async getUnresolvedDistinctCount(): Promise<number> {
    const [row] = await this.q<{ n: number }>(`SELECT COUNT(DISTINCT reference_name) AS n FROM ${this.T.unresolved_refs}`);
    return row?.n ?? 0;
  }

  async getEdgeProvenanceCounts(kinds?: EdgeKind[]): Promise<Array<{ provenance: string; count: number }>> {
    const where = kinds && kinds.length > 0 ? 'WHERE kind = ANY($1::text[])' : '';
    return this.q<{ provenance: string; count: number }>(
      `SELECT COALESCE(provenance, 'tree-sitter') AS provenance, COUNT(*) AS count
       FROM ${this.T.edges} ${where} GROUP BY COALESCE(provenance, 'tree-sitter') ORDER BY count DESC, provenance`,
      where ? [kinds] : undefined
    );
  }

  async getTopCallTargets(limit = 20): Promise<Array<{ id: string; count: number }>> {
    return this.q<{ id: string; count: number }>(
      `SELECT target AS id, COUNT(*) AS count FROM ${this.T.edges} WHERE kind = 'calls'
       GROUP BY target ORDER BY count DESC, target LIMIT $1`, [limit]
    );
  }

  async getLastIndexedAt(): Promise<number | null> {
    const [row] = await this.q<{ t: number | null }>(`SELECT MAX(indexed_at) AS t FROM ${this.T.files}`);
    return row?.t ?? null;
  }

  async getDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    if (this.dominantCache) return this.dominantCache;
    const p = this.readAggregate<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null>('agg_dominant_file')
      .then((hit) => (hit !== undefined ? hit : this.computeDominantFile()));
    this.dominantCache = p;
    p.catch(() => { if (this.dominantCache === p) this.dominantCache = null; });
    return p;
  }

  private async computeDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    const rows = await this.q<{ file_path: string; edge_count: number }>(
      `SELECT n.file_path AS file_path, COUNT(*) AS edge_count
       FROM ${this.T.edges} e JOIN ${this.T.nodes} n ON e.source = n.id JOIN ${this.T.nodes} m ON e.target = m.id
       WHERE n.file_path = m.file_path GROUP BY n.file_path ORDER BY edge_count DESC, n.file_path LIMIT 20`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.file_path));
    if (filtered.length === 0 || filtered[0]!.edge_count < 20) return null;
    return { filePath: filtered[0]!.file_path, edgeCount: filtered[0]!.edge_count, nextEdgeCount: filtered[1]?.edge_count ?? 0 };
  }

  async getTopRouteFile(): Promise<{ filePath: string; routeCount: number; totalRoutes: number } | null> {
    const rows = await this.q<{ file_path: string; cnt: number }>(
      `SELECT file_path, COUNT(*) AS cnt FROM ${this.T.nodes} WHERE kind = 'route'
       GROUP BY file_path ORDER BY cnt DESC, file_path LIMIT 20`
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
    topHandlerFile: string | null; topHandlerFileCount: number; totalRoutes: number;
  } | null> {
    const rows = await this.q<{ url: string; handler: string; handler_file: string; handler_line: number; handler_kind: string }>(
      `SELECT r.name AS url, h.name AS handler, h.file_path AS handler_file, h.start_line AS handler_line, h.kind AS handler_kind
       FROM ${this.T.nodes} r JOIN ${this.T.edges} e ON e.source = r.id JOIN ${this.T.nodes} h ON e.target = h.id
       WHERE r.kind = 'route' AND e.kind IN ('references', 'calls') AND h.kind IN ('function', 'method', 'class')
       ORDER BY r.file_path, r.start_line, r.id, h.id LIMIT $1`, [limit]
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.handler_file));
    if (filtered.length < 3) return null;
    const fileCounts = new Map<string, number>();
    for (const r of filtered) fileCounts.set(r.handler_file, (fileCounts.get(r.handler_file) ?? 0) + 1);
    let topHandlerFile: string | null = null;
    let topHandlerFileCount = 0;
    for (const [file, count] of fileCounts) if (count > topHandlerFileCount) { topHandlerFile = file; topHandlerFileCount = count; }
    return {
      entries: filtered.map((r) => ({ url: r.url, handler: r.handler, handlerFile: r.handler_file, handlerLine: r.handler_line, handlerKind: r.handler_kind })),
      topHandlerFile, topHandlerFileCount, totalRoutes: filtered.length,
    };
  }

  // ---------------------------------------------------------------------------
  // Metadata (the writer fence lives here) and segment vocab
  // ---------------------------------------------------------------------------

  async getMetadata(key: string): Promise<string | null> {
    const rows = await this.q<{ value: string }>(`SELECT value FROM ${this.T.project_metadata} WHERE key = $1`, [key]);
    return rows[0]?.value ?? null;
  }

  async setMetadata(key: string, value: string): Promise<void> {
    await this.q(
      `INSERT INTO ${this.T.project_metadata} (key, value, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [key, noNul(value), Date.now()]
    );
  }

  /**
   * Compare-and-set in one transaction. The absent-row race is closed by
   * inserting the REAL next value with ON CONFLICT DO NOTHING first: if we
   * inserted, our own uncommitted row holds the key lock and `allow(null)`
   * decides (reject = ROLLBACK, the row vanishes); if not, the existing row is
   * locked FOR UPDATE and `allow(current)` decides. Racing CAS calls serialize
   * on the key; exactly one `allow(old)` view wins.
   */
  async casMetadata(key: string, next: string, allow: (current: string | null) => boolean): Promise<boolean> {
    return this.tx(async (c) => {
      const now = Date.now();
      const ins = await c.query(
        `INSERT INTO ${this.T.project_metadata} (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO NOTHING RETURNING key`, [key, noNul(next), now]
      );
      if (ins.rows.length > 0) {
        if (!allow(null)) throw new PgTxnAbort(false);
        return true;
      }
      const cur = await c.query<{ value: string }>(
        `SELECT value FROM ${this.T.project_metadata} WHERE key = $1 FOR UPDATE`, [key]
      );
      const current = cur.rows[0]?.value ?? null;
      if (!allow(current)) throw new PgTxnAbort(false);
      await c.query(`UPDATE ${this.T.project_metadata} SET value = $2, updated_at = $3 WHERE key = $1`, [key, noNul(next), now]);
      return true;
    });
  }

  /** Atomic multi-key upsert, optionally guarded by a predicate over another key read FOR SHARE
   *  (so a concurrent `casMetadata` on that key waits for this transaction). */
  async stampMetadataAtomic(
    entries: Record<string, string>, guard?: { key: string; expect: (current: string | null) => boolean | Promise<boolean> }
  ): Promise<boolean> {
    return this.tx(async (c) => {
      if (guard) {
        const cur = await c.query<{ value: string }>(
          `SELECT value FROM ${this.T.project_metadata} WHERE key = $1 FOR SHARE`, [guard.key]
        );
        if (!(await guard.expect(cur.rows[0]?.value ?? null))) throw new PgTxnAbort(false);
      }
      const keys = Object.keys(entries).sort();
      if (keys.length > 0) {
        await c.query(
          `INSERT INTO ${this.T.project_metadata} (key, value, updated_at)
           SELECT k, v, $3 FROM unnest($1::text[], $2::text[]) AS t(k, v)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
          [keys, keys.map((k) => noNul(entries[k]!)), Date.now()]
        );
      }
      return true;
    });
  }

  async getSegmentNameCounts(segments: string[]): Promise<Map<string, number>> {
    if (segments.length === 0) return new Map();
    const rows = await this.q<{ segment: string; n: number }>(
      `SELECT segment, COUNT(*) AS n FROM ${this.T.name_segment_vocab} WHERE segment = ANY($1::text[]) GROUP BY segment`, [segments]
    );
    return new Map(rows.map((r) => [r.segment, r.n]));
  }

  async getSegmentCoOccurrence(
    variants: Array<{ segment: string; word: string }>, minWords: number, limit: number
  ): Promise<Array<{ name: string; matches: number }>> {
    if (variants.length === 0) return [];
    return this.q<{ name: string; matches: number }>(
      `SELECT v.name, COUNT(DISTINCT m.word) AS matches
       FROM ${this.T.name_segment_vocab} v
       JOIN unnest($1::text[], $2::text[]) AS m(segment, word) ON v.segment = m.segment
       GROUP BY v.name HAVING COUNT(DISTINCT m.word) >= $3
       ORDER BY matches DESC, length(v.name) ASC, v.name COLLATE "C" ASC LIMIT $4`,
      [variants.map((v) => v.segment), variants.map((v) => v.word), minWords, limit]
    );
  }

  async getNamesForSegment(segment: string, limit: number): Promise<string[]> {
    return (await this.q<{ name: string }>(
      `SELECT name FROM ${this.T.name_segment_vocab} WHERE segment = $1 ORDER BY length(name) ASC, name COLLATE "C" LIMIT $2`, [segment, limit]
    )).map((r) => r.name);
  }

  async getDistinctNodeNames(limit: number, offset: number): Promise<string[]> {
    return (await this.q<{ name: string }>(
      `SELECT DISTINCT name FROM ${this.T.nodes} WHERE kind NOT IN ('file', 'import') ORDER BY name LIMIT $1 OFFSET $2`, [limit, offset]
    )).map((r) => r.name);
  }

  // ---------------------------------------------------------------------------
  // Write path
  // ---------------------------------------------------------------------------

  private static nodeRow(node: Node, fileSeq: number) {
    const name = noNul(clampIndexedString(node.name, CLAMP));
    return {
      id: node.id, kind: node.kind, name,
      name_lower: clampIndexedString(name.toLowerCase(), CLAMP),
      qualified_name: noNul(clampIndexedString(node.qualifiedName, CLAMP)),
      file_path: noNul(clampIndexedString(node.filePath, CLAMP)),
      language: node.language,
      start_line: Math.trunc(node.startLine), end_line: Math.trunc(node.endLine),
      start_column: Math.trunc(node.startColumn), end_column: Math.trunc(node.endColumn),
      docstring: noNulOrNull(node.docstring), signature: noNulOrNull(node.signature),
      visibility: node.visibility ?? null,
      is_exported: node.isExported === true, is_async: node.isAsync === true,
      is_static: node.isStatic === true, is_abstract: node.isAbstract === true,
      decorators: node.decorators ? JSON.stringify(node.decorators) : null,
      type_parameters: node.typeParameters ? JSON.stringify(node.typeParameters) : null,
      return_type: noNulOrNull(node.returnType),
      file_seq: fileSeq, updated_at: Math.trunc(node.updatedAt ?? Date.now()),
    };
  }

  private static edgeRow(edge: Edge, sourceFilePath?: string) {
    const sfp = sourceFilePath ?? edge.sourceFilePath;
    if (!sfp) throw new Error(`edge ${edge.source}→${edge.target} (${edge.kind}) has no source file path`);
    return {
      source: edge.source, target: edge.target, kind: edge.kind,
      line_key: Math.trunc(edge.line ?? -1), col_key: Math.trunc(edge.column ?? -1),
      line: edge.line == null ? null : Math.trunc(edge.line),
      col: edge.column == null ? null : Math.trunc(edge.column),
      provenance: edge.provenance ?? null,
      metadata: edge.metadata ? noNul(JSON.stringify(edge.metadata)) : null,
      source_file_path: noNul(sfp),
    };
  }

  private refRow(ref: UnresolvedReference, dupOrdinal: number) {
    return {
      ref_id: deterministicRefId(ref, dupOrdinal), seq: this.refSeq++,
      from_node_id: ref.fromNodeId,
      reference_name: noNul(clampIndexedString(ref.referenceName, CLAMP)),
      reference_kind: ref.referenceKind,
      line: Math.trunc(ref.line), col: Math.trunc(ref.column),
      candidates: ref.candidates ? noNul(JSON.stringify(ref.candidates)) : null,
      file_path: noNul(clampIndexedString(ref.filePath ?? '', CLAMP)),
      language: ref.language ?? 'unknown',
      status: (ref as { status?: string }).status ?? 'pending',
      name_tail: noNul(clampIndexedString((ref as { nameTail?: string }).nameTail ?? '', CLAMP)),
    };
  }

  private async upsertNodes(c: PgTxnClient, rows: Array<ReturnType<typeof PostgresStore.nodeRow>>): Promise<void> {
    const N = this.T.nodes;
    for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
      const s = rows.slice(i, i + WRITE_CHUNK);
      const col = <K extends keyof (typeof s)[number]>(k: K) => s.map((r) => r[k]);
      await c.query(
        `INSERT INTO ${N} (id, kind, name, name_lower, qualified_name, file_path, language, start_line, end_line, start_column,
            end_column, docstring, signature, visibility, is_exported, is_async, is_static, is_abstract, decorators,
            type_parameters, return_type, file_seq, updated_at)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::bigint[],
            $9::bigint[], $10::bigint[], $11::bigint[], $12::text[], $13::text[], $14::text[], $15::boolean[], $16::boolean[],
            $17::boolean[], $18::boolean[], $19::text[], $20::text[], $21::text[], $22::bigint[], $23::bigint[])
         ORDER BY 1
         ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, name = EXCLUDED.name, name_lower = EXCLUDED.name_lower,
            qualified_name = EXCLUDED.qualified_name, file_path = EXCLUDED.file_path, language = EXCLUDED.language,
            start_line = EXCLUDED.start_line, end_line = EXCLUDED.end_line, start_column = EXCLUDED.start_column,
            end_column = EXCLUDED.end_column, docstring = EXCLUDED.docstring, signature = EXCLUDED.signature,
            visibility = EXCLUDED.visibility, is_exported = EXCLUDED.is_exported, is_async = EXCLUDED.is_async,
            is_static = EXCLUDED.is_static, is_abstract = EXCLUDED.is_abstract, decorators = EXCLUDED.decorators,
            type_parameters = EXCLUDED.type_parameters, return_type = EXCLUDED.return_type, file_seq = EXCLUDED.file_seq,
            updated_at = EXCLUDED.updated_at
         WHERE (${N}.kind, ${N}.name, ${N}.name_lower, ${N}.qualified_name, ${N}.file_path, ${N}.language, ${N}.start_line,
                ${N}.end_line, ${N}.start_column, ${N}.end_column, ${N}.docstring, ${N}.signature, ${N}.visibility,
                ${N}.is_exported, ${N}.is_async, ${N}.is_static, ${N}.is_abstract, ${N}.decorators, ${N}.type_parameters,
                ${N}.return_type, ${N}.file_seq)
            IS DISTINCT FROM (EXCLUDED.kind, EXCLUDED.name, EXCLUDED.name_lower, EXCLUDED.qualified_name, EXCLUDED.file_path,
                EXCLUDED.language, EXCLUDED.start_line, EXCLUDED.end_line, EXCLUDED.start_column, EXCLUDED.end_column,
                EXCLUDED.docstring, EXCLUDED.signature, EXCLUDED.visibility, EXCLUDED.is_exported, EXCLUDED.is_async,
                EXCLUDED.is_static, EXCLUDED.is_abstract, EXCLUDED.decorators, EXCLUDED.type_parameters,
                EXCLUDED.return_type, EXCLUDED.file_seq)`,
        [col('id'), col('kind'), col('name'), col('name_lower'), col('qualified_name'), col('file_path'), col('language'),
         col('start_line'), col('end_line'), col('start_column'), col('end_column'), col('docstring'), col('signature'),
         col('visibility'), col('is_exported'), col('is_async'), col('is_static'), col('is_abstract'), col('decorators'),
         col('type_parameters'), col('return_type'), col('file_seq'), col('updated_at')]
      );
    }
  }

  private async upsertEdges(c: PgTxnClient, rows: Array<ReturnType<typeof PostgresStore.edgeRow>>): Promise<void> {
    const E = this.T.edges;
    for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
      const s = rows.slice(i, i + WRITE_CHUNK);
      await c.query(
        `INSERT INTO ${E} (source, target, kind, line_key, col_key, line, col, provenance, metadata, source_file_path)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::bigint[], $6::bigint[], $7::bigint[],
            $8::text[], $9::text[], $10::text[])
         ORDER BY 1, 2, 3, 4, 5
         ON CONFLICT (source, target, kind, line_key, col_key) DO UPDATE SET line = EXCLUDED.line, col = EXCLUDED.col,
            provenance = EXCLUDED.provenance, metadata = EXCLUDED.metadata, source_file_path = EXCLUDED.source_file_path
         WHERE (${E}.line, ${E}.col, ${E}.provenance, ${E}.metadata, ${E}.source_file_path)
            IS DISTINCT FROM (EXCLUDED.line, EXCLUDED.col, EXCLUDED.provenance, EXCLUDED.metadata, EXCLUDED.source_file_path)`,
        [s.map((r) => r.source), s.map((r) => r.target), s.map((r) => r.kind), s.map((r) => r.line_key), s.map((r) => r.col_key),
         s.map((r) => r.line), s.map((r) => r.col), s.map((r) => r.provenance), s.map((r) => r.metadata), s.map((r) => r.source_file_path)]
      );
    }
  }

  /**
   * One transaction per group of up to 200 files, rows in dependency order:
   * nodes -> vocab -> refs -> edges -> `files` marker last. The transaction is
   * atomic, so a crash leaves either all of a group or none (the marker-last
   * order is kept as belt and braces). Statements are idempotent upserts that
   * skip no-op updates, so an unchanged re-push writes no new tuples.
   */
  async storeFileBundles(
    bundles: Array<{ nodes: Node[]; edges: Edge[]; refs: UnresolvedReference[]; file: FileRecord }>
  ): Promise<void> {
    if (bundles.length === 0) return;
    this.invalidate();
    for (let b0 = 0; b0 < bundles.length; b0 += BUNDLES_PER_TXN) {
      const group = bundles.slice(b0, b0 + BUNDLES_PER_TXN);
      const nodeRows: Array<ReturnType<typeof PostgresStore.nodeRow>> = [];
      const vocab: Array<{ segment: string; name: string }> = [];
      const refRows: Array<ReturnType<PostgresStore['refRow']>> = [];
      const edgeRows: Array<ReturnType<typeof PostgresStore.edgeRow>> = [];
      const refTupleCounts = new Map<string, number>();
      const seenEdge = new Set<string>();
      for (const bundle of group) {
        bundle.nodes.forEach((node, i) => {
          nodeRows.push(PostgresStore.nodeRow(node, i));
          for (const v of vocabRowsForNode(node)) vocab.push({ segment: noNul(v.segment), name: noNul(v.name) });
        });
        for (const ref of bundle.refs) {
          const sig = `${ref.filePath ?? ''}\0${ref.fromNodeId}\0${ref.referenceName}\0${ref.referenceKind}\0${Math.trunc(ref.line)}\0${Math.trunc(ref.column)}`;
          const dup = refTupleCounts.get(sig) ?? 0;
          refTupleCounts.set(sig, dup + 1);
          refRows.push(this.refRow(ref, dup));
        }
        for (const edge of bundle.edges) {
          const key = edgeIdentity(edge);
          if (seenEdge.has(key)) continue;
          seenEdge.add(key);
          edgeRows.push(PostgresStore.edgeRow(edge, bundle.file.path));
        }
      }
      const nodes = dedupeLast(nodeRows, (r) => r.id);
      const vocabU = dedupeLast(vocab, (v) => `${v.segment}\0${v.name}`);
      const refsU = dedupeLast(refRows, (r) => r.ref_id);
      const edgesU = dedupeLast(edgeRows, (r) => `${r.source}\0${r.target}\0${r.kind}\0${r.line_key}\0${r.col_key}`);
      const files = dedupeLast(group.map((b) => b.file), (f) => f.path);

      await this.tx(async (c) => {
        await this.upsertNodes(c, nodes);
        for (let i = 0; i < vocabU.length; i += WRITE_CHUNK) {
          const s = vocabU.slice(i, i + WRITE_CHUNK);
          await c.query(
            `INSERT INTO ${this.T.name_segment_vocab} (segment, name)
             SELECT * FROM unnest($1::text[], $2::text[]) ORDER BY 1, 2 ON CONFLICT DO NOTHING`,
            [s.map((v) => v.segment), s.map((v) => v.name)]
          );
        }
        for (let i = 0; i < refsU.length; i += WRITE_CHUNK) {
          const s = refsU.slice(i, i + WRITE_CHUNK);
          await c.query(
            `INSERT INTO ${this.T.unresolved_refs} (ref_id, seq, from_node_id, reference_name, reference_kind, line, col,
                candidates, file_path, language, status, name_tail)
             SELECT * FROM unnest($1::uuid[], $2::bigint[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::bigint[],
                $8::text[], $9::text[], $10::text[], $11::text[], $12::text[]) ORDER BY 1
             ON CONFLICT (ref_id) DO UPDATE SET seq = EXCLUDED.seq, from_node_id = EXCLUDED.from_node_id,
                reference_name = EXCLUDED.reference_name, reference_kind = EXCLUDED.reference_kind, line = EXCLUDED.line,
                col = EXCLUDED.col, candidates = EXCLUDED.candidates, file_path = EXCLUDED.file_path,
                language = EXCLUDED.language, status = EXCLUDED.status, name_tail = EXCLUDED.name_tail`,
            [s.map((r) => r.ref_id), s.map((r) => r.seq), s.map((r) => r.from_node_id), s.map((r) => r.reference_name),
             s.map((r) => r.reference_kind), s.map((r) => r.line), s.map((r) => r.col), s.map((r) => r.candidates),
             s.map((r) => r.file_path), s.map((r) => r.language), s.map((r) => r.status), s.map((r) => r.name_tail)]
          );
        }
        await this.upsertEdges(c, edgesU);
        await c.query(
          `INSERT INTO ${this.T.files} (path, content_hash, language, size, modified_at, indexed_at, node_count, errors,
              scip_doc_hash, extractor_version)
           SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::bigint[], $6::bigint[], $7::bigint[],
              $8::text[], $9::text[], $10::text[]) ORDER BY 1
           ON CONFLICT (path) DO UPDATE SET content_hash = EXCLUDED.content_hash, language = EXCLUDED.language,
              size = EXCLUDED.size, modified_at = EXCLUDED.modified_at, indexed_at = EXCLUDED.indexed_at,
              node_count = EXCLUDED.node_count, errors = EXCLUDED.errors, scip_doc_hash = EXCLUDED.scip_doc_hash,
              extractor_version = EXCLUDED.extractor_version`,
          [files.map((f) => noNul(f.path)), files.map((f) => f.contentHash), files.map((f) => f.language),
           files.map((f) => Math.trunc(f.size)), files.map((f) => Math.trunc(f.modifiedAt)), files.map((f) => Math.trunc(f.indexedAt)),
           files.map((f) => Math.trunc(f.nodeCount ?? group.find((b) => b.file === f)?.nodes.length ?? 0)),
           files.map((f) => (f.errors ? noNul(JSON.stringify(f.errors)) : null)),
           files.map((f) => f.scipDocHash ?? null), files.map((f) => f.extractorVersion ?? null)]
        );
      });
    }
  }

  /**
   * Remove files and everything hanging off them, in one transaction per chunk
   * of 500 paths: incoming edges, refs, nodes (outgoing edges cascade through
   * the source FK), then the `files` rows (file_contents cascade). Chunks are
   * independent and run on the pool; a deadlock between chunks that share a
   * cross-chunk edge is retried (the deletes are idempotent).
   */
  async deleteFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    this.invalidate();
    const chunks: string[][] = [];
    for (let i = 0; i < filePaths.length; i += 500) chunks.push(filePaths.slice(i, i + 500));
    const deleteChunk = (paths: string[]) => this.tx(async (c) => {
      await c.query(
        `DELETE FROM ${this.T.edges} WHERE target IN (SELECT id FROM ${this.T.nodes} WHERE file_path = ANY($1::text[]))`, [paths]
      );
      await c.query(`DELETE FROM ${this.T.unresolved_refs} WHERE file_path = ANY($1::text[])`, [paths]);
      await c.query(`DELETE FROM ${this.T.nodes} WHERE file_path = ANY($1::text[])`, [paths]);
      await c.query(`DELETE FROM ${this.T.files} WHERE path = ANY($1::text[])`, [paths]);
    });
    const concurrency = Math.min(envInt('SPANNERCG_DELETE_CONCURRENCY', 6), chunks.length);
    let next = 0;
    let failure: unknown = null;
    const worker = async (): Promise<void> => {
      while (failure === null) {
        const mine = next++;
        if (mine >= chunks.length) return;
        try { await deleteChunk(chunks[mine]!); } catch (e) { if (failure === null) failure = e; return; }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (failure !== null) throw failure;
  }

  async insertEdges(edges: Edge[]): Promise<number> {
    if (edges.length === 0) return 0;
    const seen = new Set<string>();
    const rows: Array<ReturnType<typeof PostgresStore.edgeRow>> = [];
    for (const edge of edges) {
      const key = edgeIdentity(edge);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(PostgresStore.edgeRow(edge));
    }
    for (let i = 0; i < rows.length; i += 10 * WRITE_CHUNK) {
      const slice = rows.slice(i, i + 10 * WRITE_CHUNK);
      await this.tx((c) => this.upsertEdges(c, slice));
    }
    return seen.size;
  }

  async getUnresolvedRefs(
    afterSeq = -1, limit = 1000, afterRefId?: string
  ): Promise<Array<UnresolvedReference & { refId: string; seq: number }>> {
    const p = new Params();
    const seq = p.add(Math.trunc(afterSeq));
    const cursor = afterRefId !== undefined
      ? `(seq > ${seq} OR (seq = ${seq} AND ref_id > ${p.add(afterRefId)}::uuid))`
      : `seq > ${seq}`;
    const rows = await this.q<{
      ref_id: string; seq: number; from_node_id: string; reference_name: string; reference_kind: string;
      line: number; col: number; candidates: string | null; file_path: string; language: string;
    }>(
      `SELECT ref_id, seq, from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language
       FROM ${this.T.unresolved_refs} WHERE status = 'pending' AND ${cursor} ORDER BY seq, ref_id LIMIT ${p.add(limit)}`,
      p.values
    );
    return rows.map((r) => ({
      refId: r.ref_id, seq: r.seq, fromNodeId: r.from_node_id, referenceName: r.reference_name,
      referenceKind: r.reference_kind as UnresolvedReference['referenceKind'], line: r.line, column: r.col,
      candidates: r.candidates ? (JSON.parse(r.candidates) as string[]) : undefined,
      filePath: r.file_path, language: r.language as Language,
    }));
  }

  async deleteRefsByIds(refIds: string[]): Promise<void> {
    for (let i = 0; i < refIds.length; i += 5000) {
      await this.q(`DELETE FROM ${this.T.unresolved_refs} WHERE ref_id = ANY($1::uuid[])`, [refIds.slice(i, i + 5000)]);
    }
  }

  async markRefsFailedByIds(refs: Array<{ refId: string; referenceName: string }>): Promise<void> {
    for (let i = 0; i < refs.length; i += 5000) {
      const s = refs.slice(i, i + 5000);
      await this.q(
        `UPDATE ${this.T.unresolved_refs} u SET status = 'failed', name_tail = t.tail
         FROM unnest($1::uuid[], $2::text[]) AS t(id, tail) WHERE u.ref_id = t.id`,
        [s.map((r) => r.refId), s.map((r) => noNul(clampIndexedString(r.referenceName.split('.').pop() ?? r.referenceName, CLAMP)))]
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Server-side traversal operations (the nine `gql*` methods; joins, a
  // recursive CTE and a level-batched BFS — no property graph on PostgreSQL).
  // Endpoints that must be nodes are joined to `nodes`, mirroring the property
  // graph's `REFERENCES nodes` (an edge to a missing node is not traversable).
  // ---------------------------------------------------------------------------

  /** Level-batched BFS over `calls` edges, <= 7 hops, one witness per reachable (seed, sink). */
  private async flowBfs(
    seedIds: string[], sinkIds: string[]
  ): Promise<Map<string, Array<{ sink: string; hops: number; pathIds: string[] }>>> {
    const MAX_HOPS = 7;
    const MAX_VISITED = envInt('SPANNERCG_PG_FLOW_MAX_VISITED', 500_000, 5_000_000);
    const sinks = new Set(sinkIds);
    type State = { parent: Map<string, string | null>; frontier: string[]; found: Map<string, number> };
    const out = new Map<string, Array<{ sink: string; hops: number; pathIds: string[] }>>();
    const states = new Map<string, State>();
    for (const s of seedIds) {
      out.set(s, []);
      states.set(s, { parent: new Map([[s, null]]), frontier: [s], found: new Map() });
    }
    const wanted = (seed: string): number => [...sinks].filter((x) => x !== seed).length;
    for (let depth = 1; depth <= MAX_HOPS; depth++) {
      const active = [...states.entries()].filter(([seed, st]) =>
        st.frontier.length > 0 && st.found.size < wanted(seed) && st.parent.size < MAX_VISITED);
      if (active.length === 0) break;
      const union = [...new Set(active.flatMap(([, st]) => st.frontier))];
      const adj = new Map<string, string[]>();
      for (let i = 0; i < union.length; i += 10_000) {
        const rows = await this.q<{ source: string; target: string }>(
          `SELECT DISTINCT e.source, e.target FROM ${this.T.edges} e JOIN ${this.T.nodes} n ON n.id = e.target
           WHERE e.kind = 'calls' AND e.source = ANY($1::text[]) ORDER BY e.source, e.target`,
          [union.slice(i, i + 10_000)]
        );
        for (const r of rows) {
          let l = adj.get(r.source);
          if (!l) adj.set(r.source, (l = []));
          l.push(r.target);
        }
      }
      for (const [seed, st] of active) {
        const next: string[] = [];
        for (const u of st.frontier) {
          for (const v of adj.get(u) ?? []) {
            if (st.parent.has(v)) continue;
            st.parent.set(v, u);
            next.push(v);
            if (sinks.has(v) && v !== seed) st.found.set(v, depth);
          }
        }
        st.frontier = next;
      }
    }
    for (const [seed, st] of states) {
      const list = out.get(seed)!;
      for (const [sink, hops] of st.found) {
        const pathIds: string[] = [];
        for (let cur: string | null | undefined = sink; cur != null; cur = st.parent.get(cur)) pathIds.push(cur);
        pathIds.reverse();
        list.push({ sink, hops, pathIds });
      }
      list.sort((a, b) => b.hops - a.hops || (a.sink < b.sink ? -1 : a.sink > b.sink ? 1 : 0));
    }
    return out;
  }

  async gqlFlowWitnesses(seedId: string, sinkIds: string[]): Promise<Array<{ sink: string; hops: number; pathIds: string[] }>> {
    if (sinkIds.length === 0) return [];
    return (await this.flowBfs([seedId], sinkIds)).get(seedId) ?? [];
  }

  async gqlFlowWitnessesMulti(
    seedIds: string[], sinkIds: string[]
  ): Promise<Map<string, Array<{ sink: string; hops: number; pathIds: string[] }>>> {
    const out = new Map<string, Array<{ sink: string; hops: number; pathIds: string[] }>>();
    for (const id of seedIds) out.set(id, []);
    if (seedIds.length === 0 || sinkIds.length === 0) return out;
    const res = await this.flowBfs([...new Set(seedIds)], sinkIds);
    for (const [k, v] of res) out.set(k, v);
    return out;
  }

  /** The <=2-hop mixed-direction neighborhood: six direction sequences, one UNION query. */
  private neighborhoodSql(): string {
    const E = this.T.edges;
    const N = this.T.nodes;
    return `
      SELECT n.id FROM ${E} e1 JOIN ${N} n ON n.id = e1.target WHERE e1.source = ANY($1::text[])
      UNION SELECT e1.source FROM ${E} e1 JOIN ${N} a ON a.id = e1.target WHERE e1.target = ANY($1::text[])
      UNION SELECT n.id FROM ${E} e1 JOIN ${N} m ON m.id = e1.target JOIN ${E} e2 ON e2.source = m.id
              JOIN ${N} n ON n.id = e2.target WHERE e1.source = ANY($1::text[])
      UNION SELECT e2.source FROM ${E} e1 JOIN ${N} a ON a.id = e1.target JOIN ${E} e2 ON e2.target = e1.source
              WHERE e1.target = ANY($1::text[])
      UNION SELECT e2.source FROM ${E} e1 JOIN ${N} m ON m.id = e1.target JOIN ${E} e2 ON e2.target = m.id
              WHERE e1.source = ANY($1::text[])
      UNION SELECT n.id FROM ${E} e1 JOIN ${N} a ON a.id = e1.target JOIN ${E} e2 ON e2.source = e1.source
              JOIN ${N} n ON n.id = e2.target WHERE e1.target = ANY($1::text[])`;
  }

  async gqlNeighborhoodIdsMulti(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const out = new Set<string>(ids);
    try {
      for (const r of await this.q<{ id: string }>(this.neighborhoodSql(), [ids])) out.add(r.id);
    } catch { /* degrade to the anchors, like the per-leg catch this replaces */ }
    return [...out];
  }

  async gqlNeighborhoodIds(id: string): Promise<string[]> {
    const out = new Set<string>();
    try {
      for (const r of await this.q<{ id: string }>(this.neighborhoodSql(), [[id]])) out.add(r.id);
    } catch { /* degrade to empty */ }
    out.delete(id);
    return [...out];
  }

  /** How many closures fell back to the level-batched BFS after a statement timeout (observability and tests). */
  closureFallbacks = 0;

  async gqlDirectedClosureIds(id: string, direction: 'outgoing' | 'incoming', kinds: EdgeKind[], maxDepth: number): Promise<string[]> {
    const depth = Math.trunc(maxDepth);
    if (depth < 1 || kinds.length === 0) return [];
    const E = this.T.edges;
    const N = this.T.nodes;
    const out = direction === 'outgoing';
    const [from, to] = out ? ['source', 'target'] : ['target', 'source'];
    // The anchor must be a node; each reached endpoint must be a node (the
    // outgoing target / the incoming source is one by construction of the FK).
    // UNION (not UNION ALL) over (id, depth) bounds the work at nodes x depth and ends cycles.
    const sql = `
      WITH RECURSIVE r(id, d) AS (
        SELECT e.${to}, 1 FROM ${E} e ${out ? `JOIN ${N} n ON n.id = e.target` : `JOIN ${N} a ON a.id = e.target`}
         WHERE e.${from} = $1 AND e.kind = ANY($2::text[])
        UNION
        SELECT e.${to}, r.d + 1 FROM r JOIN ${E} e ON e.${from} = r.id ${out ? `JOIN ${N} n ON n.id = e.target` : ''}
         WHERE e.kind = ANY($2::text[]) AND r.d < $3
      ) SELECT DISTINCT id FROM r`;
    try {
      const rows = await this.pool.withTxn(
        (c) => c.query<{ id: string }>(sql, [id, kinds, depth]),
        { statementTimeoutMs: envInt('SPANNERCG_PG_GQL_TIMEOUT_MS', 30_000, 600_000), readOnly: true }
      );
      return rows.rows.map((r) => r.id);
    } catch (err) {
      // 57014 query_canceled: a dense hub made the single statement too slow. Degrade to
      // level-batched BFS, which does one bounded query per hop and stops at the visited cap.
      if ((err as { sqlstate?: string }).sqlstate !== '57014') throw err;
      this.closureFallbacks++;
      return this.closureBfs(id, out, kinds, depth);
    }
  }

  /** Same result set as the recursive CTE (reachable in 1..maxDepth hops, anchor included only if a cycle returns to it), bounded by the visited cap. */
  private async closureBfs(id: string, outgoing: boolean, kinds: EdgeKind[], maxDepth: number): Promise<string[]> {
    const maxVisited = envInt('SPANNERCG_PG_FLOW_MAX_VISITED', 500_000, 5_000_000);
    const E = this.T.edges;
    const N = this.T.nodes;
    const anchor = await this.q<{ id: string }>(`SELECT id FROM ${N} WHERE id = $1`, [id]);
    if (anchor.length === 0) return [];
    const reached = new Set<string>();
    const expanded = new Set<string>([id]);
    let frontier = [id];
    for (let d = 1; d <= maxDepth && frontier.length > 0 && expanded.size < maxVisited; d++) {
      const next: string[] = [];
      for (let i = 0; i < frontier.length; i += 10_000) {
        const batch = frontier.slice(i, i + 10_000);
        const rows = outgoing
          ? await this.q<{ nid: string }>(
              `SELECT DISTINCT e.target AS nid FROM ${E} e JOIN ${N} n ON n.id = e.target
               WHERE e.source = ANY($1::text[]) AND e.kind = ANY($2::text[])`, [batch, kinds])
          : await this.q<{ nid: string }>(
              `SELECT DISTINCT e.source AS nid FROM ${E} e
               WHERE e.target = ANY($1::text[]) AND e.kind = ANY($2::text[])`, [batch, kinds]);
        for (const r of rows) {
          reached.add(r.nid);
          if (!expanded.has(r.nid)) { expanded.add(r.nid); next.push(r.nid); }
        }
      }
      frontier = next;
    }
    return [...reached];
  }

  async gqlSupertypeImplCounts(ids: string[]): Promise<Array<{ node: string; supertype: string; implementers: number }>> {
    if (ids.length === 0) return [];
    return this.q<{ node: string; supertype: string; implementers: number }>(
      `SELECT e.source AS node, e.target AS supertype,
              (SELECT COUNT(*) FROM ${this.T.edges} i WHERE i.target = e.target AND i.kind IN ('implements','extends')) AS implementers
       FROM ${this.T.edges} e WHERE e.source = ANY($1::text[]) AND e.kind IN ('implements','extends')
       ORDER BY e.source, e.target, e.kind`, [ids]
    );
  }

  async gqlImplementerCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.q<{ node: string; c: number }>(
      `SELECT target AS node, COUNT(*) AS c FROM ${this.T.edges}
       WHERE target = ANY($1::text[]) AND kind IN ('implements','extends') GROUP BY target`, [ids]
    );
    return new Map(rows.map((r) => [r.node, r.c]));
  }

  async gqlSynthEdges(ids: string[], limit = 64): Promise<Array<Edge & { sourceName: string; targetName: string }>> {
    if (ids.length === 0) return [];
    const rows = await this.q<RemoteEdgeRow & { source_name: string; target_name: string }>(
      `SELECT e.source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata, src.name AS source_name, tgt.name AS target_name
       FROM ${this.T.edges} e JOIN ${this.T.nodes} src ON src.id = e.source JOIN ${this.T.nodes} tgt ON tgt.id = e.target
       WHERE e.provenance = 'heuristic' AND (e.source = ANY($1::text[]) OR e.target = ANY($1::text[]))
         AND e.kind IN ('calls', 'references', 'imports', 'instantiates')
       ORDER BY e.source, e.kind, e.target, e.line_key, e.col_key LIMIT $2`, [ids, limit]
    );
    return rows.map((r) => ({ ...rowToEdge(r), sourceName: r.source_name, targetName: r.target_name }));
  }

  async gqlHeuristicTouchIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.q<{ nid: string }>(
      `SELECT DISTINCT CASE WHEN e.source = ANY($1::text[]) THEN e.source ELSE e.target END AS nid
       FROM ${this.T.edges} e
       WHERE (e.source = ANY($1::text[]) OR e.target = ANY($1::text[])) AND e.provenance = 'heuristic'
         AND e.kind IN ('calls', 'references', 'imports', 'instantiates')`, [ids]
    );
    return new Set(rows.map((r) => r.nid));
  }
}
