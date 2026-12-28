/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * PostgreSQL connection coordinates and engine selection.
 *
 * Coordinates only — a password is NEVER part of a profile that can be
 * serialized (config.json, worker env payloads, labels, logs). It is read at
 * connect time from PGPASSWORD / SPANNERCG_PG_PASSWORD, or from the URL's
 * userinfo for a one-off env-supplied URL, and is stripped by `redactPgUrl`.
 *
 * Backend selection is additive: nothing here changes how a Spanner-only
 * environment resolves.
 */

import { createHash } from 'crypto';
import { readGlobalConfig } from '../setup/global-config';

export type PgSslMode = 'disable' | 'require' | 'verify-full';

export interface PgConnectionProfile {
  host: string;
  port: number;
  database: string;
  user: string;
  sslmode: PgSslMode;
  /** Path to a CA bundle (PEM) for verify-full / require. */
  sslRootCert?: string;
  /** Schema that holds the registry tables. */
  registrySchema: string;
  /** `iam`: the password is an RDS/Aurora IAM token minted at connect time (see pg-iam.ts). Default: a password. */
  auth?: 'password' | 'iam';
  /** AWS region for IAM token signing (else AWS_REGION, else parsed from an RDS host name). */
  awsRegion?: string;
}

/** Graph backend config for PostgreSQL: a profile plus the repo's graph schema. */
export interface PostgresBackendConfig {
  engine: 'postgres';
  conn: PgConnectionProfile;
  /** The repo's graph schema (stored in `repos.graph_database`). */
  schema: string;
}

/** Registry coordinates plus repo identity for the PostgreSQL write path (the analogue of
 *  `RegistryBackendConfig`). The password rides separately, never inside a serialized profile. */
export interface PgRegistryBackendConfig {
  engine: 'postgres';
  conn: PgConnectionProfile;
  password?: string;
  repoId: string;
}

export function isPgRegistryTarget(cfg: unknown): cfg is PgRegistryBackendConfig {
  return typeof cfg === 'object' && cfg !== null
    && (cfg as { engine?: unknown }).engine === 'postgres' && typeof (cfg as { repoId?: unknown }).repoId === 'string';
}

/** Discriminates a PostgreSQL graph config from a Spanner one (Spanner configs carry no `engine`). */
export function isPostgresBackendConfig(cfg: unknown): cfg is PostgresBackendConfig {
  return typeof cfg === 'object' && cfg !== null
    && (cfg as { engine?: unknown }).engine === 'postgres' && typeof (cfg as { schema?: unknown }).schema === 'string';
}

export const PG_DEFAULT_PORT = 5432;
export const PG_DEFAULT_REGISTRY_SCHEMA = 'codegraph_registry';

export class PgConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PgConfigError';
  }
}

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** A valid, unquoted-safe PostgreSQL identifier (lowercase, <= 63 bytes). */
export function isValidPgIdentifier(s: string): boolean {
  return IDENT_RE.test(s);
}

export function assertPgIdentifier(s: string, what = 'identifier'): string {
  if (!isValidPgIdentifier(s)) {
    throw new PgConfigError(`invalid PostgreSQL ${what} '${s}': must match ${IDENT_RE.source}`);
  }
  return s;
}

/** Double-quote an identifier after validating it. */
export function quotePgIdent(s: string): string {
  return `"${assertPgIdentifier(s)}"`;
}

/** The password from the environment (never from config.json). */
/** The password from the environment: the explicit variables win, then the one embedded in
 *  `SPANNERCG_PG_URL` (the same precedence `resolvePgProfile` uses), so every opener agrees. */
export function pgPasswordFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.SPANNERCG_PG_PASSWORD ?? env.PGPASSWORD;
  if (explicit !== undefined) return explicit;
  const url = env.SPANNERCG_PG_URL?.trim();
  if (!url) return undefined;
  try { return parsePgUrl(url).password; } catch { return undefined; }
}

/**
 * The PostgreSQL block of this machine's config (`spannercg setup --backend postgres`), or
 * nothing. Read only for the real process environment or an environment that names a config
 * home (`XDG_CONFIG_HOME` / `APPDATA`), so a synthetic `{}` environment (a unit test) never
 * picks up whatever the developer's own machine is configured for.
 */
function machinePg(env: NodeJS.ProcessEnv): { engine?: string; profile?: Partial<PgConnectionProfile> } {
  if (env !== process.env && !env.XDG_CONFIG_HOME && !env.APPDATA) return {};
  const c = readGlobalConfig(env);
  if (c.engine !== 'postgres') return {};
  const p = c.postgres;
  return {
    engine: 'postgres',
    ...(p ? { profile: { host: p.host, database: p.database, port: p.port, user: p.user, sslmode: p.sslmode, sslRootCert: p.sslRootCert, registrySchema: p.registrySchema, auth: p.auth, awsRegion: p.awsRegion } } : {}),
  };
}

