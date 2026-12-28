/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Shared helper for PostgreSQL integration suites (`*-pg.test.ts`).
 *
 * Rules (same anti-false-green shape as omni-test-env.ts):
 *   1. With `SPANNERCG_PG_TEST_URL` and `SPANNERCG_PG_REQUIRED` both unset,
 *      `describePg` skips the suite cleanly.
 *   2. With `SPANNERCG_PG_REQUIRED=1` (CI) or the URL set, `requirePg()` runs
 *      `SELECT 1` in `beforeAll` and FAILS HARD if the server is unreachable.
 *   3. Every suite works in its own uniquely named schema, dropped afterwards.
 *
 * `pg` is only loaded lazily (after `describe.runIf`), so installs without it
 * still run the rest of the suite.
 */

import { describe } from 'vitest';
import { randomBytes } from 'crypto';
import { parsePgUrl, type PgConnectionProfile } from '../../src/db/pg-config';
import { PgPool } from '../../src/db/postgres-client';
import { PostgresRegistryStore } from '../../src/registry/postgres-registry-store';
import { PostgresStore } from '../../src/db/postgres-store';

export const PG_TEST_URL = process.env.SPANNERCG_PG_TEST_URL?.trim();
export const PG_REQUIRED = process.env.SPANNERCG_PG_REQUIRED === '1';
export const PG_ENABLED = Boolean(PG_TEST_URL || PG_REQUIRED);

export const describePg = describe.runIf(PG_ENABLED);

export function uniqueSchema(prefix = 'cgt'): string {
  return `${prefix}_${randomBytes(5).toString('hex')}`;
}

export function pgTestTarget(registrySchema: string): { profile: PgConnectionProfile; password?: string } {
  if (!PG_TEST_URL) throw new Error('SPANNERCG_PG_TEST_URL is not set');
  const { profile, password } = parsePgUrl(PG_TEST_URL);
  return { profile: { ...profile, registrySchema }, password };
}

/** Fail hard (not skip) when PostgreSQL is required but unreachable. */
export async function requirePg(): Promise<void> {
  const { profile, password } = pgTestTarget('public');
  const pool = new PgPool(profile, { password, max: 1 });
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    throw new Error(`PostgreSQL test server unreachable (${(err as Error).message}); set SPANNERCG_PG_TEST_URL`);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/** A freshly bootstrapped registry in its own schema; `cleanup` drops it. */
export async function openTestRegistry(opts: { max?: number } = {}): Promise<{
  store: PostgresRegistryStore;
  schema: string;
  cleanup: () => Promise<void>;
}> {
  const schema = uniqueSchema('cgr');
  const { profile, password } = pgTestTarget(schema);
  const store = await PostgresRegistryStore.openOrCreate(profile, { password, max: opts.max });
  return {
    store,
    schema,
    cleanup: async () => {
      await store.dropDatabase().catch(() => undefined);
      await store.close().catch(() => undefined);
    },
  };
}

/** A freshly bootstrapped graph schema; `cleanup` drops it. */
export async function openTestGraph(opts: { max?: number } = {}): Promise<{
  store: PostgresStore;
  schema: string;
  cleanup: () => Promise<void>;
}> {
  const schema = uniqueSchema('cgg');
  const { profile, password } = pgTestTarget('unused');
  const store = await PostgresStore.create({ engine: 'postgres', conn: profile, schema }, { password, max: opts.max });
  return {
    store,
    schema,
    cleanup: async () => {
      await store.dropGraph().catch(() => undefined);
      await store.close().catch(() => undefined);
    },
  };
}
