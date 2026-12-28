/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * PostgreSQL implementation of the registry (`IRegistryStore`).
 *
 * Same contract as `RegistryStore` (Spanner); the differences are mechanical:
 *  - a file's stale-row deletes, upserts and receipt are ONE transaction, so
 *    the Spanner mutation-count splitting and the `__pending__` sentinel
 *    receipt are unnecessary and never written here,
 *  - purge deletes in bounded chunks (keeps `onProgress` and short locks),
 *  - every identifier is schema-qualified (PgBouncer transaction pooling:
 *    no session `search_path`).
 */

import { assertPgIdentifier, quotePgIdent, type PgConnectionProfile } from '../db/pg-config';
import { grantPgSchemaToRoles } from '../db/pg-roles';
import { bootstrapPgSchema, getRegistryPgDDL, REGISTRY_SCHEMA_VERSION } from '../db/pg-schema';
import { PgPool, withPgRetry, type PgPoolOptions } from '../db/postgres-client';
import type { IRegistryStore } from '../storage/registry';
import type {
  RegistryFileBundle,
  RegistryJobEventRow,
  RegistryJobRow,
  RegistryRepoRow,
  SymbolLookup,
} from './registry-store';

const COMPONENT = 'registry';

const REPO_COLS = `repo_id, git_remote, default_branch, graph_database, languages,
  head_sha, extractor_version, artifact_policy, writer_epoch, active_job_id, updated_at`;

/** Last row wins per key; keeps INSERT .. ON CONFLICT DO UPDATE from seeing a key twice (error 21000). */
function dedupeLast<T>(rows: T[], keyOf: (r: T) => string): T[] {
  const m = new Map<string, T>();
  for (const r of rows) m.set(keyOf(r), r);
  return [...m.values()];
}

const UPSERT_CHUNK = 10_000;

export class PostgresRegistryStore implements IRegistryStore {
  /** The pool is exposed for the ledger, which runs its own transactions. */
  constructor(readonly pool: PgPool, readonly schema: string) {
    assertPgIdentifier(schema, 'registry schema');
  }

  /** Open without creating anything. */
  static open(profile: PgConnectionProfile, opts: PgPoolOptions = {}): PostgresRegistryStore {
    return new PostgresRegistryStore(new PgPool(profile, opts), profile.registrySchema);
  }

  /** Open and bootstrap the registry schema (idempotent, safe under races). */
  static async openOrCreate(profile: PgConnectionProfile, opts: PgPoolOptions = {}): Promise<PostgresRegistryStore> {
    const store = PostgresRegistryStore.open(profile, opts);
    try {
      const created = await withPgRetry(() =>
        bootstrapPgSchema(store.pool, store.schema, COMPONENT, REGISTRY_SCHEMA_VERSION, getRegistryPgDDL())
      );
      if (created) await grantPgSchemaToRoles(store.pool, store.schema, 'registry');
    } catch (err) {
      await store.close().catch(() => undefined);
      throw err;
    }
    return store;
  }

  private t(table: string): string {
    return `${quotePgIdent(this.schema)}.${quotePgIdent(table)}`;
  }

  private async q<R>(sql: string, params?: unknown[]): Promise<R[]> {
    const res = await withPgRetry(() => this.pool.query<R>(sql, params));
    return res.rows;
  }

  /** Register a repo; never clobbers coordination state (epoch/active job/head). */
  async ensureRepo(repoId: string, info: { graphDatabase: string; gitRemote?: string; defaultBranch?: string }): Promise<void> {
    await this.q(
      `INSERT INTO ${this.t('repos')} (repo_id, graph_database, git_remote, default_branch, writer_epoch, updated_at)
       VALUES ($1, $2, $3, $4, 0, clock_timestamp())
       ON CONFLICT (repo_id) DO UPDATE
         SET graph_database = EXCLUDED.graph_database, updated_at = clock_timestamp()`,
      [repoId, info.graphDatabase, info.gitRemote ?? null, info.defaultBranch ?? null]
    );
  }

  async getRepoHeadSha(repoId: string): Promise<string | null> {
    const rows = await this.q<{ head_sha: string | null }>(
      `SELECT head_sha FROM ${this.t('repos')} WHERE repo_id = $1`, [repoId]
    );
    return rows[0]?.head_sha ?? null;
  }