/**
 * Is PostgreSQL the engine? Environment first, then this machine's config.
 *  1. `SPANNERCG_BACKEND` says so explicitly (postgres/postgresql/pg, anything else means no).
 *  2. `SPANNERCG_PG_URL` / `SPANNERCG_PG_HOST` are set.
 *  3. Spanner variables are set (an explicit Spanner choice in the environment beats the file).
 *  4. The machine config says `engine: "postgres"`.
 */
export function isPgSelected(env: NodeJS.ProcessEnv = process.env, configEngine?: string): boolean {
  const b = env.SPANNERCG_BACKEND?.trim().toLowerCase();
  if (b) return b === 'postgres' || b === 'postgresql' || b === 'pg';
  if (env.SPANNERCG_PG_URL?.trim() || env.SPANNERCG_PG_HOST?.trim()) return true;
  if (configEngine !== undefined) return configEngine === 'postgres';
  if (env.SPANNERCG_SPANNER_BACKEND?.trim() || env.SPANNERCG_SPANNER_INSTANCE?.trim()
    || env.SPANNERCG_SPANNER_PROJECT?.trim() || env.SPANNERCG_SPANNER_ENDPOINT?.trim()) return false;
  return machinePg(env).engine === 'postgres';
}

export function parsePgAuth(raw: string | undefined): 'password' | 'iam' | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === 'password' || v === 'iam') return v;
  throw new PgConfigError(`unsupported auth '${raw}': use password or iam`);
}

function parseSslMode(raw: string | undefined): PgSslMode {
  const v = (raw ?? 'require').trim().toLowerCase();
  if (v === 'disable' || v === 'require' || v === 'verify-full') return v;
  if (v === 'verify-ca') return 'verify-full';
  if (v === 'prefer' || v === 'allow') return 'require';
  throw new PgConfigError(`unsupported sslmode '${raw}': use disable, require or verify-full`);
}

/** Parse a postgres:// URL into coordinates + the optional password it carried. */
export function parsePgUrl(url: string): { profile: PgConnectionProfile; password?: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new PgConfigError('invalid PostgreSQL URL (expected postgres://user@host:port/database)');
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new PgConfigError(`unsupported URL scheme '${u.protocol}' (expected postgres://)`);
  }
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!u.hostname) throw new PgConfigError('PostgreSQL URL has no host');
  if (!database) throw new PgConfigError('PostgreSQL URL has no database');
  const q = u.searchParams;
  return {
    profile: {
      host: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port ? Number(u.port) : PG_DEFAULT_PORT,
      database,
      user: decodeURIComponent(u.username) || 'postgres',
      sslmode: parseSslMode(q.get('sslmode') ?? undefined),
      sslRootCert: q.get('sslrootcert') ?? undefined,
      registrySchema: PG_DEFAULT_REGISTRY_SCHEMA,
    },
    password: u.password ? decodeURIComponent(u.password) : undefined,
  };
}

/** The URL with any password replaced — safe for logs and error text. */
export function redactPgUrl(url: string): string {
  return url.replace(/(postgres(?:ql)?:\/\/[^:/@\s]*):[^@\s]*@/gi, '$1:***@');
}

/** Replace a known secret wherever it appears in text. */
export function redactSecret(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('***') : text;
}

/** Human label, never containing a password. */
export function formatPgLabel(p: PgConnectionProfile): string {
  return `postgres ${p.user}@${p.host}:${p.port}/${p.database}`;
}

/**
 * Resolve the profile from the environment. Returns null when no PostgreSQL
 * coordinates are present. `fromConfig` supplies defaults from config.json's
 * `postgres` block (coordinates only).
 */
