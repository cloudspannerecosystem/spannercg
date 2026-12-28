/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Roles and grants on a real server. The administrator flow creates cg_reader / cg_writer and
 * grants them on the registry and every existing graph; real LOGIN roles that are members then
 * prove the contract: a reader can do everything serve/status/attach do and nothing else, a writer
 * can onboard a new repo and the reader sees it with no further grant, a second writer can keep
 * writing to a graph the first one created, and a non-administrator gets a typed permission error.
 *
 * Logins other than the admin cannot authenticate through the test PgBouncer (it only knows the
 * admin user), so this suite connects to `SPANNERCG_PG_TEST_DIRECT_URL` (CI sets it for the
 * pgbouncer leg) and falls back to `SPANNERCG_PG_TEST_URL`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { PostgresStore } from '../src/db/postgres-store';
import { PostgresRegistryStore } from '../src/registry/postgres-registry-store';
import { PgPool } from '../src/db/postgres-client';
import { parsePgUrl, quotePgIdent, type PgConnectionProfile } from '../src/db/pg-config';
import { ensurePgRoles, listPgGraphSchemas, pgMembershipSql, PG_READER_ROLE, PG_WRITER_ROLE } from '../src/db/pg-roles';
import { describePg, requirePg, uniqueSchema } from './helpers/pg-test-env';
import type { Node } from '../src/types';

const URL_ = process.env.SPANNERCG_PG_TEST_DIRECT_URL?.trim() || process.env.SPANNERCG_PG_TEST_URL?.trim() || '';
const mkNode = (id: string, file: string): Node => ({
  id, kind: 'function', name: id, qualifiedName: `${file}::${id}`, filePath: file, language: 'typescript',
  startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, updatedAt: 1,
} as Node);
const bundle = (file: string, nodes: Node[]) => ({
  file: { path: file, contentHash: `h-${file}`, language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: nodes.length } as never,
  nodes, edges: [], refs: [] as never[],
});

