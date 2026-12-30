/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryBuilder } from './queries';
import { createDatabase, type SqliteDatabase } from './sqlite-adapter';
import { SqliteStore } from './sqlite-store';

// Versioned tuple order. Never include transient SQLite row IDs in a digest.
// The same ordinal in the graph and site arrays describes the same occurrence.
const tables = [
  {
    name: 'nodes',
    graph: 'id,kind,name,qualified_name,language,docstring,signature,visibility,is_exported,is_async,is_static,is_abstract,decorators,type_parameters,return_type',
    sites: 'start_line,end_line,start_column,end_column,updated_at',
    where: 'file_path=? ORDER BY rowid',
  },
  {
    name: 'edges',
    graph: 'source,target,kind,metadata,provenance',
    sites: 'line,col',
    where: 'source IN (SELECT id FROM nodes WHERE file_path=?) ORDER BY source,kind,target,line,col',
  },
  {
    name: 'unresolved_refs',
    graph: 'from_node_id,reference_name,reference_kind,candidates,language,status,name_tail',
    sites: 'line,col',
    where: 'file_path=? ORDER BY id',
  },
];

export type SegmentFile = {
  endpointsV1?: string;
  path: string; contentHash: string; graph: string; sites: string; body?: string;
  language: string; size: number; modifiedAt: number; indexedAt: number; nodeCount: number;
  errors: string | null; scipDocHash: string | null;
};

function checkedBody(body: unknown, hash: string): string {
  if (typeof body !== 'string' || createHash('sha256').update(body).digest('hex') !== hash) {
    throw Error('Segment source hash mismatch');
  }
  return body;
}

// A collision costs an extra owner read. The edge tuples decide membership.
// Missing hints on existing manifests conservatively select every owner.
function endpoints(edges: unknown[][]) {
  const bytes = Math.min(8192, Math.max(8, edges.length * 4));
  const bits = Buffer.alloc(bytes);
  for (const edge of edges) for (const id of [edge[0],edge[1]]) {
    const i = crc32(String(id)) % (8 * bytes);
    bits[i >> 3] = bits[i >> 3]! | (1 << (i & 7));
  }
  return bits.toString('base64');
}

export function segmentEncoder(db: SqliteDatabase, put: (data: unknown, sites?: boolean) => string) {
  const file = db.prepare(`SELECT path,content_hash contentHash,language,size,modified_at modifiedAt,
    indexed_at indexedAt,node_count nodeCount,errors,scip_doc_hash scipDocHash FROM files WHERE path=?`);
  const reads = tables.map(t => ({
    stmt: db.prepare(`SELECT ${t.graph},${t.sites} FROM ${t.name} WHERE ${t.where}`),
    split: t.graph.split(',').length,
  }));
  return (path: string, body?: string): SegmentFile => {
    const record = file.get(path);
    if (!record) throw Error('Missing segment owner ' + path);
    const graph = [], sites = [];
    for (const { stmt, split } of reads) {
      const rows = stmt.all(path).map(row => Object.values(row));
      graph.push(rows.map(r => r.slice(0, split)));
      sites.push(rows.map(r => r.slice(split)));
    }
    return { ...record, graph: put(graph), sites: put(sites, true),
      endpointsV1: process.env.SPANNERCG_DEMAND === '1' ? endpoints(graph[1]!) : undefined,
      body: body === undefined ? undefined : put(checkedBody(body, record.contentHash)) };
  };
}

export class SegmentSnapshot extends SqliteStore {
  constructor(readonly db: SqliteDatabase, private readonly bodies: Map<string, string>) {
    super(new QueryBuilder(db));
  }

  async getFileContents(paths: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const p of paths) if (this.bodies.has(p)) out.set(p, this.bodies.get(p)!);
    return out;
  }

  close(): void {
    this.bodies.clear();
    this.db.close();
  }
}