  async listRepos(): Promise<RegistryRepoRow[]> {
    return this.q<RegistryRepoRow>(
      `SELECT ${REPO_COLS} FROM ${this.t('repos')} ORDER BY updated_at DESC, repo_id`
    );
  }

  async getRepo(repoId: string): Promise<RegistryRepoRow | null> {
    const rows = await this.q<RegistryRepoRow>(
      `SELECT ${REPO_COLS} FROM ${this.t('repos')} WHERE repo_id = $1`, [repoId]
    );
    return rows[0] ?? null;
  }

  async listRecentJobs(repoId: string, limit = 20): Promise<RegistryJobRow[]> {
    return this.q<RegistryJobRow>(
      `SELECT job_id, epoch, kind, target_sha, corpus_hash, state, stage_detail,
              artifact_uri, error_stage, error_message, worker,
              heartbeat_at, created_at, finished_at
       FROM ${this.t('index_jobs')} WHERE repo_id = $1
       ORDER BY created_at DESC, job_id LIMIT $2`,
      [repoId, limit]
    );
  }

  async getJobEvents(repoId: string, jobId: string): Promise<RegistryJobEventRow[]> {
    return this.q<RegistryJobEventRow>(
      `SELECT seq, at_time, from_state, to_state, detail
       FROM ${this.t('job_events')} WHERE repo_id = $1 AND job_id = $2 ORDER BY seq ASC`,
      [repoId, jobId]
    );
  }

  async getRegistryFiles(repoId: string): Promise<Map<string, string>> {
    const rows = await this.q<{ file_path: string; fingerprint: string }>(
      `SELECT file_path, fingerprint FROM ${this.t('registry_files')} WHERE repo_id = $1`, [repoId]
    );
    return new Map(rows.map((r) => [r.file_path, r.fingerprint]));
  }

  async getExistingSymbolKeys(repoId: string, paths: string[]): Promise<{
    defKeys: Map<string, Buffer[]>;
    refKeys: Map<string, Array<{ hash: Buffer; edgeKind: string }>>;
  }> {
    const defKeys = new Map<string, Buffer[]>();
    const refKeys = new Map<string, Array<{ hash: Buffer; edgeKind: string }>>();
    for (let i = 0; i < paths.length; i += 500) {
      const batch = paths.slice(i, i + 500);
      const defs = await this.q<{ file_path: string; symbol_hash: Buffer }>(
        `SELECT file_path, symbol_hash FROM ${this.t('symbol_defs')} WHERE repo_id = $1 AND file_path = ANY($2::text[])`,
        [repoId, batch]
      );
      for (const d of defs) {
        let list = defKeys.get(d.file_path);
        if (!list) defKeys.set(d.file_path, (list = []));
        list.push(d.symbol_hash);
      }
      const refs = await this.q<{ file_path: string; symbol_hash: Buffer; edge_kind: string }>(
        `SELECT file_path, symbol_hash, edge_kind FROM ${this.t('symbol_refs')} WHERE repo_id = $1 AND file_path = ANY($2::text[])`,
        [repoId, batch]
      );
      for (const r of refs) {
        let list = refKeys.get(r.file_path);
        if (!list) refKeys.set(r.file_path, (list = []));
        list.push({ hash: r.symbol_hash, edgeKind: r.edge_kind });
      }
    }
    return { defKeys, refKeys };
  }