describePg('roles and grants on PostgreSQL', () => {
  const tag = randomBytes(4).toString('hex');
  const regSchema = uniqueSchema('cgr');
  const graphA = uniqueSchema('cgg');
  const graphB = uniqueSchema('cgg');
  const logins = { reader: `cgt_r_${tag}`, writer1: `cgt_w1_${tag}`, writer2: `cgt_w2_${tag}`, nobody: `cgt_n_${tag}` };
  const pw = `pw-${tag}`;
  let admin: PgPool;
  let base: PgConnectionProfile;
  let adminPassword: string | undefined;
  const as = (user: string): { profile: PgConnectionProfile; password: string } => ({ profile: { ...base, user, registrySchema: regSchema }, password: pw });

  beforeAll(async () => {
    await requirePg();
    const parsed = parsePgUrl(URL_);
    base = parsed.profile;
    adminPassword = parsed.password;
    admin = new PgPool({ ...base, registrySchema: regSchema }, { password: adminPassword, max: 2 });
    // A registry and one graph exist BEFORE the roles do.
    await (await PostgresRegistryStore.openOrCreate({ ...base, registrySchema: regSchema }, { password: adminPassword })).close();
    await (await PostgresStore.create({ engine: 'postgres', conn: base, schema: graphA }, { password: adminPassword })).close();
  });

  afterAll(async () => {
    for (const s of [graphA, graphB]) await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(s)} CASCADE`).catch(() => undefined);
    await admin.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(regSchema)} CASCADE`).catch(() => undefined);
    for (const u of Object.values(logins)) await admin.query(`DROP ROLE IF EXISTS ${quotePgIdent(u)}`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('creates both roles, grants the registry and every existing graph, and is idempotent', async () => {
    const first = await ensurePgRoles(admin, { registrySchema: regSchema });
    expect(first.registryGranted).toBe(true);
    expect(first.graphSchemasGranted).toContain(graphA);
    expect(first.graphSchemasGranted).not.toContain(regSchema);
    const second = await ensurePgRoles(admin, { registrySchema: regSchema });
    expect(second.rolesCreated).toEqual([]);
    expect(second.registryGranted).toBe(true);
    expect(await listPgGraphSchemas(admin)).toContain(graphA);

    for (const [u, role] of [[logins.reader, PG_READER_ROLE], [logins.writer1, PG_WRITER_ROLE], [logins.writer2, PG_WRITER_ROLE]] as const) {
      await admin.query(`CREATE ROLE ${quotePgIdent(u)} LOGIN PASSWORD '${pw}'`);
      await admin.query(pgMembershipSql(u, role === PG_READER_ROLE ? 'reader' : 'writer'));
    }
    await admin.query(`CREATE ROLE ${quotePgIdent(logins.nobody)} LOGIN PASSWORD '${pw}'`);
    expect(pgMembershipSql('alice', 'writer')).toBe('GRANT "cg_writer" TO "alice";');
  });

  it('a reader can read the registry and a graph and can change nothing', async () => {
    // Seed through a writer so there is something to read.
    const w = as(logins.writer1);
    const gw = await PostgresStore.openOrCreate({ engine: 'postgres', conn: w.profile, schema: graphA }, { password: w.password });
    await gw.storeFileBundles([bundle('a.ts', [mkNode('alpha', 'a.ts'), mkNode('beta', 'a.ts')])]);
    const rw = await PostgresRegistryStore.openOrCreate(w.profile, { password: w.password });
    await rw.ensureRepo('repo-a', { graphDatabase: graphA });
    await gw.close(); await rw.close();

    const r = as(logins.reader);
    const gr = PostgresStore.open({ engine: 'postgres', conn: r.profile, schema: graphA }, { password: r.password });
    const rr = PostgresRegistryStore.open(r.profile, { password: r.password });
    try {
      expect((await gr.getNodeById('alpha'))?.name).toBe('alpha');
      expect((await gr.getStats()).nodeCount).toBe(2);
      expect((await gr.searchNodes('alph', { limit: 5 })).map((x) => x.node.id)).toContain('alpha');
      expect((await rr.listRepos()).map((x) => x.repo_id)).toContain('repo-a');
      await expect(gr.storeFileBundles([bundle('b.ts', [mkNode('gamma', 'b.ts')])])).rejects.toMatchObject({ sqlstate: '42501' });
      await expect(gr.deleteFiles(['a.ts'])).rejects.toMatchObject({ sqlstate: '42501' });
      await expect(rr.ensureRepo('repo-x', { graphDatabase: 'x' })).rejects.toMatchObject({ sqlstate: '42501' });
      await expect(PostgresStore.create({ engine: 'postgres', conn: r.profile, schema: uniqueSchema('cgg') }, { password: r.password }))
        .rejects.toMatchObject({ sqlstate: '42501' });
    } finally {
      await gr.close(); await rr.close();
    }
  });

  it('a login with neither role cannot read the graph', async () => {
    const n = as(logins.nobody);
    const g = PostgresStore.open({ engine: 'postgres', conn: n.profile, schema: graphA }, { password: n.password });
    try {
      await expect(g.getNodeById('alpha')).rejects.toMatchObject({ sqlstate: '42501' });
    } finally { await g.close(); }
  });

  it('a graph a writer creates is readable by readers at once, and another writer can keep writing to it', async () => {
    const w1 = as(logins.writer1);
    const g1 = await PostgresStore.create({ engine: 'postgres', conn: w1.profile, schema: graphB }, { password: w1.password });
    await g1.storeFileBundles([bundle('c.ts', [mkNode('delta', 'c.ts')])]);
    await g1.close();

    const r = as(logins.reader);
    const gr = PostgresStore.open({ engine: 'postgres', conn: r.profile, schema: graphB }, { password: r.password });
    try {
      expect((await gr.getNodeById('delta'))?.id).toBe('delta');
    } finally { await gr.close(); }

    const w2 = as(logins.writer2);
    const g2 = await PostgresStore.openOrCreate({ engine: 'postgres', conn: w2.profile, schema: graphB }, { password: w2.password });
    try {
      await g2.storeFileBundles([bundle('d.ts', [mkNode('epsilon', 'd.ts')])]);
      await g2.deleteFiles(['c.ts']);
      expect((await g2.getAllFilePaths()).sort()).toEqual(['d.ts']);
    } finally { await g2.close(); }

    const owner = await admin.query<{ o: string }>(`SELECT pg_get_userbyid(nspowner) AS o FROM pg_namespace WHERE nspname = $1`, [graphB]);
    expect(owner.rows[0]!.o).toBe(PG_WRITER_ROLE);
  });

  it('a login without CREATEROLE gets a typed permission error, not a half-applied grant', async () => {
    const n = as(logins.nobody);
    const pool = new PgPool(n.profile, { password: n.password, max: 1 });
    try {
      await expect(ensurePgRoles(pool, { registrySchema: regSchema, roles: { reader: `cgt_x_${tag}`, writer: `cgt_y_${tag}` } }))
        .rejects.toMatchObject({ sqlstate: '42501' });
      const left = await admin.query(`SELECT 1 FROM pg_roles WHERE rolname = ANY($1::text[])`, [[`cgt_x_${tag}`, `cgt_y_${tag}`]]);
      expect(left.rows).toHaveLength(0);
    } finally { await pool.end(); }
  });
});
