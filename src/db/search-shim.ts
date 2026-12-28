/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SearchShim — EXACT SQLite search parity for remote serving.
 *
 * Why this exists: the phase-4 search port approximates FTS5 with Spanner
 * `SEARCH()`/`SCORE()`, but the two engines tokenize and break ranking ties
 * differently, and under limit truncation those differences change result
 * MEMBERSHIP, not just order. Explore derives its entry set, blast-radius
 * roots, flow-named symbols — and through them its render branch — from
 * search results, so a one-symbol ranking difference can cascade into a
 * structurally different response (measured: 46% line-overlap on one query).
 * Approximating FTS5 server-side is unwinnable; running the REAL thing is
 * cheap.
 *
 * What it is: an in-memory `node:sqlite` database built once per process
 * from the remote nodes table (~1.3s / a few MB for a 10.9k-node graph,
 * launched in the background at attach open), with the REAL `schema.sql`
 * applied — same `nodes` table, same `nodes_fts` index, same triggers — and
 * queried through the REAL `QueryBuilder`. Search results are therefore
 * byte-identical to a local SQLite index of the same graph BY CONSTRUCTION:
 * same tokenizer, same bm25 weights, same LIKE/fuzzy fallbacks, same
 * rescoring pipeline, same code.
 *
 * Row order: several SQLite queries break ties by scan order (rowid), so
 * insertion order must reproduce the local indexer's. Measured law (0
 * inversions across the reference repos once applied): files in
 * DIRECTORY-WALK order — a directory's subtree sorts at the directory
 * name's position, which plain path-string order violates when a file
 * shares the directory's name-prefix (`charts.test.ts` vs `charts/`) —
 * then `file_seq` (extraction emission order) within a file. The walk
 * order is reproduced by sorting on the path with `/` mapped to U+0001,
 * which collates below every printable character.
 *
 * Staleness: the graph is immutable between pushes (the attach-mode
 * contract); the owning store drops the shim on every write, same as its
 * stats/dominant caches.
 */

