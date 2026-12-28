/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Schema bootstrap for the PostgreSQL backend.
 *
 * Every DDL run is ONE transaction guarded by `pg_advisory_xact_lock` (a
 * transaction-scoped lock, safe under PgBouncer transaction pooling), so
 * concurrent first-pushers and shard workers cannot interleave. A
 * `schema_versions` row records what was applied; a re-run is a no-op.
 */

import * as fs from 'fs';
import * as path from 'path';
import { assertPgIdentifier, quotePgIdent } from './pg-config';
import type { PgPool } from './postgres-client';

export const REGISTRY_SCHEMA_VERSION = 1;

/** Read a bundled .sql asset from src/ (ts-node/vitest) or dist/ (built). */
export function readPgSqlAsset(relFromSrc: string): string {
  const here = path.resolve(__dirname, '..');
  const candidates = [path.join(here, relFromSrc), path.join(here, '..', 'src', relFromSrc)];
  for (const p of candidates) {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  throw new Error(`PostgreSQL schema asset not found: ${relFromSrc}`);
}

export const GRAPH_SCHEMA_VERSION = 1;

export function getGraphPgDDL(): string {
  return readPgSqlAsset('db/schema.postgres.sql');
}

/**
 * Native full-text search (the fallback used only when the in-memory search shim is
 * off). Weights mirror the Spanner/FTS5 stage: name 20, qualified name 5, signature 2,
 * docstring 1 (as A/B/C/D lexeme weights). The SAME expression is the GIN index key and
 * the query predicate, so the planner can use the index; without the index the query is
 * still correct, only slower. `left()` bounds each value far below tsvector's 1 MB limit.
 * Text is split on every non-alphanumeric character first, like FTS5's unicode61 tokenizer:
 * the default parser would keep `src/api/token0.ts` or `a.b.c` as ONE lexeme and a prefix
 * query for `token` would never find it (qualified names carry the file path).
 */
const fts = (expr: string): string => `regexp_replace(${expr}, '[^[:alnum:]]+', ' ', 'g')`;
export const PG_FTS_VECTOR_SQL =
  `(setweight(to_tsvector('simple', ${fts('name')}), 'A') || ` +
  `setweight(to_tsvector('simple', ${fts('left(qualified_name, 2000)')}), 'B') || ` +
  `setweight(to_tsvector('simple', ${fts("left(coalesce(signature, ''), 5000)")}), 'C') || ` +
  `setweight(to_tsvector('simple', ${fts("left(coalesce(docstring, ''), 20000)")}), 'D'))`;

/** ts_rank weight array in {D, C, B, A} order: 1 : 2 : 5 : 20 normalised to A = 1. */
export const PG_FTS_RANK_WEIGHTS = '{0.05, 0.1, 0.25, 1.0}';

/**
 * ts_rank (0..1, no IDF) to the raw-score scale the shared rescoring expects. Chosen on a
 * 2,500-node Zipf-skewed golden set: results are flat from 3 to 16 (value 0.993 to 0.994
 * against the shim); 8 keeps the raw stage a real but minor signal next to the bonuses.
 */
export const PG_FTS_SCORE_SCALE = 8;

export const SEARCH_INDEX_VERSION = 1;
export const SEARCH_TRGM_VERSION = 1;

export function getGraphSearchDDL(): string {
  return `CREATE INDEX IF NOT EXISTS idx_nodes_fts ON nodes USING gin (${PG_FTS_VECTOR_SQL});`;
}

export function getGraphTrgmDDL(): string {
  return 'CREATE INDEX IF NOT EXISTS idx_nodes_name_trgm ON nodes USING gin (name_lower gin_trgm_ops);';
}

/** pg_trgm present, creating it when the role may (trusted extension on RDS/Aurora/Cloud SQL). */
async function ensureTrgmExtension(pool: PgPool): Promise<boolean> {
  const has = async (): Promise<boolean> =>
    (await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`)).rows.length > 0;
  if (await has()) return true;
  try {
    await pool.withTxn(async (c) => { await c.query('CREATE EXTENSION IF NOT EXISTS pg_trgm'); });
  } catch {
    /* no privilege, or not installed on this server: fall through to a re-check (a race may have won) */
  }
  return has();
}

/**
 * Writer-side, idempotent: create the full-text GIN index and, when `pg_trgm` is usable,
 * the trigram index that serves substring lookups. Neither is required for correctness
 * (queries fall back to scans), so failures are reported and swallowed. Existing graphs
 * from before this step gain the indexes on the next writer open (one-time build; it
 * blocks writes to `nodes` while it runs).
 */
export async function ensurePgSearchIndexes(
  pool: PgPool, schemaName: string
): Promise<{ fts: boolean; trgm: boolean }> {
  const out = { fts: false, trgm: false };
  try {
    if (await pgSchemaReady(pool, schemaName, 'search')) out.fts = true;
    else {
      await bootstrapPgSchema(pool, schemaName, 'search', SEARCH_INDEX_VERSION, getGraphSearchDDL());
      out.fts = true;
    }
  } catch (err) {
    console.error(`[SpannerCG] full-text index not created on ${schemaName} (search still works, slower): ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    if (await pgSchemaReady(pool, schemaName, 'search-trgm')) out.trgm = true;
    else if (await ensureTrgmExtension(pool)) {
      await bootstrapPgSchema(pool, schemaName, 'search-trgm', SEARCH_TRGM_VERSION, getGraphTrgmDDL());
      out.trgm = true;
    }
  } catch {
    /* pg_trgm unusable here: substring lookups use a scan */
  }
  return out;
}

export function getRegistryPgDDL(): string {
  return readPgSqlAsset('registry/schema.registry.postgres.sql');
}

/**
 * Create `schemaName` and apply `ddl` once. Returns true if it applied the DDL,
 * false if `component` was already at `version`.
 */
export async function bootstrapPgSchema(
  pool: PgPool,
  schemaName: string,
  component: string,
  version: number,
  ddl: string
): Promise<boolean> {
  assertPgIdentifier(schemaName, 'schema');
  const q = quotePgIdent(schemaName);
  return pool.withTxn(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`spannercg:${schemaName}`]);
    await c.query(`CREATE SCHEMA IF NOT EXISTS ${q}`);
    await c.query(`SET LOCAL search_path = ${q}, public`);
    const has = await c.query<{ reg: string | null }>(`SELECT to_regclass($1) AS reg`, [`${q}.schema_versions`]);
    if (has.rows[0]?.reg) {
      const cur = await c.query<{ version: number }>(
        `SELECT version FROM ${q}.schema_versions WHERE component = $1`, [component]
      );
      if (cur.rows[0] && Number(cur.rows[0].version) >= version) return false;
    }
    await c.query(ddl);
    await c.query(
      `INSERT INTO ${q}.schema_versions (component, version) VALUES ($1, $2)
       ON CONFLICT (component) DO UPDATE SET version = EXCLUDED.version`,
      [component, version]
    );
    return true;
  });
}

/** Does the schema exist with the component recorded? (read-only probe) */
export async function pgSchemaReady(pool: PgPool, schemaName: string, component: string): Promise<boolean> {
  assertPgIdentifier(schemaName, 'schema');
  const q = quotePgIdent(schemaName);
  const has = await pool.query<{ reg: string | null }>(`SELECT to_regclass($1) AS reg`, [`${q}.schema_versions`]);
  if (!has.rows[0]?.reg) return false;
  const cur = await pool.query(`SELECT 1 FROM ${q}.schema_versions WHERE component = $1`, [component]);
  return cur.rows.length > 0;
}

/** Reader role grants: USAGE + SELECT now and for future tables. */
export async function grantPgReader(pool: PgPool, schemaName: string, role: string): Promise<void> {
  assertPgIdentifier(schemaName, 'schema');
  assertPgIdentifier(role, 'role');
  const q = quotePgIdent(schemaName);
  const r = quotePgIdent(role);
  await pool.withTxn(async (c) => {
    await c.query(`GRANT USAGE ON SCHEMA ${q} TO ${r}`);
    await c.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${q} TO ${r}`);
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${q} GRANT SELECT ON TABLES TO ${r}`);
  });
}
