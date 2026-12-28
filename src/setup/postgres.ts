/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg setup --backend postgres` and `spannercg connect --backend postgres`.
 *
 * Two audiences, one coordinate block:
 *  - setup   (platform team / DBA): verify the server, bootstrap the registry schema, optionally
 *            create the cg_reader / cg_writer roles and grant them, save coordinates.
 *  - connect (engineer): save coordinates, then prove the REAL read path works (list the registry),
 *            mapping each failure to the one step that fixes it. Provisions nothing.
 *
 * Rules shared with the Spanner flows:
 *  - Coordinates only. The machine config never holds a password; it comes from
 *    SPANNERCG_PG_PASSWORD / PGPASSWORD at connection time. A password typed into a URL is used for
 *    this run and is neither saved nor echoed.
 *  - Nothing is written to the machine config until the server has been reached.
 *  - All effects are injected, so tests drive the whole flow with fakes.
 */

import {
  PG_DEFAULT_PORT, PG_DEFAULT_REGISTRY_SCHEMA, PgConfigError, assertPgIdentifier, formatPgLabel, parsePgUrl,
  pgPasswordFromEnv, type PgConnectionProfile, type PgSslMode,
} from '../db/pg-config';
import { pgConnectionHint, preflightPostgres, type PgPreflightResult } from '../db/pg-preflight';
import { ensurePgRoles, pgMembershipSql, PG_READER_ROLE, PG_WRITER_ROLE, type EnsurePgRolesReport } from '../db/pg-roles';
import type { GlobalPostgresConfig, GlobalSpannerConfig } from './global-config';

export const PG_SETUP_CANCEL = Symbol('pg-setup-cancel');

export interface PgSetupPrompter {
  intro(msg: string): void;
  outro(msg: string): void;
  info(msg: string): void;
  error(msg: string): void;
  text(opts: { message: string; initialValue?: string; placeholder?: string }): Promise<string | symbol>;
  confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  task<T>(start: string, work: () => Promise<T>): Promise<T>;
}

export interface PgSetupFlags {
  backend?: string;
  pgUrl?: string;
  pgHost?: string;
  pgPort?: string;
  pgDatabase?: string;
  pgUser?: string;
  pgSslmode?: string;
  pgSslCa?: string;
  pgAuth?: string;
  pgAwsRegion?: string;
  registrySchema?: string;
  createRoles?: boolean;
  // Spanner flags, accepted only to reject the combination.
  endpoint?: string;
  project?: string;
  instance?: string;
  registryDb?: string;
  provision?: boolean;
}

export type PgFlagValidation = { ok: true; engaged: boolean } | { ok: false; error: string };

/**
 * Is this invocation about PostgreSQL, and are the flags coherent? `engaged: false` means "not a
 * PostgreSQL request" and the caller proceeds with the unchanged Spanner flow.
 */
export function validatePgSetupFlags(f: PgSetupFlags): PgFlagValidation {
  const backend = f.backend?.trim().toLowerCase();
  const hasPgFlag = Boolean(f.pgUrl || f.pgHost || f.pgPort || f.pgDatabase || f.pgUser || f.pgSslmode || f.pgSslCa
    || f.pgAuth || f.pgAwsRegion || f.registrySchema || f.createRoles);
  const isPg = backend === 'postgres' || backend === 'postgresql' || backend === 'pg';
  if (!isPg && !hasPgFlag) return { ok: true, engaged: false };
  if (backend && !isPg) {
    return { ok: false, error: `Cannot combine --backend ${f.backend} with PostgreSQL flags (--pg-*, --registry-schema, --create-roles).` };
  }
  if ((['endpoint', 'project', 'instance', 'registryDb', 'provision'] as const).some((k) => Boolean(f[k]))) {
    return { ok: false, error: 'Cannot combine PostgreSQL with Spanner flags (--endpoint, --project, --instance, --registry-db, --provision).' };
  }
  if (f.pgUrl && (f.pgHost || f.pgPort || f.pgDatabase || f.pgUser || f.pgSslmode || f.pgSslCa)) {
    return { ok: false, error: 'Use either --pg-url or the individual --pg-host/--pg-port/--pg-database/--pg-user/--pg-sslmode/--pg-ssl-ca flags, not both.' };
  }
  try {
    if (f.pgUrl) parsePgUrl(f.pgUrl);
    if (f.pgPort !== undefined) portOf(f.pgPort);
    if (f.pgSslmode !== undefined) sslOf(f.pgSslmode);
    if (f.registrySchema) assertPgIdentifier(f.registrySchema, 'registry schema');
    const auth = f.pgAuth !== undefined ? authOf(f.pgAuth) : undefined;
    if (f.pgAwsRegion && auth !== 'iam') return { ok: false, error: '--pg-aws-region only applies with --pg-auth iam.' };
    if (auth === 'iam' && f.pgSslmode !== undefined && sslOf(f.pgSslmode) === 'disable') {
      return { ok: false, error: 'IAM authentication requires SSL: use --pg-sslmode require or verify-full.' };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, engaged: true };
}

function portOf(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new PgConfigError(`invalid --pg-port '${raw}'`);
  return n;
}
function authOf(raw: string): 'password' | 'iam' {
  const v = raw.trim().toLowerCase();
  if (v === 'password' || v === 'iam') return v;
  throw new PgConfigError(`unsupported --pg-auth '${raw}': use password or iam`);
}
function sslOf(raw: string): PgSslMode {
  const v = raw.trim().toLowerCase();
  if (v === 'disable' || v === 'require' || v === 'verify-full') return v;
  throw new PgConfigError(`unsupported --pg-sslmode '${raw}': use disable, require or verify-full`);
}

export type PgProbeResult =
  | { ok: true; repoCount: number }
  | { ok: false; code: 'UNAUTHENTICATED' | 'PERMISSION_DENIED' | 'NOT_FOUND' | 'UNAVAILABLE' | 'UNKNOWN'; message: string };

export interface PgSetupDeps {
  mode: 'setup' | 'connect';
  prompt: PgSetupPrompter;
  readConfig(): GlobalSpannerConfig;
  writePostgres(pg: GlobalPostgresConfig): string;
  env?: NodeJS.ProcessEnv;
  preflight?(profile: PgConnectionProfile, password: string | undefined): Promise<PgPreflightResult>;
  bootstrapRegistry?(profile: PgConnectionProfile, password: string | undefined): Promise<void>;
  ensureRoles?(profile: PgConnectionProfile, password: string | undefined): Promise<EnsurePgRolesReport>;
  probe?(profile: PgConnectionProfile, password: string | undefined): Promise<PgProbeResult>;
  installAgents?: () => Promise<void>;
  flags: PgSetupFlags;
  reconfigure?: boolean;
  nonInteractive?: boolean;
}

export type PgSetupStatus = 'complete' | 'cancelled' | 'invalid' | 'unreachable' | 'blocked' | 'probe-failed' | 'error';
export interface PgSetupResult { status: PgSetupStatus; profile?: PgConnectionProfile }

/** The one step that fixes each probe failure (connect). */
export function pgProbeRemedy(r: Extract<PgProbeResult, { ok: false }>, profile: PgConnectionProfile): string {
  const label = formatPgLabel(profile);
  switch (r.code) {
    case 'UNAUTHENTICATED':
      if (profile.auth === 'iam') {
        return `PostgreSQL rejected the IAM token for ${label}. Check your AWS credentials (AWS_PROFILE), that the role has rds-db:connect for "${profile.user}", and that the database user was granted rds_iam.`;
      }
      return `PostgreSQL rejected the login for ${label}. Set SPANNERCG_PG_PASSWORD (or PGPASSWORD) to your password and re-run.`;
    case 'PERMISSION_DENIED':
      return `"${profile.user}" cannot read the registry schema "${profile.registrySchema}". Ask your platform team to run:\n  ${pgMembershipSql(profile.user, 'reader')}`;
    case 'NOT_FOUND':
      return `No registry exists at ${label} in schema "${profile.registrySchema}". Check the schema name, or ask your platform team to run \`spannercg setup --backend postgres\` first.`;
    case 'UNAVAILABLE':
      return `Could not reach ${label} - check your network/VPN, the host and port, and sslmode (managed services usually require SSL).`;
    default:
      return `The check failed: ${r.message}`;
  }
}

