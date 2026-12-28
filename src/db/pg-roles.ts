/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Database roles for the PostgreSQL backend.
 *
 * Two NOLOGIN group roles carry every privilege; people and services get LOGIN roles that are
 * MEMBERS of them (`GRANT cg_reader TO alice`), so a leaver or a rotated service credential is one
 * `DROP ROLE` and no grants are ever scattered across schemas.
 *
 *   cg_reader  CONNECT, USAGE + SELECT on the registry schema and on every graph schema.
 *              Everything `serve`, `status` and attach do. It can create and change nothing.
 *   cg_writer  Member of cg_reader, plus INSERT/UPDATE/DELETE on the registry and graph schemas,
 *              CREATE on the database (one schema per repo), and ownership of what it creates, so
 *              any member can later add indexes to, or drop, a graph another member created.
 *
 * Roles are created by an administrator (`spannercg setup --backend postgres --create-roles`).
 * New graph schemas are granted to the roles automatically when a writer creates them, if the
 * roles exist, so a reader never needs a DBA to see a newly onboarded repo.
 */

import { assertPgIdentifier, quotePgIdent } from './pg-config';
import type { PgPool } from './postgres-client';

export const PG_READER_ROLE = 'cg_reader';
export const PG_WRITER_ROLE = 'cg_writer';

export interface PgRoleNames { reader: string; writer: string }
const DEFAULT_ROLES: PgRoleNames = { reader: PG_READER_ROLE, writer: PG_WRITER_ROLE };

export interface EnsurePgRolesReport {
  rolesCreated: string[];
  registryGranted: boolean;
  graphSchemasGranted: string[];
  ownershipTransferred: boolean;
}

async function roleExists(pool: PgPool, role: string): Promise<boolean> {
  return (await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).rows.length > 0;
}

async function createRoleIfMissing(pool: PgPool, role: string): Promise<boolean> {
  if (await roleExists(pool, role)) return false;
  try {
    await pool.withTxn(async (c) => { await c.query(`CREATE ROLE ${quotePgIdent(role)} NOLOGIN`); });
    return true;
  } catch (err) {
    if ((err as { sqlstate?: string }).sqlstate === '42710') return false; // lost a race with another admin
    throw err;
  }
}

/** Every schema that holds a graph: it has `nodes`, `edges` and `project_metadata` tables. */
export async function listPgGraphSchemas(pool: PgPool): Promise<string[]> {
  const r = await pool.query<{ nspname: string }>(
    `SELECT n.nspname FROM pg_namespace n
      WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        AND (SELECT count(*) FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind = 'r'
               AND c.relname IN ('nodes', 'edges', 'project_metadata')) = 3
      ORDER BY 1`);
  return r.rows.map((x) => x.nspname);
}

async function grantSchema(pool: PgPool, schema: string, kind: 'registry' | 'graph', roles: PgRoleNames): Promise<void> {
  assertPgIdentifier(schema, 'schema');
  const s = quotePgIdent(schema);
  const rd = quotePgIdent(roles.reader);
  const wr = quotePgIdent(roles.writer);
  await pool.withTxn(async (c) => {
    await c.query(`GRANT USAGE ON SCHEMA ${s} TO ${rd}, ${wr}`);
    await c.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO ${rd}`);
    await c.query(`GRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${s} TO ${wr}`);
    void kind;
  });
}

/** Give cg_writer ownership of a schema and its tables, when this session may (member of cg_writer,
 *  or a superuser). Returns false when it may not; ownership is a convenience, never a requirement. */
async function transferOwnership(pool: PgPool, schema: string, writer: string): Promise<boolean> {
  const may = await pool.query<{ ok: boolean }>(
    `SELECT pg_has_role(current_user, $1, 'MEMBER') OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS ok`, [writer]);
  if (!may.rows[0]?.ok) return false;
  const s = quotePgIdent(schema);
  const w = quotePgIdent(writer);
  try {
    await pool.withTxn(async (c) => {
      await c.query(`ALTER SCHEMA ${s} OWNER TO ${w}`);
      const t = await c.query<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname = $1`, [schema]);
      for (const row of t.rows) await c.query(`ALTER TABLE ${s}.${quotePgIdent(row.tablename)} OWNER TO ${w}`);
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Administrator flow: create the roles (if missing) and grant them on the registry schema, on every
 * graph schema that already exists, and on the database. Idempotent. Needs CREATEROLE (or
 * `rds_superuser` on RDS/Aurora) the first time; later runs only need to own or administer the schemas.
 */
export async function ensurePgRoles(
  pool: PgPool, opts: { registrySchema: string; roles?: Partial<PgRoleNames> }
): Promise<EnsurePgRolesReport> {
  const roles: PgRoleNames = { ...DEFAULT_ROLES, ...opts.roles };
  assertPgIdentifier(roles.reader, 'reader role');
  assertPgIdentifier(roles.writer, 'writer role');
  const report: EnsurePgRolesReport = { rolesCreated: [], registryGranted: false, graphSchemasGranted: [], ownershipTransferred: true };
  for (const r of [roles.reader, roles.writer]) if (await createRoleIfMissing(pool, r)) report.rolesCreated.push(r);
  await pool.withTxn(async (c) => {
    const rd = quotePgIdent(roles.reader);
    const wr = quotePgIdent(roles.writer);
    const db = (await c.query<{ d: string }>(`SELECT quote_ident(current_database()) AS d`)).rows[0]!.d;
    await c.query(`GRANT CONNECT ON DATABASE ${db} TO ${rd}, ${wr}`);
    await c.query(`GRANT CREATE ON DATABASE ${db} TO ${wr}`);
    // Membership is idempotent in every supported version (a repeated GRANT is a notice).
    await c.query(`GRANT ${rd} TO ${wr}`);
  });
  const regExists = (await pool.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [opts.registrySchema])).rows.length > 0;
  if (regExists) {
    await grantSchema(pool, opts.registrySchema, 'registry', roles);
    report.registryGranted = true;
    if (!(await transferOwnership(pool, opts.registrySchema, roles.writer))) report.ownershipTransferred = false;
  }
  for (const schema of await listPgGraphSchemas(pool)) {
    await grantSchema(pool, schema, 'graph', roles);
    report.graphSchemasGranted.push(schema);
    if (!(await transferOwnership(pool, schema, roles.writer))) report.ownershipTransferred = false;
  }
  return report;
}

/**
 * Writer flow, called after a graph or registry schema is created: if the roles exist, grant them
 * on the new schema and hand it to cg_writer. Best effort and silent: with no roles (a single-user
 * setup) it does nothing, and a failure never fails the create.
 */
export async function grantPgSchemaToRoles(
  pool: PgPool, schema: string, kind: 'registry' | 'graph', roles: Partial<PgRoleNames> = {}
): Promise<boolean> {
  const names: PgRoleNames = { ...DEFAULT_ROLES, ...roles };
  try {
    const have = await pool.query<{ rolname: string }>(`SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])`, [[names.reader, names.writer]]);
    if (have.rows.length < 2) return false;
    await grantSchema(pool, schema, kind, names);
    await transferOwnership(pool, schema, names.writer);
    return true;
  } catch {
    return false;
  }
}

/** The statements an administrator runs to give a person or service a role (shown by `setup`). */
export function pgMembershipSql(login: string, kind: 'reader' | 'writer', roles: Partial<PgRoleNames> = {}): string {
  const names: PgRoleNames = { ...DEFAULT_ROLES, ...roles };
  return `GRANT ${quotePgIdent(names[kind])} TO ${quotePgIdent(login)};`;
}
