/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, expect, it } from 'vitest';
import {
  assertPgIdentifier, defaultPgSchemaId, formatPgLabel, isPgSelected, isValidPgIdentifier,
  parsePgUrl, PgConfigError, quotePgIdent, redactPgUrl, redactSecret, resolvePgProfile,
} from '../src/db/pg-config';

describe('pg-config', () => {
  it('parses a URL into coordinates and keeps the password separate', () => {
    const { profile, password } = parsePgUrl('postgres://app:s3cr%40t@db.example.com:6543/graphs?sslmode=verify-full&sslrootcert=/etc/ca.pem');
    expect(profile).toMatchObject({ host: 'db.example.com', port: 6543, database: 'graphs', user: 'app', sslmode: 'verify-full', sslRootCert: '/etc/ca.pem', registrySchema: 'codegraph_registry' });
    expect(password).toBe('s3cr@t');
    expect(JSON.stringify(profile)).not.toContain('s3cr');
  });

  it('defaults port, user and sslmode; rejects bad URLs', () => {
    expect(parsePgUrl('postgresql://h/d').profile).toMatchObject({ port: 5432, user: 'postgres', sslmode: 'require' });
    expect(() => parsePgUrl('mysql://h/d')).toThrow(PgConfigError);
    expect(() => parsePgUrl('postgres://h/')).toThrow(/no database/);
    expect(() => parsePgUrl('not a url')).toThrow(PgConfigError);
    expect(() => parsePgUrl('postgres://h/d?sslmode=bogus')).toThrow(/sslmode/);
  });

  it('never leaks the password into labels or redacted text', () => {
    expect(redactPgUrl('connect postgres://u:hunter2@h:1/d failed')).toBe('connect postgres://u:***@h:1/d failed');
    expect(redactSecret('auth failed for hunter2', 'hunter2')).toBe('auth failed for ***');
    expect(redactSecret('x', undefined)).toBe('x');
    expect(formatPgLabel(parsePgUrl('postgres://u:hunter2@h:1/d').profile)).toBe('postgres u@h:1/d');
  });

  it('engine selection: env beats config; Spanner-only env is untouched', () => {
    expect(isPgSelected({})).toBe(false);
    expect(isPgSelected({ SPANNERCG_BACKEND: 'postgres' })).toBe(true);
    expect(isPgSelected({ SPANNERCG_BACKEND: 'omni', SPANNERCG_PG_URL: 'postgres://h/d' })).toBe(false);
    expect(isPgSelected({ SPANNERCG_PG_URL: 'postgres://h/d' })).toBe(true);
    expect(isPgSelected({ SPANNERCG_PG_HOST: 'h' })).toBe(true);
    expect(isPgSelected({}, 'postgres')).toBe(true);
    expect(isPgSelected({ SPANNERCG_BACKEND: 'cloud' }, 'postgres')).toBe(false);
  });

  it('resolves a profile from discrete env vars, password from PGPASSWORD', () => {
    expect(resolvePgProfile({})).toBeNull();
    const r = resolvePgProfile({
      SPANNERCG_PG_HOST: 'h', SPANNERCG_PG_DATABASE: 'd', SPANNERCG_PG_USER: 'u', SPANNERCG_PG_PORT: '6000',
      SPANNERCG_PG_SSLMODE: 'disable', PGPASSWORD: 'pw', SPANNERCG_PG_REGISTRY_SCHEMA: 'my_reg',
    })!;
    expect(r.profile).toEqual({ host: 'h', port: 6000, database: 'd', user: 'u', sslmode: 'disable', sslRootCert: undefined, registrySchema: 'my_reg' });
    expect(r.password).toBe('pw');
    expect(() => resolvePgProfile({ SPANNERCG_PG_HOST: 'h' })).toThrow(/no database/);
    expect(() => resolvePgProfile({ SPANNERCG_PG_HOST: 'h', SPANNERCG_PG_DATABASE: 'd', SPANNERCG_PG_PORT: '99999' })).toThrow(/port/);
    expect(() => resolvePgProfile({ SPANNERCG_PG_URL: 'postgres://h/d', SPANNERCG_PG_REGISTRY_SCHEMA: 'Bad-Name' })).toThrow(/schema/);
  });

  it('config.json coordinates fill gaps but env wins', () => {
    const r = resolvePgProfile({ SPANNERCG_PG_USER: 'envuser' }, { host: 'cfg', database: 'cfgdb', user: 'cfguser', port: 5433, sslmode: 'disable' })!;
    expect(r.profile).toMatchObject({ host: 'cfg', database: 'cfgdb', user: 'envuser', port: 5433, sslmode: 'disable' });
  });

  it('identifier validation and quoting', () => {
    expect(isValidPgIdentifier('cg_repo1')).toBe(true);
    for (const bad of ['', 'Repo', '1abc', 'a-b', 'a"b', 'a b', 'x'.repeat(64), 'a;drop']) expect(isValidPgIdentifier(bad)).toBe(false);
    expect(quotePgIdent('cg_a')).toBe('"cg_a"');
    expect(() => quotePgIdent('a"; DROP SCHEMA x; --')).toThrow(PgConfigError);
    expect(() => assertPgIdentifier('Bad', 'schema')).toThrow(/schema/);
  });

  it('defaultPgSchemaId: plain ids stay readable, lossy or long ids get a hash and never collide', () => {
    expect(defaultPgSchemaId('okhttp')).toBe('cg_okhttp');
    const a = defaultPgSchemaId('square/okhttp');
    const b = defaultPgSchemaId('square-okhttp');
    expect(a).toMatch(/^cg_square_okhttp_[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    const long1 = defaultPgSchemaId('org/' + 'x'.repeat(100) + '1');
    const long2 = defaultPgSchemaId('org/' + 'x'.repeat(100) + '2');
    for (const id of [a, b, long1, long2]) { expect(id.length).toBeLessThanOrEqual(63); expect(isValidPgIdentifier(id)).toBe(true); }
    expect(long1).not.toBe(long2);
    expect(defaultPgSchemaId('///')).toMatch(/^cg_repo_[0-9a-f]{8}$/);
  });
});