export function resolvePgProfile(
  env: NodeJS.ProcessEnv = process.env,
  fromConfig?: Partial<PgConnectionProfile>
): { profile: PgConnectionProfile; password?: string } | null {
  fromConfig = fromConfig ?? machinePg(env).profile;
  const registrySchema = env.SPANNERCG_PG_REGISTRY_SCHEMA?.trim()
    || fromConfig?.registrySchema || PG_DEFAULT_REGISTRY_SCHEMA;
  const envPassword = env.SPANNERCG_PG_PASSWORD ?? env.PGPASSWORD;
  let out: { profile: PgConnectionProfile; password?: string } | null = null;

  const url = env.SPANNERCG_PG_URL?.trim();
  if (url) {
    const parsed = parsePgUrl(url);
    out = { profile: { ...parsed.profile, registrySchema }, password: envPassword ?? parsed.password };
  } else {
    const host = env.SPANNERCG_PG_HOST?.trim() || fromConfig?.host;
    if (!host) return null;
    const database = env.SPANNERCG_PG_DATABASE?.trim() || fromConfig?.database;
    if (!database) throw new PgConfigError('PostgreSQL host is set but no database (SPANNERCG_PG_DATABASE)');
    out = {
      profile: {
        host,
        port: Number(env.SPANNERCG_PG_PORT ?? fromConfig?.port ?? PG_DEFAULT_PORT),
        database,
        user: env.SPANNERCG_PG_USER?.trim() || fromConfig?.user || 'postgres',
        sslmode: parseSslMode(env.SPANNERCG_PG_SSLMODE ?? fromConfig?.sslmode),
        sslRootCert: env.SPANNERCG_PG_SSL_CA?.trim() || fromConfig?.sslRootCert,
        registrySchema,
      },
      password: envPassword,
    };
  }
  if (!Number.isInteger(out.profile.port) || out.profile.port < 1 || out.profile.port > 65535) {
    throw new PgConfigError(`invalid PostgreSQL port '${out.profile.port}'`);
  }
  assertPgIdentifier(out.profile.registrySchema, 'registry schema');
  const auth = parsePgAuth(env.SPANNERCG_PG_AUTH) ?? fromConfig?.auth;
  if (auth === 'iam') {
    if (out.profile.sslmode === 'disable') throw new PgConfigError('IAM authentication requires SSL: use sslmode require or verify-full');
    const awsRegion = env.SPANNERCG_PG_AWS_REGION?.trim() || fromConfig?.awsRegion;
    out = { profile: { ...out.profile, auth: 'iam', ...(awsRegion ? { awsRegion } : {}) }, password: undefined };
  }
  return out;
}

/**
 * Default graph schema id for a repo: `cg_` + the repo id when it is already a
 * plain [a-z0-9_] name that fits. Anything else (other characters, upper case,
 * or over the 63-byte identifier limit) is slugged and gets `_` + 8 hex chars of
 * sha256(repoId), so two distinct repo ids can never silently share a schema.
 */
export function defaultPgSchemaId(repoId: string): string {
  if (/^[a-z0-9_]+$/.test(repoId) && 3 + repoId.length <= 63) return `cg_${repoId}`;
  const slug = repoId.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'repo';
  const hash = createHash('sha256').update(repoId).digest('hex').slice(0, 8);
  return `cg_${slug}`.slice(0, 63 - 9) + `_${hash}`;
}

/** Serialize a connection profile for a forked push worker. Never carries a password: the
 *  child inherits `SPANNERCG_PG_PASSWORD` / `PGPASSWORD` / `SPANNERCG_PG_URL` from its environment. */
export function serializePgWorkerProfile(profile: PgConnectionProfile): string {
  const { host, port, database, user, sslmode, sslRootCert, registrySchema, auth, awsRegion } = profile;
  return JSON.stringify({ host, port, database, user, sslmode, sslRootCert, registrySchema, auth, awsRegion });
}

/** Parse and validate `SPANNERCG_PUSHW_PROFILE` in a forked PostgreSQL push worker. */
export function parsePgWorkerProfile(raw: string | undefined): PgConnectionProfile {
  if (!raw || !raw.trim()) throw new PgConfigError('Missing SPANNERCG_PUSHW_PROFILE in push worker environment.');
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected a JSON object');
    o = parsed as Record<string, unknown>;
  } catch (err) {
    throw new PgConfigError(`Malformed SPANNERCG_PUSHW_PROFILE: ${err instanceof Error ? err.message : String(err)}`);
  }
  const str = (k: string): string => {
    const v = o[k];
    if (typeof v !== 'string' || !v) throw new PgConfigError(`Invalid ${k} in SPANNERCG_PUSHW_PROFILE`);
    return v;
  };
  const port = Number(o.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PgConfigError('Invalid port in SPANNERCG_PUSHW_PROFILE');
  const registrySchema = typeof o.registrySchema === 'string' && o.registrySchema ? o.registrySchema : PG_DEFAULT_REGISTRY_SCHEMA;
  assertPgIdentifier(registrySchema, 'registry schema');
  return {
    host: str('host'), port, database: str('database'), user: str('user'),
    sslmode: parseSslMode(typeof o.sslmode === 'string' ? o.sslmode : undefined),
    ...(typeof o.sslRootCert === 'string' && o.sslRootCert ? { sslRootCert: o.sslRootCert } : {}),
    registrySchema,
    ...(o.auth === 'iam' ? { auth: 'iam' as const } : {}),
    ...(typeof o.awsRegion === 'string' && o.awsRegion ? { awsRegion: o.awsRegion } : {}),
  };
}

/** Connections each push worker may open: the budget (default 32, below a stock server's
 *  max_connections of 100) split across the workers plus the parent, at least 1 each. */
export function pgPoolMaxPerWorker(workers: number, budget = Number(process.env.SPANNERCG_PG_PUSH_CONN_BUDGET ?? 32)): number {
  const b = Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 32;
  return Math.max(1, Math.floor(b / (Math.max(1, workers) + 1)));
}