/** Real read probe: open the registry and list repos, exactly what attach/serve does. */
export async function probePgRegistry(profile: PgConnectionProfile, password: string | undefined, timeoutMs = 10_000): Promise<PgProbeResult> {
  const { PostgresRegistryStore } = await import('../registry/postgres-registry-store');
  const store = PostgresRegistryStore.open(profile, { password, max: 1 });
  try {
    const rows = await Promise.race([
      store.listRepos(),
      new Promise<never>((_, rej) => setTimeout(() => rej(Object.assign(new Error('timed out'), { connection: true })), timeoutMs).unref?.()),
    ]);
    return { ok: true, repoCount: rows.length };
  } catch (err) {
    const e = err as { sqlstate?: string; message?: string; connection?: boolean };
    const hint = pgConnectionHint(err, profile);
    const message = hint ?? e.message ?? String(err);
    const auth = e.sqlstate === '28P01' || e.sqlstate === '28000' || /authentication failed|password authentication|SASL/i.test(e.message ?? '');
    const code = auth ? 'UNAUTHENTICATED'
      : e.sqlstate === '42501' ? 'PERMISSION_DENIED'
      : e.sqlstate === '3F000' || e.sqlstate === '42P01' ? 'NOT_FOUND'
      : e.connection || /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|timed out/i.test(e.message ?? '') ? 'UNAVAILABLE'
      : 'UNKNOWN';
    return { ok: false, code, message };
  } finally {
    await store.close().catch(() => undefined);
  }
}

