/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


import { afterEach, describe, expect, it } from 'vitest';
import { IAM_TOKEN_TTL_MS, __setRdsSignerFactoryForTests, createIamTokenProvider, resolveAwsRegion } from '../src/db/pg-iam';
import { parsePgWorkerProfile, resolvePgProfile, serializePgWorkerProfile, type PgConnectionProfile } from '../src/db/pg-config';
import { pgProbeRemedy, validatePgSetupFlags, runPostgresSetup, type PgSetupPrompter } from '../src/setup/postgres';

const prof: PgConnectionProfile = { host: 'db1.abc.us-west-2.rds.amazonaws.com', port: 5432, database: 'cg', user: 'iam_user', sslmode: 'require', registrySchema: 'r', auth: 'iam' };
afterEach(() => __setRdsSignerFactoryForTests(null));

describe('IAM token provider', () => {
  it('parses the region from an RDS host and prefers explicit values', () => {
    expect(resolveAwsRegion({ host: prof.host }, {})).toBe('us-west-2');
    expect(resolveAwsRegion({ host: 'db.cluster-x.eu-central-1.rds.amazonaws.com' }, {})).toBe('eu-central-1');
    expect(resolveAwsRegion({ host: prof.host, awsRegion: 'us-east-1' }, {})).toBe('us-east-1');
    expect(resolveAwsRegion({ host: prof.host }, { AWS_REGION: 'ap-south-1' })).toBe('ap-south-1');
    expect(() => resolveAwsRegion({ host: 'localhost' }, {})).toThrow(/region/i);
  });

  it('mints one token per TTL window, shares an in-flight request, and refreshes after the TTL', async () => {
    let calls = 0; let t = 1_000; const cfgs: unknown[] = [];
    __setRdsSignerFactoryForTests((cfg) => { cfgs.push(cfg); return { getAuthToken: async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return `tok${calls}`; } }; });
    const get = createIamTokenProvider(prof, () => t, {});
    const [a, b] = await Promise.all([get(), get()]);
    expect([a, b, calls]).toEqual(['tok1', 'tok1', 1]);
    t += IAM_TOKEN_TTL_MS - 1; expect(await get()).toBe('tok1');
    t += 2; expect(await get()).toBe('tok2');
    expect(cfgs[0]).toEqual({ hostname: prof.host, port: 5432, username: 'iam_user', region: 'us-west-2' });
  });

  it('a signer failure is explained and not cached', async () => {
    let fail = true;
    __setRdsSignerFactoryForTests(() => ({ getAuthToken: async () => { if (fail) throw new Error('no credentials'); return 'ok'; } }));
    const get = createIamTokenProvider(prof, Date.now, {});
    await expect(get()).rejects.toThrow(/rds-db:connect|AWS credentials/);
    fail = false; expect(await get()).toBe('ok');
  });

  it('a missing region is a configuration error', async () => {
    __setRdsSignerFactoryForTests(() => ({ getAuthToken: async () => 'x' }));
    await expect(createIamTokenProvider({ ...prof, host: 'localhost' }, Date.now, {})()).rejects.toThrow(/region/i);
  });
});

describe('IAM selection and serialization', () => {
  it('SPANNERCG_PG_AUTH=iam sets auth, drops any password, requires SSL', () => {
    const r = resolvePgProfile({ SPANNERCG_PG_HOST: prof.host, SPANNERCG_PG_DATABASE: 'cg', SPANNERCG_PG_AUTH: 'iam', SPANNERCG_PG_PASSWORD: 'p', SPANNERCG_PG_AWS_REGION: 'us-west-2' });
    expect(r?.profile).toMatchObject({ auth: 'iam', awsRegion: 'us-west-2' });
    expect(r?.password).toBeUndefined();
    expect(() => resolvePgProfile({ SPANNERCG_PG_HOST: 'h', SPANNERCG_PG_DATABASE: 'd', SPANNERCG_PG_AUTH: 'iam', SPANNERCG_PG_SSLMODE: 'disable' })).toThrow(/requires SSL/);
    expect(() => resolvePgProfile({ SPANNERCG_PG_HOST: 'h', SPANNERCG_PG_DATABASE: 'd', SPANNERCG_PG_AUTH: 'kerberos' })).toThrow(/unsupported auth/);
    expect(resolvePgProfile({ SPANNERCG_PG_HOST: 'h', SPANNERCG_PG_DATABASE: 'd' })?.profile.auth).toBeUndefined();
  });
  it('workers receive auth and region, still no secret', () => {
    const raw = serializePgWorkerProfile(prof);
    expect(parsePgWorkerProfile(raw)).toMatchObject({ auth: 'iam' });
    expect(raw).not.toMatch(/password|token/i);
    expect(parsePgWorkerProfile(serializePgWorkerProfile({ ...prof, auth: undefined })).auth).toBeUndefined();
  });
});

describe('IAM in setup/connect', () => {
  it('flag validation', () => {
    expect(validatePgSetupFlags({ backend: 'postgres', pgAuth: 'iam' })).toEqual({ ok: true, engaged: true });
    expect(validatePgSetupFlags({ backend: 'postgres', pgAuth: 'iam', pgSslmode: 'disable' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', pgAuth: 'sso' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', pgAwsRegion: 'us-east-1' })).toMatchObject({ ok: false });
    expect(validatePgSetupFlags({ backend: 'postgres', pgAuth: 'iam', pgAwsRegion: 'us-east-1' })).toEqual({ ok: true, engaged: true });
  });

  it('connect with --pg-auth iam uses no password, saves auth+region, and never asks for a password', async () => {
    const log: string[] = []; let seenPw: string | undefined = 'unset'; const written: unknown[] = [];
    const p: PgSetupPrompter = { intro: () => undefined, outro: () => undefined, info: (m) => log.push(m), error: (m) => log.push(m),
      text: async () => '', confirm: async () => false, task: async (_s, w) => w() };
    const r = await runPostgresSetup({
      mode: 'connect', prompt: p, readConfig: () => ({}), writePostgres: (pg) => { written.push(pg); return '/c'; },
      env: { SPANNERCG_PG_PASSWORD: 'should-be-ignored' }, nonInteractive: true,
      flags: { backend: 'postgres', pgHost: prof.host, pgDatabase: 'cg', pgUser: 'iam_user', pgAuth: 'iam', pgAwsRegion: 'us-west-2' },
      preflight: async (_p, pw) => { seenPw = pw; return { checked: true, ok: true, canCreateSchema: true, schemaExists: true, hasGraph: false }; },
      probe: async () => ({ ok: true, repoCount: 0 }),
    });
    expect(r.status).toBe('complete');
    expect(seenPw).toBeUndefined();
    expect(written[0]).toMatchObject({ auth: 'iam', awsRegion: 'us-west-2' });
    expect(log.join('\n')).toContain('IAM database authentication');
    expect(log.join('\n')).not.toContain('should-be-ignored');
  });

  it('an IAM login failure points at AWS credentials, not SPANNERCG_PG_PASSWORD', () => {
    const m = pgProbeRemedy({ ok: false, code: 'UNAUTHENTICATED', message: '' }, prof);
    expect(m).toMatch(/rds-db:connect/);
    expect(m).not.toContain('SPANNERCG_PG_PASSWORD');
  });
});
