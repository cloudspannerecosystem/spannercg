/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * PostgreSQL client — the ONLY module that imports `pg` (architecture-guards).
 *
 * PgBouncer (transaction pooling) rules are encoded here, not left to callers:
 *  - no named prepared statements (a `name` is never set on a query),
 *  - no session `SET`; timeouts are applied with `SET LOCAL` inside a
 *    transaction, or as a client-side `query_timeout`,
 *  - no session advisory locks, no LISTEN, temp tables only within one txn.
 *
 * Type handling is per pool (`types`), never the global `pg.types`:
 *  int8 -> Number (guarded against precision loss), timestamptz -> ISO string,
 *  bytea -> Buffer, arrays follow the element parser.
 */

import { CodeGraphPackageVersion } from '../mcp/version';
import { PgConfigError, redactSecret, type PgConnectionProfile } from './pg-config';
import { createIamTokenProvider } from './pg-iam';

// ---------------------------------------------------------------------------
// Minimal structural types for `pg`
// ---------------------------------------------------------------------------

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

export interface PgClientLike {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<R>>;
  release(err?: Error | boolean): void;
}

export interface PgPoolLike {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<R>>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  on(event: 'error', cb: (err: Error) => void): unknown;
}

export interface PgModuleLike {
  Pool: new (config: Record<string, unknown>) => PgPoolLike;
  types: { getTypeParser(oid: number, format?: string): (v: string) => unknown };
}

let pgModule: PgModuleLike | null = null;

/** Test seam: inject a fake `pg` module (or null to restore the real one). */
export function __setPgModuleForTests(mod: PgModuleLike | null): void {
  pgModule = mod;
}

export function loadPgModule(): PgModuleLike {
  if (pgModule) return pgModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    pgModule = require('pg') as PgModuleLike;
  } catch (err) {
    throw new PgConfigError(
      `the PostgreSQL backend needs the 'pg' package, which could not be loaded: ${(err as Error).message}`
    );
  }
  return pgModule;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Transient SQLSTATE classes/codes a retry can reasonably cure. */
export function isTransientPgCode(code: string | undefined): boolean {
  if (!code) return false;
  return code === '40001' || code === '40P01' || code === '57P01' || code === '57P02' || code === '57P03'
    || code === '53300' || code === '55P03' || code.startsWith('08');
}

/** Roll-back-guaranteed codes: the server undid the txn, so a ledger retry is safe. */
export function isRolledBackPgCode(code: string | undefined): boolean {
  return code === '40001' || code === '40P01';
}

/** Connection-class failure: the outcome of an in-flight COMMIT is unknown. */
export function isConnectionPgError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (!e) return false;
  if (e.code && (e.code.startsWith('08') || e.code === '57P01' || e.code === '57P02' || e.code === '57P03')) return true;
  if (typeof e.code === 'string' && /^(ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED)$/.test(e.code)) return true;
  return /Connection terminated|terminating connection|server closed the connection|timeout exceeded when trying to connect/i
    .test(e.message ?? '');
}

/**
 * An error from the PostgreSQL backend. `grpcCode` carries the storage-neutral
 * meaning (5 NOT_FOUND, 6 ALREADY_EXISTS) so `isNotFound`/`isAlreadyExists`
 * (src/storage/errors.ts) work unchanged; `sqlstate` is the original code.
 */
export class PgBackendError extends Error {
  readonly sqlstate: string | undefined;
  readonly grpcCode: number | undefined;
  readonly transient: boolean;
  readonly connection: boolean;
  constructor(message: string, cause: unknown, secret?: string) {
    super(redactSecret(message, secret));
    this.name = 'PgBackendError';
    const code = (cause as { code?: string } | null)?.code;
    this.sqlstate = typeof code === 'string' ? code : undefined;
    this.transient = isTransientPgCode(this.sqlstate) || isConnectionPgError(cause);
    this.connection = isConnectionPgError(cause);
    // 3F000 invalid_schema_name, 42P01 undefined_table, 3D000 invalid_catalog_name
    if (this.sqlstate === '3F000' || this.sqlstate === '42P01' || this.sqlstate === '3D000') this.grpcCode = 5;
    // 23505 unique_violation, 42P06 duplicate_schema, 42P07 duplicate_table
    else if (this.sqlstate === '23505' || this.sqlstate === '42P06' || this.sqlstate === '42P07') this.grpcCode = 6;
    (this as { cause?: unknown }).cause = cause;
  }
}