function fromFlags(f: PgSetupFlags): { profile: Partial<PgConnectionProfile>; urlPassword?: string } | null {
  if (f.pgUrl) {
    const { profile, password } = parsePgUrl(f.pgUrl);
    return { profile: { ...profile, ...(f.registrySchema ? { registrySchema: f.registrySchema } : {}), ...(f.pgAuth ? { auth: authOf(f.pgAuth) } : {}), ...(f.pgAwsRegion ? { awsRegion: f.pgAwsRegion.trim() } : {}) }, urlPassword: password };
  }
  if (!(f.pgHost || f.pgPort || f.pgDatabase || f.pgUser || f.pgSslmode || f.pgSslCa || f.pgAuth || f.pgAwsRegion || f.registrySchema)) return null;
  return {
    profile: {
      ...(f.pgHost ? { host: f.pgHost.trim() } : {}),
      ...(f.pgPort ? { port: portOf(f.pgPort) } : {}),
      ...(f.pgDatabase ? { database: f.pgDatabase.trim() } : {}),
      ...(f.pgUser ? { user: f.pgUser.trim() } : {}),
      ...(f.pgSslmode ? { sslmode: sslOf(f.pgSslmode) } : {}),
      ...(f.pgSslCa ? { sslRootCert: f.pgSslCa.trim() } : {}),
      ...(f.pgAuth ? { auth: authOf(f.pgAuth) } : {}),
      ...(f.pgAwsRegion ? { awsRegion: f.pgAwsRegion.trim() } : {}),
      ...(f.registrySchema ? { registrySchema: f.registrySchema } : {}),
    },
  };
}

const toGlobal = (p: PgConnectionProfile): GlobalPostgresConfig => ({
  host: p.host, port: p.port, database: p.database, user: p.user, sslmode: p.sslmode,
  ...(p.sslRootCert ? { sslRootCert: p.sslRootCert } : {}),
  registrySchema: p.registrySchema,
  ...(p.auth === 'iam' ? { auth: 'iam' as const } : {}),
  ...(p.auth === 'iam' && p.awsRegion ? { awsRegion: p.awsRegion } : {}),
});