import * as fs from 'fs';
import { createHash, randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { CodeGraphPackageVersion } from '../mcp/version';
import * as os from 'os';
import * as path from 'path';
import { QueryBuilder } from './queries';
import { createDatabase, SqliteDatabase } from './sqlite-adapter';

/** The remote node row shape the shim ingests (snake_case, Spanner types). */
export interface ShimNodeRow {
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
  is_exported: boolean | number;
  is_async: boolean | number;
  is_static: boolean | number;
  is_abstract: boolean | number;
  decorators: string | null;
  type_parameters: string | null;
  return_type: string | null;
  file_seq: number;
  updated_at: number;
}

const walkKey = (p: string) => p.replace(/\//g, '\u0001');

interface ShimData { rows: ShimNodeRow[]; fileOrder: string[] | null; cacheable?: boolean }

interface ShimSource {
  /** Backend, endpoint and fully qualified Spanner database. */
  resource: string | null;
  /** Check live read access and return the snapshot pinned by this attach. */
  verify: () => Promise<string | null>;
  load: () => Promise<ShimData>;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const schemaPath = path.join(__dirname, 'schema.sql');

export class SearchShim {
  private constructor(
    readonly qb: QueryBuilder,
    private readonly db: SqliteDatabase,
    private readonly tempDir: string | null
  ) {}

  setProjectNameTokens(tokens: Set<string>): void {
    this.qb.setProjectNameTokens(tokens);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
    if (this.tempDir) {
      try {
        fs.rmSync(this.tempDir, { recursive: true, force: true });
      } catch {
        /* best effort — the OS temp cleaner is the backstop */
      }
    }
  }

  /**
   * Optional, POSIX-only reuse. The scope is an operator-supplied cache
   * partition, never a credential. Every attach still checks live access.
   * One slot per resource/scope, with publication and format checked INSIDE
   * the SQLite file so an atomic replacement cannot mix two generations.
   */
  static async attach(source: ShimSource): Promise<SearchShim> {
    const ephemeral = async () => {
      const { rows, fileOrder } = await source.load();
      return this.build(rows, fileOrder);
    };
    const dir = process.env.SPANNERCG_SEARCH_CACHE_DIR;
    const scope = process.env.SPANNERCG_SEARCH_CACHE_SCOPE?.trim();
    if (!dir || !path.isAbsolute(dir) || !scope || !source.resource || !process.geteuid) return ephemeral();
    const uid = process.geteuid();
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) return ephemeral();
    } catch { return ephemeral(); }

    const generation = await source.verify();
    if (!generation || !/^ready:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(generation)) return ephemeral();
    const slot = path.join(dir, 'fts-' + digest(JSON.stringify([source.resource, scope])));
    const key = digest(JSON.stringify([slot, generation, CodeGraphPackageVersion, process.versions.sqlite,
      fs.readFileSync(schemaPath, 'utf8'), 1]));
    const filename = slot + '.db';
    const building = slot + '.building';
    // The unique staging name prevents a stalled builder from publishing a
    // different builder's work after timeout recovery.
    const tmp = path.join(building, randomUUID() + '.db');
    const hit = this.openCached(filename, key, uid);
    if (hit) return hit;

    // mkdir is exclusive across daemon workers and CLI processes. Never wait
    // indefinitely for a dead builder or make a cache failure fatal to search.
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        fs.mkdirSync(building, { mode: 0o700 });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) return ephemeral();
        try {
          const st = fs.lstatSync(building);
          if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) return ephemeral();
          if (Date.now() - st.mtimeMs > 30 * 60_000) {
            const stale = building + '-' + randomUUID();
            fs.renameSync(building, stale);
            fs.rmSync(stale, { recursive: true, force: true });
            continue;
          }
        } catch { /* another builder may have released the slot */ }
        await delay(100);
        const ready = this.openCached(filename, key, uid);
        if (ready) {
          try {
            if (await source.verify() === generation) return ready;
          } catch (e) { ready.close(); throw e; }
          ready.close();
          return ephemeral();
        }
      }
    }
    try {
      // Another process may have published between our miss and mkdir.
      const ready = this.openCached(filename, key, uid);
      if (ready) return ready;
      const { rows, fileOrder, cacheable } = await source.load();
      if (cacheable === false) return this.build(rows, fileOrder);
      if (await source.verify() !== generation) return ephemeral();
      try {
        const { db } = createDatabase(tmp);
        try {
          db.exec('PRAGMA cache_size = -32000');
          this.populate(db, rows, fileOrder);
          db.exec('CREATE TABLE shim_identity (fingerprint TEXT NOT NULL)');
          db.prepare('INSERT INTO shim_identity VALUES (?)').run(key);
        } finally { db.close(); }
        fs.chmodSync(tmp, 0o400);
        fs.renameSync(tmp, filename);
        const cached = this.openCached(filename, key, uid);
        if (cached) return cached;
      } catch { /* cache is best effort, reuse the fetched rows below */ }
      return this.build(rows, fileOrder);
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
        fs.rmdirSync(building);
      } catch { /* stale locks can be reclaimed */ }
    }
  }

  private static openCached(filename: string, key: string, uid: number): SearchShim | null {
    let db: SqliteDatabase | undefined;
    try {
      const st = fs.lstatSync(filename);
      if (!st.isFile() || st.uid !== uid || (st.mode & 0o377) !== 0) return null;
      db = createDatabase(filename, { readOnly: true }).db;
      db.exec('PRAGMA query_only = ON; PRAGMA cache_size = -32000');
      if (db.prepare('SELECT fingerprint FROM shim_identity').get()?.fingerprint === key &&
          db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true }) === st.size) {
        return new SearchShim(new QueryBuilder(db), db, null);
      }
    } catch { /* stale, absent, truncated, or incompatible */ }
    db?.close();
    return null;
  }

  /**
   * Build the index from remote rows. Throws when the runtime's
   * `node:sqlite` lacks FTS5 (running from source on a stripped build) —
   * callers treat that as "no shim" and keep the server-side search path.
   *
   * TWO-TIER STORAGE (measured trade, 2026-08-04): graphs under
   * `SPANNERCG_SHIM_MEMORY_MAX_NODES` (default 250k) build in `:memory:` —
   * fastest build and search, and the RSS cost at that scale (≤~150MB) is
   * acceptable. Larger graphs spool to a throwaway temp file (removed on
   * close, never inside the project): RSS stays flat at ~15-40MB regardless
   * of symbol count (32MB page cache) at the cost of ~2x build time and
   * ~1.5x per-search latency — still exact FTS5 ranking, so search parity
   * holds at EVERY scale; there is no approximate fallback anymore.
   * Overrides: `SPANNERCG_SHIM_IN_MEMORY=1` forces memory,
   * `SPANNERCG_SHIM_DISK=1` forces disk. Durability pragmas are OFF on the
   * disk tier: the file is disposable — a crash mid-build just means the
   * next server start rebuilds it.
   */
  static build(rows: ShimNodeRow[], fileOrder?: string[] | null): SearchShim {
    const memoryCap = Number(process.env.SPANNERCG_SHIM_MEMORY_MAX_NODES ?? 250_000);
    const useDisk =
      process.env.SPANNERCG_SHIM_DISK === '1' ||
      (process.env.SPANNERCG_SHIM_IN_MEMORY !== '1' && rows.length >= memoryCap);
    let dbPath = ':memory:';
    let tempDir: string | null = null;
    if (useDisk) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-shim-'));
      dbPath = path.join(tempDir, 'search.db');
    }
    const { db } = createDatabase(dbPath);
    if (tempDir) {
      // Throwaway file: skip journaling + fsync for build speed. Safe — on any
      // failure the shim is rebuilt from the source of truth next start.
      db.exec('PRAGMA journal_mode = OFF');
      db.exec('PRAGMA synchronous = OFF');
      // Bounded page cache (default is ~2MB): 32MB closes most of the
      // disk-vs-memory gap on build and search while keeping RSS flat —
      // measured below the old in-memory mode at every scale.
      db.exec('PRAGMA cache_size = -32000');
    }
    try {
      this.populate(db, rows, fileOrder);
      return new SearchShim(new QueryBuilder(db), db, tempDir);
    } catch (e) {
      try { db.close(); } catch { /* best effort */ }
      if (tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      throw e;
    }
  }

  private static populate(db: SqliteDatabase, rows: ShimNodeRow[], fileOrder?: string[] | null): void {
    const schemaSql = fs.readFileSync(schemaPath, 'utf-8');
    db.exec(schemaSql);

    // File order: prefer the writer-exported ground truth (`agg_file_order`,
    // stamped at push time from the local index's actual rowid order) —
    // scan-order tie-breaks depend on it and it is NOT derivable from paths
    // (measured: excalidraw walks `charts/` before `charts.test.ts`, vscode
    // walks `commands.rs` before `commands/` — contradictory). The walk-key
    // approximation remains the fallback for graphs pushed before the
    // ordinal existed; unknown files (mid-push races) sort after known ones.
    const ordinal = new Map<string, number>();
    if (fileOrder) for (let i = 0; i < fileOrder.length; i++) ordinal.set(fileOrder[i]!, i);
    const ordered = [...rows].sort((a, b) => {
      if (ordinal.size > 0) {
        const oa = ordinal.get(a.file_path) ?? Number.MAX_SAFE_INTEGER;
        const ob = ordinal.get(b.file_path) ?? Number.MAX_SAFE_INTEGER;
        if (oa !== ob) return oa - ob;
      }
      const ka = walkKey(a.file_path);
      const kb = walkKey(b.file_path);
      if (ka < kb) return -1;
      if (ka > kb) return 1;
      return a.file_seq - b.file_seq;
    });

    // BULK LOAD (measured: row-at-a-time triggered inserts took ~20s of a
    // 45s shim build at 353k nodes). Three standard SQLite bulk moves, none
    // changing the resulting database's CONTENT:
    //   1. Drop the FTS triggers + secondary indexes for the load — per-row
    //      trigger dispatch and incremental index maintenance are the cost.
    //   2. Insert MANY rows per statement (fewer statement executions).
    //   3. Rebuild afterwards: ONE INSERT..SELECT populates the FTS index
    //      (identical rows to what the per-row triggers would have written),
    //      and re-running schema.sql recreates the indexes + triggers
    //      (everything in it is IF NOT EXISTS — same healing property the
    //      main database's bulk-load window relies on).
    // rowids still follow insertion order, so scan-order parity holds.
    db.exec('DROP TRIGGER IF EXISTS nodes_ai');
    db.exec('DROP TRIGGER IF EXISTS nodes_ad');
    db.exec('DROP TRIGGER IF EXISTS nodes_au');
    for (const idx of ['idx_nodes_kind', 'idx_nodes_name', 'idx_nodes_qualified_name',
      'idx_nodes_file_path', 'idx_nodes_language', 'idx_nodes_file_line', 'idx_nodes_lower_name']) {
      db.exec(`DROP INDEX IF EXISTS ${idx}`);
    }

    const COLS = ['id', 'kind', 'name', 'qualified_name', 'file_path', 'language',
      'start_line', 'end_line', 'start_column', 'end_column',
      'docstring', 'signature', 'visibility',
      'is_exported', 'is_async', 'is_static', 'is_abstract',
      'decorators', 'type_parameters', 'return_type', 'updated_at'];
    // 400 rows x 21 params = 8,400 parameters — comfortably under SQLite's
    // 32,766 host-parameter limit.
    const CHUNK = 400;
    const b = (v: boolean | number) => (v === true || v === 1 ? 1 : 0);
    const rowParams = (r: ShimNodeRow): unknown[] => [
      r.id, r.kind, r.name, r.qualified_name, r.file_path, r.language,
      r.start_line, r.end_line, r.start_column, r.end_column,
      r.docstring, r.signature, r.visibility,
      b(r.is_exported), b(r.is_async), b(r.is_static), b(r.is_abstract),
      r.decorators, r.type_parameters, r.return_type, r.updated_at,
    ];
    const stmtFor = (n: number) =>
      db.prepare(
        `INSERT INTO nodes (${COLS.join(', ')}) VALUES ` +
          Array.from({ length: n }, () => `(${COLS.map(() => '?').join(', ')})`).join(', ')
      );

    db.exec('BEGIN');
    try {
      const full = stmtFor(CHUNK);
      let i = 0;
      for (; i + CHUNK <= ordered.length; i += CHUNK) {
        const params: unknown[] = [];
        for (let j = i; j < i + CHUNK; j++) params.push(...rowParams(ordered[j]!));
        full.run(...(params as never[]));
      }
      if (i < ordered.length) {
        const rest = ordered.slice(i);
        const params: unknown[] = [];
        for (const r of rest) params.push(...rowParams(r));
        stmtFor(rest.length).run(...(params as never[]));
      }
      // One-shot FTS population — the batch equivalent of the per-row
      // nodes_ai trigger, keyed by rowid exactly as the trigger writes it.
      db.exec(
        'INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature) ' +
          'SELECT rowid, id, name, qualified_name, docstring, signature FROM nodes'
      );
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already failed */ }
      throw e;
    }
    // Restore the dropped indexes + triggers by re-extracting their CREATE
    // statements from schema.sql (same technique as the main database's
    // bulk-load window). A full schema re-run is NOT idempotent — it inserts
    // a schema_versions row — so only these objects are replayed.
    for (const m of schemaSql.match(/^CREATE INDEX IF NOT EXISTS idx_nodes_[^;]+;/gm) ?? []) {
      db.exec(m);
    }
    // Shim-only extra index: the search pipeline's exact-name lookups use
    // `name = ? COLLATE NOCASE`, which a binary-collation index cannot serve
    // — profiled as 353k-row full scans, hundreds per explore (the dominant
    // warm-query cost at vscode scale). A NOCASE-collated index turns each
    // into an index hit. Speed-only: result sets are identical.
    db.exec('CREATE INDEX IF NOT EXISTS idx_shim_name_nocase ON nodes(name COLLATE NOCASE)');
    for (const m of schemaSql.match(/CREATE TRIGGER IF NOT EXISTS nodes_a[iud][\s\S]*?END;/g) ?? []) {
      db.exec(m);
    }
  }
}