  /**
   * One transaction per file (stale deletes -> upserts -> receipt last) and one
   * per removed file. `beforeRequest` (the fence check) runs before each
   * transaction attempt, including retries. Files are independent, so they are
   * fanned across the pool.
   */
  async pushFileBundles(
    repoId: string,
    bundles: RegistryFileBundle[],
    removed: string[],
    existing: Awaited<ReturnType<IRegistryStore['getExistingSymbolKeys']>>,
    beforeRequest?: () => Promise<void>
  ): Promise<void> {
    type Job = () => Promise<void>;
    const jobs: Job[] = [];

    for (const b of bundles) {
      jobs.push(() => withPgRetry(async () => {
        if (beforeRequest) await beforeRequest();
        await this.writeBundle(repoId, b, existing);
      }));
    }
    for (const p of removed) {
      jobs.push(() => withPgRetry(async () => {
        if (beforeRequest) await beforeRequest();
        await this.pool.withTxn(async (c) => {
          await c.query(`DELETE FROM ${this.t('symbol_defs')} WHERE repo_id = $1 AND file_path = $2`, [repoId, p]);
          await c.query(`DELETE FROM ${this.t('symbol_refs')} WHERE repo_id = $1 AND file_path = $2`, [repoId, p]);
          await c.query(`DELETE FROM ${this.t('registry_files')} WHERE repo_id = $1 AND file_path = $2`, [repoId, p]);
        });
      }));
    }

    const concurrency = Math.max(1, Math.min(
      Number(process.env.SPANNERCG_REGISTRY_CONCURRENCY ?? 6) || 6,
      Math.max(1, Number(process.env.SPANNERCG_PG_POOL_MAX ?? 8) || 8)
    ));
    let next = 0;
    let failure: unknown;
    const worker = async (): Promise<void> => {
      while (failure === undefined) {
        const idx = next++;
        if (idx >= jobs.length) return;
        try {
          await jobs[idx]!();
        } catch (err) {
          failure = err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
    if (failure !== undefined) throw failure;
  }

  private async writeBundle(
    repoId: string,
    b: RegistryFileBundle,
    existing: Awaited<ReturnType<IRegistryStore['getExistingSymbolKeys']>>
  ): Promise<void> {
    const hex = (h: Buffer): string => h.toString('hex');
    const defs = dedupeLast(b.defs, (d) => hex(d.symbolHash));
    const refs = dedupeLast(b.refs, (r) => `${hex(r.symbolHash)}|${r.edgeKind}`);
    const newDef = new Set(defs.map((d) => hex(d.symbolHash)));
    const staleDefs = (existing.defKeys.get(b.path) ?? []).filter((h) => !newDef.has(hex(h)));
    const newRef = new Set(refs.map((r) => `${hex(r.symbolHash)}|${r.edgeKind}`));
    const staleRefs = (existing.refKeys.get(b.path) ?? []).filter((r) => !newRef.has(`${hex(r.hash)}|${r.edgeKind}`));

    await this.pool.withTxn(async (c) => {
      if (staleDefs.length > 0) {
        await c.query(
          `DELETE FROM ${this.t('symbol_defs')} WHERE repo_id = $1 AND file_path = $2 AND symbol_hash = ANY($3::bytea[])`,
          [repoId, b.path, staleDefs]
        );
      }
      if (staleRefs.length > 0) {
        await c.query(
          `DELETE FROM ${this.t('symbol_refs')} r USING unnest($3::bytea[], $4::text[]) AS t(h, k)
           WHERE r.repo_id = $1 AND r.file_path = $2 AND r.symbol_hash = t.h AND r.edge_kind = t.k`,
          [repoId, b.path, staleRefs.map((r) => r.hash), staleRefs.map((r) => r.edgeKind)]
        );
      }
      for (let i = 0; i < defs.length; i += UPSERT_CHUNK) {
        const s = defs.slice(i, i + UPSERT_CHUNK);
        await c.query(
          `INSERT INTO ${this.t('symbol_defs')} (repo_id, file_path, symbol_hash, symbol_norm, symbol_full, node_id, kind)
           SELECT $1, $2, h, n, f, id, k
           FROM unnest($3::bytea[], $4::text[], $5::text[], $6::text[], $7::text[]) AS t(h, n, f, id, k)
           ON CONFLICT (repo_id, file_path, symbol_hash) DO UPDATE
             SET symbol_norm = EXCLUDED.symbol_norm, symbol_full = EXCLUDED.symbol_full,
                 node_id = EXCLUDED.node_id, kind = EXCLUDED.kind`,
          [repoId, b.path, s.map((d) => d.symbolHash), s.map((d) => d.symbolNorm), s.map((d) => d.symbolFull),
           s.map((d) => d.nodeId), s.map((d) => d.kind)]
        );
      }
      for (let i = 0; i < refs.length; i += UPSERT_CHUNK) {
        const s = refs.slice(i, i + UPSERT_CHUNK);
        await c.query(
          `INSERT INTO ${this.t('symbol_refs')}
             (repo_id, file_path, symbol_hash, edge_kind, symbol_norm, version_ref, node_id, occ_count, first_line)
           SELECT $1, $2, h, ek, n, NULL, id, oc, fl
           FROM unnest($3::bytea[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::bigint[])
                AS t(h, ek, n, id, oc, fl)
           ON CONFLICT (repo_id, file_path, symbol_hash, edge_kind) DO UPDATE
             SET symbol_norm = EXCLUDED.symbol_norm, version_ref = EXCLUDED.version_ref,
                 node_id = EXCLUDED.node_id, occ_count = EXCLUDED.occ_count, first_line = EXCLUDED.first_line`,
          [repoId, b.path, s.map((r) => r.symbolHash), s.map((r) => r.edgeKind), s.map((r) => r.symbolNorm),
           s.map((r) => r.nodeId), s.map((r) => r.occCount), s.map((r) => r.firstLine)]
        );
      }
      // Receipt last (belt and braces: the transaction is already atomic).
      await c.query(
        `INSERT INTO ${this.t('registry_files')} (repo_id, file_path, fingerprint) VALUES ($1, $2, $3)
         ON CONFLICT (repo_id, file_path) DO UPDATE SET fingerprint = EXCLUDED.fingerprint`,
        [repoId, b.path, b.fingerprint]
      );
    });
  }

  /** Bottom-up chunked purge; children first, the repos row last. Idempotent. */
  async purgeRepo(
    repoId: string,
    onProgress?: (table: string, deleted: number) => void
  ): Promise<{ refs: number; defs: number; files: number; jobs: number }> {
    const drain = async (table: string, chunk: number): Promise<number> => {
      const tbl = this.t(table);
      let total = 0;
      for (;;) {
        const res = await withPgRetry(() => this.pool.query(
          `DELETE FROM ${tbl} WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${tbl} WHERE repo_id = $1 LIMIT ${chunk}))`,
          [repoId]
        ));
        const n = res.rowCount ?? 0;
        if (n === 0) return total;
        total += n;
        onProgress?.(table, total);
      }
    };
    const refs = await drain('symbol_refs', 20_000);
    const defs = await drain('symbol_defs', 20_000);
    const files = await drain('registry_files', 20_000);
    const jobs = await drain('index_jobs', 100); // job_events/job_planned_files cascade per chunk
    await this.q(`DELETE FROM ${this.t('repos')} WHERE repo_id = $1`, [repoId]);
    return { refs, defs, files, jobs };
  }

  async countRepoData(repoId: string): Promise<{ files: number; defs: number; refs: number; jobs: number }> {
    const one = async (table: string): Promise<number> => {
      const r = await this.q<{ n: number }>(`SELECT count(*) AS n FROM ${this.t(table)} WHERE repo_id = $1`, [repoId]);
      return Number(r[0]?.n ?? 0);
    };
    const [files, defs, refs, jobs] = await Promise.all([
      one('registry_files'), one('symbol_defs'), one('symbol_refs'), one('index_jobs'),
    ]);
    return { files, defs, refs, jobs };
  }

  async lookupSymbol(symbolHash: Buffer): Promise<SymbolLookup> {
    const defs = await this.q<{ repo_id: string; file_path: string; symbol_norm: string; node_id: string; kind: string | null }>(
      `SELECT repo_id, file_path, symbol_norm, node_id, kind FROM ${this.t('symbol_defs')} WHERE symbol_hash = $1`,
      [symbolHash]
    );
    const refs = await this.q<{ repo_id: string; file_path: string; symbol_norm: string; edge_kind: string; node_id: string; occ_count: number; first_line: number | null }>(
      `SELECT repo_id, file_path, symbol_norm, edge_kind, node_id, occ_count, first_line
       FROM ${this.t('symbol_refs')} WHERE symbol_hash = $1`,
      [symbolHash]
    );
    return {
      defs: defs.map((d) => ({ repoId: d.repo_id, filePath: d.file_path, symbolNorm: d.symbol_norm, nodeId: d.node_id, kind: d.kind ?? null })),
      refs: refs.map((r) => ({
        repoId: r.repo_id, filePath: r.file_path, symbolNorm: r.symbol_norm, edgeKind: r.edge_kind, nodeId: r.node_id,
        occCount: Number(r.occ_count), firstLine: r.first_line === null ? null : Number(r.first_line),
      })),
    };
  }

  /** Drop the whole registry schema (the Spanner analog drops the registry database). */
  async dropDatabase(): Promise<void> {
    await this.pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(this.schema)} CASCADE`);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
