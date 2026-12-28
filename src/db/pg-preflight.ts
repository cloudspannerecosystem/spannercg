/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * PostgreSQL preflight: one cheap round of checks before a push or an attach, so a
 * wrong password, an old server, a missing privilege or an unreachable host
 * surfaces as one actionable line instead of a mid-push stack trace. The analogue
 * of spanner-preflight.ts; never throws.
 */

import { formatPgLabel, quotePgIdent, pgPasswordFromEnv, type PgConnectionProfile } from './pg-config';
import { PgPool, PgBackendError } from './postgres-client';

/** The oldest PostgreSQL major the backend supports (CYCLE, MERGE-free upserts, SET LOCAL semantics). */
export const PG_MIN_MAJOR = 15;

export interface PgPreflightResult {
  /** Network checks ran (false when skipped via env). */
  checked: boolean;
  ok: boolean;
  serverVersion?: string;
  /** The role may CREATE SCHEMA in the database (needed by a first push). */
  canCreateSchema: boolean;
  schemaExists: boolean;
  /** The graph schema carries a SpannerCG graph (schema stamp present). */
  hasGraph: boolean;
  /** Actionable guidance when !ok. */
  error?: string;
}

/** One-line, actionable text for a connection/auth failure; null if it is not one. */
export function pgConnectionHint(err: unknown, profile: PgConnectionProfile): string | null {
  const e = err as { sqlstate?: string; message?: string; connection?: boolean };
  const label = formatPgLabel(profile);
  // PgBouncer (and SCRAM clients) report a bad password as 08P01 "SASL authentication failed",
  // which would otherwise read as a connection failure; classify authentication first.
  const authFailed = e?.sqlstate === '28P01' || e?.sqlstate === '28000'
    || /authentication failed|password authentication|SASL/i.test(e?.message ?? '');
  switch (authFailed ? '28P01' : e?.sqlstate) {
    case '28P01':
      return `PostgreSQL rejected the login for ${label}. Check SPANNERCG_PG_PASSWORD (or PGPASSWORD) and the user name.`;
    case '3D000':
      return `PostgreSQL database "${profile.database}" does not exist on ${label}. Create it, or fix SPANNERCG_PG_DATABASE.`;
    case '57P03':
      return `PostgreSQL at ${label} is starting up or shutting down. Retry in a moment.`;
    default:
  }
  if (e?.connection || /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|timeout/i.test(e?.message ?? '')) {
    return `Cannot reach PostgreSQL at ${label}. Check the host, the port, the network/firewall, and sslmode (managed services usually require SSL).`;
  }
  if (/SSL|certificate|self.signed/i.test(e?.message ?? '')) {
    return `TLS to ${label} failed. Use SPANNERCG_PG_SSLMODE=verify-full with SPANNERCG_PG_SSL_CA set to the provider's CA bundle (or sslmode=disable for a local test server).`;
  }
  return null;
}

/**
 * Check connectivity, server version (>= 15), CREATE-schema privilege and
 * whether `schema` already carries a graph.
 */
export async function preflightPostgres(
  profile: PgConnectionProfile,
  schema: string,
  opts: { password?: string } = {},
): Promise<PgPreflightResult> {
  const out: PgPreflightResult = { checked: true, ok: false, canCreateSchema: false, schemaExists: false, hasGraph: false };
  if (process.env.SPANNERCG_SKIP_PG_PREFLIGHT === '1') return { ...out, checked: false, ok: true };

  const password = opts.password ?? pgPasswordFromEnv();
  let pool: PgPool | null = null;
  try {
    pool = new PgPool(profile, { password, max: 1 });
    const v = await pool.query<{ v: string; vn: string }>(`SELECT current_setting('server_version') AS v, current_setting('server_version_num') AS vn`);
    const row = v.rows[0]!;
    out.serverVersion = row.v;
    const major = Math.floor(Number(row.vn) / 10000);
    if (!(major >= PG_MIN_MAJOR)) {
      out.error = `PostgreSQL ${row.v} at ${formatPgLabel(profile)} is too old: SpannerCG needs PostgreSQL ${PG_MIN_MAJOR} or newer.`;
      return out;
    }
    const p = await pool.query<{ c: boolean; e: boolean }>(
      `SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS c,
              EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS e`, [schema],
    );
    out.canCreateSchema = p.rows[0]!.c;
    out.schemaExists = p.rows[0]!.e;
    if (out.schemaExists) {
      try {
        const m = await pool.query(`SELECT 1 FROM ${quotePgIdent(schema)}.project_metadata WHERE key = 'schema_version'`);
        out.hasGraph = m.rows.length > 0;
      } catch {
        out.hasGraph = false; // schema exists but has no graph tables (or no read grant)
      }
    }
    out.ok = true;
    return out;
  } catch (err) {
    const hint = pgConnectionHint(err, profile);
    const msg = err instanceof PgBackendError || err instanceof Error ? err.message : String(err);
    out.error = hint ?? `PostgreSQL preflight failed for ${formatPgLabel(profile)}: ${msg}`;
    return out;
  } finally {
    await pool?.end().catch(() => undefined);
  }
}