export function mapPgError(err: unknown, secret?: string): PgBackendError {
  if (err instanceof PgBackendError) return err;
  const msg = (err as Error | undefined)?.message ?? String(err);
  return new PgBackendError(msg, err, secret);
}

// ---------------------------------------------------------------------------
// Retry
// ---------------------------------------------------------------------------

export interface PgRetryOptions {
  maxAttempts?: number;
  baseMs?: number;
  /** Decide whether an error is retryable. Default: any transient code. */
  retryOn?: (err: PgBackendError) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Retry an IDEMPOTENT operation on transient failures. Never wrap a ledger
 * transaction with the default predicate: after a lost COMMIT ack the outcome is
 * unknown, so ledger code passes `retryOn: e => isRolledBackPgCode(e.sqlstate)`.
 */
export async function withPgRetry<T>(fn: () => Promise<T>, opts: PgRetryOptions = {}): Promise<T> {
  const max = opts.maxAttempts ?? 4;
  const base = opts.baseMs ?? 100;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retryOn = opts.retryOn ?? ((e: PgBackendError) => e.transient);
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const mapped = mapPgError(err);
      if (attempt >= max || !retryOn(mapped)) throw mapped;
      const cap = base * 2 ** (attempt - 1);
      await sleep(Math.floor(cap / 2 + Math.random() * (cap / 2)));
    }
  }
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

