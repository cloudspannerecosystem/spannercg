/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  __setPgModuleForTests, isConnectionPgError, isRolledBackPgCode, isTransientPgCode,
  mapPgError, PgBackendError, PgPool, withPgRetry, type PgModuleLike,
} from '../src/db/postgres-client';
import { isAlreadyExists, isNotFound } from '../src/storage/errors';
import type { PgConnectionProfile } from '../src/db/pg-config';

const profile: PgConnectionProfile = { host: 'h', port: 1, database: 'd', user: 'u', sslmode: 'disable', registrySchema: 'r' };

interface Rec { config?: Record<string, unknown>; log: string[]; failOn?: (sql: string) => Error | undefined; released: Array<unknown> }

function fakeModule(rec: Rec): PgModuleLike {
  const run = async (sql: string) => {
    rec.log.push(sql);
    const e = rec.failOn?.(sql);
    if (e) throw e;
    return { rows: [], rowCount: 0 };
  };
  class Pool {
    constructor(config: Record<string, unknown>) { rec.config = config; }
    query = run;
    async connect() { return { query: run, release: (e?: unknown) => { rec.released.push(e); } }; }
    async end() { /* noop */ }
    on() { return this; }
  }
  return { Pool: Pool as unknown as PgModuleLike['Pool'], types: { getTypeParser: () => (v: string) => `default:${v}` } };
}

afterEach(() => __setPgModuleForTests(null));

describe('postgres-client', () => {
  it('builds a PgBouncer-safe pool config and per-pool type parsers', () => {
    const rec: Rec = { log: [], released: [] };
    __setPgModuleForTests(fakeModule(rec));
    new PgPool(profile, { password: 'pw', max: 3 });
    const c = rec.config!;
    expect(c).toMatchObject({ host: 'h', port: 1, database: 'd', user: 'u', password: 'pw', max: 3, ssl: false });
    expect(String(c.application_name)).toMatch(/^spannercg\//);
    // timeouts and search_path must never be startup parameters (PgBouncer)
    for (const k of ['statement_timeout', 'options', 'search_path']) expect(c).not.toHaveProperty(k);
    const types = c.types as { getTypeParser(oid: number): (v: string) => unknown };
    expect(types.getTypeParser(20)('9007199254740991')).toBe(9007199254740991);
    expect(() => types.getTypeParser(20)('9007199254740993')).toThrow(/MAX_SAFE_INTEGER/);
    expect(types.getTypeParser(1184)('2026-01-02 03:04:05.678+00')).toBe('2026-01-02T03:04:05.678Z');
    expect(types.getTypeParser(25)('x')).toBe('default:x');
  });

  it('classifies errors; NOT_FOUND/ALREADY_EXISTS flow through the storage helpers', () => {
    expect(isNotFound(mapPgError({ code: '3F000', message: 'schema "x" does not exist' }))).toBe(true);
    expect(isNotFound(mapPgError({ code: '42P01', message: 'relation' }))).toBe(true);
    expect(isAlreadyExists(mapPgError({ code: '42P06', message: 'dup' }))).toBe(true);
    expect(isAlreadyExists(mapPgError({ code: '23505', message: 'dup' }))).toBe(true);
    expect(isNotFound(mapPgError({ code: '42501', message: 'denied' }))).toBe(false);
    for (const c of ['40001', '40P01', '57P01', '53300', '08006']) expect(isTransientPgCode(c)).toBe(true);
    for (const c of ['23503', '42P01', '28P01', undefined]) expect(isTransientPgCode(c)).toBe(false);
    expect(isRolledBackPgCode('40001')).toBe(true);
    expect(isRolledBackPgCode('08006')).toBe(false); // outcome unknown, NOT known rolled back
    expect(isConnectionPgError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isConnectionPgError({ code: 'ECONNRESET' })).toBe(true);
    expect(isConnectionPgError({ code: '40001' })).toBe(false);
  });

  it('redacts the password from error messages', () => {
    const rec: Rec = { log: [], released: [], failOn: () => new Error('password authentication failed, pw=hunter2') };
    __setPgModuleForTests(fakeModule(rec));
    const pool = new PgPool(profile, { password: 'hunter2' });
    return expect(pool.query('SELECT 1')).rejects.toSatisfy((e: unknown) =>
      e instanceof PgBackendError && !e.message.includes('hunter2') && e.message.includes('***'));
  });

  it('withTxn: BEGIN/COMMIT, SET LOCAL timeout, ROLLBACK on error, destroys a broken connection', async () => {
    const rec: Rec = { log: [], released: [] };
    __setPgModuleForTests(fakeModule(rec));
    const pool = new PgPool(profile);
    await pool.withTxn(async (c) => { await c.query('SELECT 2'); }, { statementTimeoutMs: 2500, isolation: 'SERIALIZABLE' });
    expect(rec.log).toEqual(['BEGIN ISOLATION LEVEL SERIALIZABLE', 'SET LOCAL statement_timeout = 2500', 'SELECT 2', 'COMMIT']);
    expect(rec.released.at(-1)).toBeUndefined(); // healthy: returned to the pool

    rec.log.length = 0;
    await expect(pool.withTxn(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(rec.log).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED', 'ROLLBACK']);

    rec.log.length = 0;
    rec.failOn = (sql) => (sql === 'COMMIT' ? Object.assign(new Error('Connection terminated'), { code: '08006' }) : undefined);
    const err = await pool.withTxn(async () => 1).catch((e) => e as PgBackendError);
    expect(err).toBeInstanceOf(PgBackendError);
    expect((err as PgBackendError).connection).toBe(true);
    expect(rec.log).not.toContain('ROLLBACK'); // the connection is gone: do not try
    expect(rec.released.at(-1)).toBe(true); // destroyed, not recycled
  });

  it('never sets a statement name or issues session-level SET', async () => {
    const rec: Rec = { log: [], released: [] };
    __setPgModuleForTests(fakeModule(rec));
    const pool = new PgPool(profile);
    await pool.withTxn(async (c) => { await c.query('SELECT 1'); }, { statementTimeoutMs: 100 });
    expect(rec.log.filter((s) => /^SET\s/i.test(s) && !/^SET LOCAL/i.test(s))).toEqual([]);
  });

  it('withPgRetry retries transient errors with backoff, not permanent ones', async () => {
    const sleeps: number[] = [];
    let n = 0;
    const v = await withPgRetry(async () => {
      if (++n < 3) throw { code: '40001', message: 'serialization' };
      return 'ok';
    }, { sleep: async (ms) => { sleeps.push(ms); } });
    expect(v).toBe('ok');
    expect(n).toBe(3);
    expect(sleeps).toHaveLength(2);

    let m = 0;
    await expect(withPgRetry(async () => { m++; throw { code: '23503', message: 'fk' }; }, { sleep: async () => undefined }))
      .rejects.toMatchObject({ sqlstate: '23503' });
    expect(m).toBe(1);

    let k = 0;
    await expect(withPgRetry(async () => { k++; throw { code: '40001', message: 's' }; }, { maxAttempts: 3, sleep: async () => undefined }))
      .rejects.toBeInstanceOf(PgBackendError);
    expect(k).toBe(3);

    // ledger policy: only rolled-back codes
    let j = 0;
    await expect(withPgRetry(async () => { j++; throw { code: '08006', message: 'lost' }; },
      { retryOn: (e) => isRolledBackPgCode(e.sqlstate), sleep: async () => undefined })).rejects.toBeDefined();
    expect(j).toBe(1);
  });
});