export async function runPostgresSetup(deps: PgSetupDeps): Promise<PgSetupResult> {
  const { prompt, flags } = deps;
  const env = deps.env ?? process.env;
  const setup = deps.mode === 'setup';
  prompt.intro(setup ? 'Set up SpannerCG on PostgreSQL' : 'Connect this machine to your team’s PostgreSQL');

  // 1 · Coordinates: flags, else what this machine already has, else ask.
  const existing = deps.readConfig();
  const saved = existing.engine === 'postgres' ? existing.postgres : undefined;
  let given: ReturnType<typeof fromFlags>;
  try { given = fromFlags(flags); } catch (err) {
    prompt.error(err instanceof Error ? err.message : String(err));
    return { status: 'invalid' };
  }
  const draft: Partial<PgConnectionProfile> = {
    ...(saved ? { host: saved.host, port: saved.port, database: saved.database, user: saved.user, sslmode: saved.sslmode, sslRootCert: saved.sslRootCert, registrySchema: saved.registrySchema, auth: saved.auth, awsRegion: saved.awsRegion } : {}),
    ...(given?.profile ?? {}),
  };
  if (!saved && existing.backend && !given) {
    prompt.info(`This machine is currently set up for Spanner (${existing.backend === 'omni' ? 'local Omni' : `instance ${existing.instance ?? '?'}`}). Saving PostgreSQL coordinates switches it to PostgreSQL.`);
  }
  const complete = Boolean(draft.host && draft.database);
  const ask = !deps.nonInteractive && (deps.reconfigure === true || !complete);
  if (ask) {
    const text = async (message: string, initialValue?: string, required = false): Promise<string | symbol> => {
      for (;;) {
        const v = await prompt.text({ message, ...(initialValue !== undefined ? { initialValue } : {}) });
        if (typeof v === 'symbol') return v;
        if (v.trim() || !required) return v.trim();
        prompt.error('A value is required.');
      }
    };
    const host = await text('PostgreSQL host', draft.host, true);
    if (typeof host === 'symbol') return { status: 'cancelled' };
    const port = await text('Port', String(draft.port ?? PG_DEFAULT_PORT));
    if (typeof port === 'symbol') return { status: 'cancelled' };
    const database = await text('Database', draft.database, true);
    if (typeof database === 'symbol') return { status: 'cancelled' };
    const user = await text('User', draft.user ?? 'postgres');
    if (typeof user === 'symbol') return { status: 'cancelled' };
    const ssl = await text('SSL mode (disable, require, verify-full)', draft.sslmode ?? 'require');
    if (typeof ssl === 'symbol') return { status: 'cancelled' };
    const schema = await text('Registry schema', draft.registrySchema ?? PG_DEFAULT_REGISTRY_SCHEMA);
    if (typeof schema === 'symbol') return { status: 'cancelled' };
    try {
      Object.assign(draft, {
        host, database, user: user || 'postgres', port: portOf(port || String(PG_DEFAULT_PORT)), sslmode: sslOf(ssl || 'require'),
        registrySchema: schema || PG_DEFAULT_REGISTRY_SCHEMA,
      });
    } catch (err) {
      prompt.error(err instanceof Error ? err.message : String(err));
      return { status: 'invalid' };
    }
  }
  if (!draft.host || !draft.database) {
    prompt.error('PostgreSQL needs a host and a database: pass --pg-url, or --pg-host and --pg-database (or run `spannercg setup` interactively).');
    return { status: 'invalid' };
  }
  const profile: PgConnectionProfile = {
    host: draft.host, port: draft.port ?? PG_DEFAULT_PORT, database: draft.database, user: draft.user ?? 'postgres',
    sslmode: draft.sslmode ?? 'require', ...(draft.sslRootCert ? { sslRootCert: draft.sslRootCert } : {}),
    registrySchema: draft.registrySchema ?? PG_DEFAULT_REGISTRY_SCHEMA,
    ...(draft.auth === 'iam' ? { auth: 'iam' as const } : {}),
    ...(draft.auth === 'iam' && draft.awsRegion ? { awsRegion: draft.awsRegion } : {}),
  };
  const iam = profile.auth === 'iam';
  if (iam && profile.sslmode === 'disable') {
    prompt.error('IAM authentication requires SSL: use sslmode require or verify-full.');
    return { status: 'invalid' };
  }

  // 2 · Password: environment only. One in the URL is used for this run and not kept.
  const envPassword = iam ? undefined : pgPasswordFromEnv(env);
  const password = iam ? undefined : (envPassword ?? given?.urlPassword);
  if (iam) prompt.info('Using IAM database authentication: a short-lived token is minted from your AWS credentials for each connection (no password is used or saved).');
  if (!iam && given?.urlPassword && envPassword === undefined) {
    prompt.info('The password in the URL is used for this run only. It is not saved; set SPANNERCG_PG_PASSWORD (or PGPASSWORD) for later commands.');
  }

  // 3 · Reach the server and check it (nothing is written to disk yet).
  const preflight = deps.preflight ?? ((p, pw) => preflightPostgres(p, p.registrySchema, { password: pw }));
  const pre = await prompt.task(`Checking ${formatPgLabel(profile)}…`, () => preflight(profile, password));
  if (!pre.ok) {
    prompt.error(pre.error ?? `Could not reach ${formatPgLabel(profile)}.`);
    if (!iam && password === undefined) prompt.error('No password is set: export SPANNERCG_PG_PASSWORD (or PGPASSWORD) and re-run.');
    return { status: 'unreachable' };
  }
  prompt.info(`Connected to PostgreSQL ${pre.serverVersion ?? ''}.`.replace(' .', '.'));

  if (setup) {
    // 4a · Platform team: needs to be able to create the registry.
    if (!pre.canCreateSchema) {
      prompt.error(`"${profile.user}" cannot create schemas in database "${profile.database}". As an administrator run:\n  GRANT CREATE ON DATABASE ${profile.database} TO ${profile.user};`);
      return { status: 'blocked' };
    }
    try {
      await prompt.task('Creating the registry…', () => (deps.bootstrapRegistry ?? defaultBootstrap)(profile, password));
    } catch (err) {
      prompt.error(`Could not create the registry: ${(pgConnectionHint(err, profile) ?? (err instanceof Error ? err.message : String(err)))}`);
      return { status: 'error' };
    }
    prompt.info(`Registry ready in schema "${profile.registrySchema}".`);
    if (flags.createRoles) {
      try {
        const rep = await prompt.task('Creating roles and grants…', () => (deps.ensureRoles ?? defaultEnsureRoles)(profile, password));
        prompt.info(
          `Roles ${PG_READER_ROLE} and ${PG_WRITER_ROLE} are ready` +
          (rep.rolesCreated.length ? ` (created ${rep.rolesCreated.join(', ')})` : ' (already existed)') +
          `; granted on the registry and ${rep.graphSchemasGranted.length} graph schema(s). Give people and services access with:\n` +
          `  GRANT ${PG_READER_ROLE} TO <login>;   -- read\n  GRANT ${PG_WRITER_ROLE} TO <login>;   -- index and push`);
        if (!rep.ownershipTransferred) {
          prompt.info(`Some schemas could not be handed to ${PG_WRITER_ROLE} (this login is not a member). Grants still apply; run \`GRANT ${PG_WRITER_ROLE} TO ${profile.user};\` and re-run with --create-roles to finish.`);
        }
      } catch (err) {
        const e = err as { sqlstate?: string; message?: string };
        prompt.error(e.sqlstate === '42501'
          ? `"${profile.user}" may not create roles. Run this with an administrator login (CREATEROLE, or rds_superuser on RDS/Aurora).`
          : `Could not create roles: ${e.message ?? String(err)}`);
        return { status: 'blocked' };
      }
    }
  } else {
    // 4b · Engineer: prove the real read path.
    const probe = await prompt.task('Checking access to the shared registry…', () => (deps.probe ?? probePgRegistry)(profile, password));
    if (!probe.ok) {
      prompt.error(pgProbeRemedy(probe, profile));
      return { status: 'probe-failed', profile };
    }
    prompt.info(`Connected - ${probe.repoCount} ${probe.repoCount === 1 ? 'repository is' : 'repositories are'} served from this database.`);
  }

  // 5 · Persist coordinates (never credentials).
  const file = deps.writePostgres(toGlobal(profile));
  prompt.info(`Saved to ${file}. ${iam ? 'Credentials come from your AWS environment at connect time.' : 'Credentials stay in your environment: export SPANNERCG_PG_PASSWORD (or PGPASSWORD).'}`);

  if (deps.installAgents && !deps.nonInteractive && !setup) {
    const yes = await prompt.confirm({ message: 'Add the spannercg server to your coding agents now?', initialValue: true });
    if (yes === true) await deps.installAgents();
  }
  prompt.outro(setup ? 'Done. Index a repo with `spannercg index`; engineers connect with `spannercg connect --backend postgres`.'
    : 'Done - open any onboarded repo in your agent and just ask.');
  return { status: 'complete', profile };
}

async function defaultBootstrap(profile: PgConnectionProfile, password: string | undefined): Promise<void> {
  const { PostgresRegistryStore } = await import('../registry/postgres-registry-store');
  const store = await PostgresRegistryStore.openOrCreate(profile, { password, max: 1 });
  await store.close().catch(() => undefined);
}

async function defaultEnsureRoles(profile: PgConnectionProfile, password: string | undefined): Promise<EnsurePgRolesReport> {
  const { PgPool } = await import('../db/postgres-client');
  const pool = new PgPool(profile, { password, max: 1 });
  try { return await ensurePgRoles(pool, { registrySchema: profile.registrySchema }); } finally { await pool.end().catch(() => undefined); }
}