function toSafeNumber(v: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`PostgreSQL bigint ${v} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return n;
}

const OID_INT8 = 20;
const OID_TIMESTAMPTZ = 1184;

function buildTypes(mod: PgModuleLike): { getTypeParser(oid: number, format?: string): (v: string) => unknown } {
  return {
    getTypeParser(oid: number, format?: string) {
      if (oid === OID_INT8) return toSafeNumber;
      if (oid === OID_TIMESTAMPTZ) return (v: string) => new Date(v).toISOString();
      return mod.types.getTypeParser(oid, format);
    },
  };
}

function sslConfig(p: PgConnectionProfile): false | Record<string, unknown> {
  if (p.sslmode === 'disable') return false;
  let ca: string | undefined;
  if (p.sslRootCert) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ca = (require('fs') as typeof import('fs')).readFileSync(p.sslRootCert, 'utf8');
  }
  return p.sslmode === 'verify-full'
    ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) }
    : { rejectUnauthorized: false, ...(ca ? { ca } : {}) };
}

export interface PgPoolOptions {
  max?: number;
  password?: string;
  /** Client-side per-query timeout (ms). Never a startup parameter (PgBouncer). */
  queryTimeoutMs?: number;
}

export interface PgTxnOptions {
  /** `SET LOCAL statement_timeout` for this transaction. */
  statementTimeoutMs?: number;
  /** Default READ COMMITTED. */
  isolation?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
  readOnly?: boolean;
}

/**
 * Throw from inside `withTxn` to ROLLBACK and make `withTxn` resolve to `value`
 * (instead of rejecting). Used by compare-and-set paths that decide, after
 * writing, that the write must not stand.
 */
export class PgTxnAbort<T> {
  constructor(readonly value: T) {}
}

export interface PgTxnClient {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<R>>;
}

/**
 * Test seam: runs after a successful COMMIT; throwing a connection-class error
 * from it simulates a lost COMMIT acknowledgement (committed, client never knew).
 */
let afterCommitHook: (() => Promise<void>) | null = null;
export function __setAfterCommitHookForTests(fn: (() => Promise<void>) | null): void {
  afterCommitHook = fn;
}

const healthCache = new Map<string, number>();
const HEALTH_TTL_MS = 1_000;

/** A pool plus the error mapping and transaction helper every store shares. */
export class PgPool {
  private readonly pool: PgPoolLike;
  private secret: string | undefined;
  private readonly key: string;

  constructor(readonly profile: PgConnectionProfile, opts: PgPoolOptions = {}) {
    const mod = loadPgModule();
    this.secret = opts.password;
    this.key = `${profile.host}:${profile.port}/${profile.database}/${profile.user}`;
    this.pool = new mod.Pool({
      host: profile.host,
      port: profile.port,
      database: profile.database,
      user: profile.user,
      // IAM: an async password function mints (and caches) a token per physical connection.
      password: profile.auth === 'iam' ? this.iamPassword(profile) : opts.password,
      ssl: sslConfig(profile),
      max: opts.max ?? Math.max(1, Number(process.env.SPANNERCG_PG_POOL_MAX ?? 8) || 8),
      application_name: `spannercg/${CodeGraphPackageVersion}`,
      query_timeout: opts.queryTimeoutMs,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
      // Idle pooled connections must not keep a CLI process alive for the idle timeout after its work is done.
      allowExitOnIdle: true,
      types: buildTypes(mod),
    });
    // An idle client erroring must not crash the process.
    this.pool.on('error', () => { healthCache.delete(this.key); });
  }

  /** IAM password function; remembers the latest token so error text can be scrubbed of it. */
  private iamPassword(profile: PgConnectionProfile): () => Promise<string> {
    const get = createIamTokenProvider(profile);
    return async () => { const t = await get(); this.secret = t; return t; };
  }

  private mapErr(err: unknown): PgBackendError {
    const e = mapPgError(err, this.secret);
    if (e.transient) healthCache.delete(this.key);
    return e;
  }

  /** One statement on a pooled connection (autocommit). */
  async query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<R>> {
    try {
      return await this.pool.query<R>(sql, params);
    } catch (err) {
      throw this.mapErr(err);
    }
  }

  /** Cheap liveness probe, cached ~1s. */
  async ensureHealthy(): Promise<void> {
    const at = healthCache.get(this.key);
    if (at !== undefined && Date.now() - at < HEALTH_TTL_MS) return;
    await this.query('SELECT 1');
    healthCache.set(this.key, Date.now());
  }

  /**
   * Run `fn` in one transaction on one connection. ROLLBACK on throw. If the
   * connection itself broke, the client is destroyed instead of returned to the
   * pool. A failure of COMMIT itself is surfaced as-is (`connection: true`
   * means the outcome is unknown — see PgJobLedger).
   */
  async withTxn<T>(fn: (c: PgTxnClient) => Promise<T>, opts: PgTxnOptions = {}): Promise<T> {
    let client: PgClientLike;
    try {
      client = await this.pool.connect();
    } catch (err) {
      throw this.mapErr(err);
    }
    let broken = false;
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${opts.isolation ?? 'READ COMMITTED'}${opts.readOnly ? ' READ ONLY' : ''}`);
      if (opts.statementTimeoutMs) {
        await client.query(`SET LOCAL statement_timeout = ${Math.floor(opts.statementTimeoutMs)}`);
      }
      const result = await fn({
        query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
          try {
            return await client.query<R>(sql, params);
          } catch (err) {
            throw this.mapErr(err);
          }
        },
      });
      try {
        await client.query('COMMIT');
        if (afterCommitHook) await afterCommitHook();
      } catch (err) {
        broken = isConnectionPgError(err);
        throw this.mapErr(err);
      }
      return result;
    } catch (err) {
      if (err instanceof PgTxnAbort) {
        try { await client.query('ROLLBACK'); } catch { broken = true; }
        return err.value as T;
      }
      const mapped = this.mapErr(err);
      if (mapped.connection) {
        broken = true;
      } else {
        try { await client.query('ROLLBACK'); } catch { broken = true; }
      }
      throw mapped;
    } finally {
      client.release(broken ? true : undefined);
    }
  }

  async end(): Promise<void> {
    healthCache.delete(this.key);
    await this.pool.end();
  }
}