// Both readers validate the same tuple shapes and file ownership.
export function visitSegment(graph: unknown, sites: unknown,
  visit: (table: number, row: unknown[], point: unknown[]) => void) {
  if (!Array.isArray(graph) || !Array.isArray(sites) || graph.length !== tables.length || sites.length !== tables.length) {
    throw Error('Malformed graph segment');
  }
  const owners = new Set<string>();
  tables.forEach((table, i) => {
    const rows = graph[i], points = sites[i];
    if (!Array.isArray(rows) || !Array.isArray(points) || rows.length !== points.length) throw Error('Incomplete sites');
    const width = table.graph.split(',').length, coords = table.sites.split(',').length;
    for (const [j, row] of rows.entries()) {
      const point = points[j];
      if (!Array.isArray(row) || !Array.isArray(point) || row.length !== width || point.length !== coords) {
        throw Error('Malformed segment row');
      }
      if (table.name === 'nodes') {
        if (typeof row[0] !== 'string' || owners.has(row[0])) throw Error('Invalid segment node');
        owners.add(row[0]);
      } else if (!owners.has(row[0])) throw Error('Invalid segment owner');
      visit(i, row, point);
    }
  });
  return owners;
}

// Restore in manifest order for FTS ties. Plain INSERT and a final foreign
// key check reject duplicate nodes, dangling edges and dropped retry records.
export function hydrateSegments(files: SegmentFile[], metadata: Record<string, string>,
  get: (digest: string) => unknown): SegmentSnapshot {
  const { db } = createDatabase(':memory:');
  const bodies = new Map<string, string>();
  const queries = new QueryBuilder(db);
  try {
    db.exec(readFileSync(join(__dirname, 'schema.sql'), 'utf8'));
    // As in SearchShim, build FTS once after loading instead of on every row.
    // Snapshot readers never run the resolver or mutate retry rows. Keep
    // the status index for pending counts, skip five writer-only indexes.
    db.exec(`PRAGMA foreign_keys=OFF; DROP TRIGGER nodes_ai;
      DROP INDEX idx_unresolved_from_node; DROP INDEX idx_unresolved_name;
      DROP INDEX idx_unresolved_file_path; DROP INDEX idx_unresolved_from_name;
      DROP INDEX idx_unresolved_failed_tail;`);
    const file = db.prepare(`INSERT INTO files(path,content_hash,language,size,modified_at,indexed_at,node_count,errors,scip_doc_hash)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    const inserts = tables.map(t => {
      const columns = t.graph + ',' + t.sites + (t.name === 'edges' ? '' : ',file_path');
      return (rows: unknown[][]) => queries.runBatched('segment:' + t.name,
        `INSERT INTO ${t.name}(${columns}) VALUES `, `(${columns.split(',').map(() => '?')})`, rows);
    });
    db.transaction(() => {
      // Check the private DB once before publication. Deferred checks can
      // re-scan unindexed retry rows for every later parent insertion.
      const batches = tables.map((): unknown[][] => []);
      for (const f of files) {
        file.run(f.path, f.contentHash, f.language, f.size, f.modifiedAt, f.indexedAt, f.nodeCount, f.errors, f.scipDocHash);
        if (f.body !== undefined) bodies.set(f.path, checkedBody(get(f.body), f.contentHash));
        const graph = get(f.graph), sites = get(f.sites);
        visitSegment(graph, sites, (i, row, point) => {
          const batch = batches[i]!;
          batch.push(tables[i]!.name === 'edges' ? [...row, ...point] : [...row, ...point, f.path]);
          if (batch.length === 128) {
            inserts[i]!(batch);
            batch.length = 0;
          }
        });
      }
      batches.forEach((batch, i) => inserts[i]!(batch));
      if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('FOREIGN KEY constraint failed');
      db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES ('rebuild');
        CREATE INDEX idx_segment_name_nocase ON nodes(name COLLATE NOCASE)`);
      for (const [k, v] of Object.entries(metadata)) queries.setMetadata(k, v);
      queries.insertNameSegmentsBatch(queries.getDistinctNodeNames(-1, 0));
    })();
    db.exec('PRAGMA foreign_keys=ON; PRAGMA query_only=ON');
    return new SegmentSnapshot(db, bodies);
  } catch (err) {
    db.close();
    throw err;
  }
}
