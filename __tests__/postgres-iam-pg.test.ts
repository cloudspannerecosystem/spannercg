/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * IAM authentication path on a real server. RDS itself cannot be reached from CI, so the AWS signer is
 * replaced by a fake that returns the login's real password: everything else is the production path
 * (an async password function on the pool, per-connection minting, token caching, scrubbing, and the
 * stores working through it, including the registry and a graph).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'crypto';
import { PgPool } from '../src/db/postgres-client';
import { __setRdsSignerFactoryForTests } from '../src/db/pg-iam';
import { PostgresRegistryStore } from '../src/registry/postgres-registry-store';
import { PostgresStore } from '../src/db/postgres-store';
import { parsePgUrl, quotePgIdent, type PgConnectionProfile } from '../src/db/pg-config';
import { describePg, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

const URL_ = process.env.SPANNERCG_PG_TEST_DIRECT_URL?.trim() || PG_TEST_URL || '';

describePg('IAM-style token authentication', () => {
  const tag = randomBytes(4).toString('hex');
  const login = `cgt_iam_${tag}`; const secret = `tok-${tag}-s3cret`;
  const reg = uniqueSchema('cgiam'); const graph = uniqueSchema('cgig');
  let admin: PgPool; let base: PgConnectionProfile; let adminPw: string | undefined; let mints = 0; let token = secret;

  beforeAll(async () => {
    await requirePg();
    const parsed = parsePgUrl(URL_); base = parsed.profile; adminPw = parsed.password;
    admin = new PgPool({ ...base, registrySchema: reg }, { password: adminPw, max: 1 });
    await admin.query(`CREATE ROLE ${quotePgIdent(login)} LOGIN PASSWORD '${secret}' CREATEDB`);
    await admin.query(`GRANT CREATE ON DATABASE ${quotePgIdent(base.database)} TO ${quotePgIdent(login)}`);
    __setRdsSignerFactoryForTests(() => ({ getAuthToken: async () => { mints++; return token; } }));
  }, 60_000);

  afterAll(async () => {
    __setRdsSignerFactoryForTests(null);
    try {
      for (const s of [graph, reg]) await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(s)} CASCADE`);
      await admin.query(`DROP OWNED BY ${quotePgIdent(login)}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${quotePgIdent(login)}`);
    } finally { await admin.end().catch(() => undefined); }
  }, 60_000);

  const iam = (): PgConnectionProfile => ({ ...base, user: login, registrySchema: reg, auth: 'iam', awsRegion: 'us-east-1' });

  it('connects with the minted token (no static password) and shares one token across the pool', async () => {
    const pool = new PgPool(iam(), { password: 'ignored-static-password', max: 4 });
    try {
      const rows = await Promise.all([1, 2, 3, 4].map(() => pool.query<{ u: string }>('SELECT current_user AS u')));
      expect(rows.every((r) => r.rows[0]?.u === login)).toBe(true);
      expect(mints).toBeLessThanOrEqual(1);
    } finally { await pool.end(); }
  });

  it('the registry and a graph work through IAM auth', async () => {
    const profile = iam();
    const r = await PostgresRegistryStore.openOrCreate(profile, { max: 2 });
    try { expect(await r.listRepos()).toEqual([]); } finally { await r.close(); }
    const g = await PostgresStore.create({ engine: 'postgres', conn: profile, schema: graph }, { max: 2 });
    try { expect((await g.getStats()).nodeCount).toBe(0); } finally { await g.close(); }
  });

  it('a rejected token is a connection error that does not echo the token', async () => {
    token = `${secret}-wrong`;
    __setRdsSignerFactoryForTests(() => ({ getAuthToken: async () => token }));
    const pool = new PgPool(iam(), { max: 1 });
    try {
      const err = await pool.query('SELECT 1').then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(String(err?.message)).not.toContain(token);
      expect(String(err?.message)).toMatch(/password|authentication/i);
    } finally { await pool.end().catch(() => undefined); token = secret; }
  });
});
