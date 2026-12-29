/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { SpannerMutationGroup } from './spanner-client';

// The marker is illegal in a physical database ID. Reserve pool-* for
// shared placements so an accidentally stripped marker cannot drop a pool.
export function graphPlacement(database: string, repoId?: string) {
  if (!database.startsWith('shared:')) {
    if (database.startsWith('pool-')) throw new Error('Use shared:pool-… with an explicit repository ID');
    return { database, repoId: undefined };
  }
  const pool = database.slice('shared:'.length);
  if (!/^pool-[a-z0-9](?:[a-z0-9_-]{0,23}[a-z0-9])?$/.test(pool) || !repoId || repoId.trim() !== repoId || repoId.length > 128) {
    throw new Error('Expected shared:pool-<name> and an explicit repository ID');
  }
  return { database: pool, repoId };
}

export const graphTables = [
  'project_metadata', 'graph_segments', 'edges', 'file_contents', 'nodes', 'files',
  'unresolved_refs', 'name_segment_vocab', 'schema_versions',
] as const;

// Derive both layouts from the same versioned DDL. Prefix every physical
// table so an omitted logical binding fails with table-not-found.
export function sharedGraphDDL(schema: string[]): string[] {
  return schema.map(sql => {
    if (sql.startsWith('CREATE TABLE ')) {
      return sql.replace(/^CREATE TABLE (\w+) \(/, 'CREATE TABLE pool_$1 (\n  repo_id STRING(128) NOT NULL,')
        .replace('PRIMARY KEY (', 'PRIMARY KEY (repo_id, ')
        .replace('INTERLEAVE IN PARENT ', 'INTERLEAVE IN PARENT pool_')
        .replace('FOREIGN KEY (target) REFERENCES nodes (id)', 'FOREIGN KEY (repo_id, target) REFERENCES pool_nodes (repo_id, id)');
    }
    if (sql.startsWith('CREATE INDEX ')) return sql.replace(/ ON (\w+)\(/, ' ON pool_$1(repo_id, ');
    if (sql.startsWith('CREATE SEARCH INDEX ')) return sql.replace('ON nodes(', 'ON pool_nodes(') + ' PARTITION BY repo_id';
    if (sql.startsWith('CREATE PROPERTY GRAPH ')) {
      return sql.replace(/\b(nodes|edges)\b/g, 'pool_$1')
        .replace(/KEY \(/g, 'KEY (repo_id, ').replace(/REFERENCES pool_nodes \(id\)/g, 'REFERENCES pool_nodes (repo_id, id)')
        .replace('PROPERTIES (id,', 'PROPERTIES (repo_id, id,');
    }
    throw new Error('Unrecognized graph DDL');
  });
}

// Private store templates only. Values (including repo IDs) are always bound.
// Composite graph keys keep every hop in the anchored repository.
export function sharedQuery(repo: string, sql: string, params?: Record<string, unknown>) {
  if (/\bpool_/i.test(sql)) throw new Error('Unexpected physical graph table');
  if (sql.includes('cg_graph')) {
    const anchor = '(a:Symbol WHERE ';
    if (!sql.startsWith('GRAPH cg_graph') || !sql.includes(anchor)) throw new Error('Missing graph anchor');
    sql = sql.replace(anchor, anchor + 'a.repo_id = @cg_repo AND ');
  } else if (sql.includes('SEARCH(')) {
    // Hidden token columns are only accessible on the base table.
    const search = /FROM nodes\s+WHERE \(SEARCH\(/;
    if (!search.test(sql)) throw new Error('Missing search anchor');
    sql = sql.replace(search, 'FROM pool_nodes WHERE repo_id = @cg_repo AND (SEARCH(');
  } else {
    const tables = graphTables.filter(t => new RegExp('\\b' + t + '\\b').test(sql));
    if (!tables.length) throw new Error('Missing graph table');
    const bindings = tables.map(t => `${t} AS (SELECT * FROM pool_${t} WHERE repo_id = @cg_repo)`);
    sql = `WITH ${bindings.join(', ')} ${sql}`;
  }
  return { sql, params: { ...params, cg_repo: repo } };
}

export function sharedMutations(repo: string, group: SpannerMutationGroup): SpannerMutationGroup {
  const rows = (input: object | object[]) =>
    (Array.isArray(input) ? input : [input]).map(row => ({ ...row, repo_id: repo }));
  return {
    insert: (table, r) => group.insert('pool_' + table, rows(r)),
    update: (table, r) => group.update('pool_' + table, rows(r)),
    upsert: (table, r) => group.upsert('pool_' + table, rows(r)),
    deleteRows: (table, keys) => group.deleteRows('pool_' + table,
      keys.map(k => [repo, ...(Array.isArray(k) ? k : [k])])),
  };
}
