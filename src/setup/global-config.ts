/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Global (machine-level) spannercg configuration — THE source of Spanner
 * coordinates on this machine.
 *
 * Repos commit no cloud details: a committed `spannercg.json` carries only
 * the repo's name (`repoId`) and corpus settings. Which project/instance
 * every command talks to comes from env (`SPANNERCG_*`) or this file, written
 * by `spannercg setup` / `spannercg connect`; a repo's graph database is
 * looked up in the shared registry by repoId (attach-resolver.ts). Losing
 * this file costs nothing durable — re-run `spannercg setup`/`connect`.
 *
 * Precedence when resolving the effective default (highest wins):
 *   env (SPANNERCG_SPANNER_PROJECT / _INSTANCE / _DATABASE) → this file.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { SpannerBackendKind, SpannerConnectionProfile } from '../db/connection-profile';

/** PostgreSQL coordinates saved on this machine. COORDINATES ONLY: there is deliberately no
 *  password field (it comes from SPANNERCG_PG_PASSWORD / PGPASSWORD at connection time). */
export interface GlobalPostgresConfig {
  host: string;
  port?: number;
  database: string;
  user?: string;
  sslmode?: 'disable' | 'require' | 'verify-full';
  sslRootCert?: string;
  registrySchema?: string;
  /** `iam` = RDS/Aurora IAM database authentication (no password at all). */
  auth?: 'password' | 'iam';
  awsRegion?: string;
}

export interface GlobalSpannerConfig {
  /** `postgres` selects the native PostgreSQL engine; absent means the Spanner family. */
  engine?: 'postgres';
  postgres?: GlobalPostgresConfig;
  backend?: SpannerBackendKind;
  project?: string;
  instance?: string;
  /** The shared registry database name (design default when absent). */
  registryDatabase?: string;
  /** Local Spanner Omni endpoint (host:port on loopback, e.g. localhost:15000).
   *  Absent for Google Cloud Spanner via ADC. Coordinates only; NEVER credentials. */
  endpoint?: string;
}

/** Resolve the config directory: `%APPDATA%\spannercg` on Windows, else
 *  `$XDG_CONFIG_HOME/spannercg` (default `~/.config/spannercg`). */
export function globalConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const base = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'spannercg');
  }
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'spannercg');
}

export function globalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(globalConfigDir(env), 'config.json');
}

/** Read the on-disk default (no env overlay). Returns {} when absent/corrupt —
 *  a missing convenience cache is never an error, though corrupt JSON emits a warning. */
export function readGlobalConfig(env: NodeJS.ProcessEnv = process.env): GlobalSpannerConfig {
  const cfgPath = globalConfigPath(env);
  let raw: string;
  try {
    raw = fs.readFileSync(cfgPath, 'utf8');
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const c = parsed as Record<string, unknown>;
      return {
        ...parsePostgresFields(c),
        backend: c.backend === 'cloud' || c.backend === 'omni' ? c.backend : undefined,
        project: typeof c.project === 'string' ? c.project : undefined,
        instance: typeof c.instance === 'string' ? c.instance : undefined,
        registryDatabase: typeof c.registryDatabase === 'string' ? c.registryDatabase : undefined,
        endpoint: typeof c.endpoint === 'string' ? c.endpoint : undefined,
      };
    }
    process.stderr.write(`[spannercg] Warning: ignoring malformed config file at ${cfgPath} (expected a JSON object).\n`);
  } catch {
    process.stderr.write(`[spannercg] Warning: ignoring corrupt JSON in ${cfgPath}.\n`);
  }
  return {};
}

/** `engine: "postgres"` plus a validated `postgres` block; anything else (including a stray
 *  `password` key someone typed into the file) is ignored, never used and never echoed. */
function parsePostgresFields(c: Record<string, unknown>): Pick<GlobalSpannerConfig, 'engine' | 'postgres'> {
  if (c.engine !== 'postgres') return {};
  const p = c.postgres;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { engine: 'postgres' };
  const o = p as Record<string, unknown>;
  const str = (k: string): string | undefined => (typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string).trim() : undefined);
  const host = str('host');
  const database = str('database');
  if (!host || !database) return { engine: 'postgres' };
  const port = typeof o.port === 'number' && Number.isInteger(o.port) ? o.port : undefined;
  const ssl = str('sslmode');
  return {
    engine: 'postgres',
    postgres: {
      host, database, ...(port !== undefined ? { port } : {}), ...(str('user') ? { user: str('user') } : {}),
      ...(ssl === 'disable' || ssl === 'require' || ssl === 'verify-full' ? { sslmode: ssl } : {}),
      ...(str('sslRootCert') ? { sslRootCert: str('sslRootCert') } : {}),
      ...(str('registrySchema') ? { registrySchema: str('registrySchema') } : {}),
      ...(str('auth') === 'iam' ? { auth: 'iam' as const } : {}),
      ...(str('awsRegion') ? { awsRegion: str('awsRegion') } : {}),
    },
  };
}

/** Persist the default, creating the config dir. Merges over any existing
 *  file so an unrelated field a future version adds is preserved, while
 *  clearing stale connection keys when switching between `cloud` and `omni`. */
export function writeGlobalConfig(next: GlobalSpannerConfig, env: NodeJS.ProcessEnv = process.env): string {
  const dir = globalConfigDir(env);
  fs.mkdirSync(dir, { recursive: true });
  // Merge over the RAW file (not the allowlisted read) so a field a future
  // version adds survives a round-trip through an older binary.
  let rawExisting: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(globalConfigPath(env), 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rawExisting = parsed as Record<string, unknown>;
  } catch { /* absent or corrupt — start fresh */ }

  // Engine switch: PostgreSQL coordinates and Spanner coordinates never coexist, so a machine
  // cannot half-resolve to one engine and half to the other.
  if (next.engine === 'postgres') {
    for (const k of ['backend', 'project', 'instance', 'endpoint', 'registryDatabase']) delete rawExisting[k];
  } else if (next.backend !== undefined || next.instance !== undefined || next.endpoint !== undefined) {
    delete rawExisting.engine;
    delete rawExisting.postgres;
  }

  // Switch-safe cleanup: switching to omni drops cloud project/instance;
  // switching to cloud (or writing a cloud instance without endpoint) drops
  // any stale omni endpoint/backend and clears project if explicitly omitted.
  if (next.backend === 'omni') {
    delete rawExisting.project;
    delete rawExisting.instance;
  } else if (next.backend === 'cloud' || (next.instance !== undefined && next.endpoint === undefined)) {
    delete rawExisting.endpoint;
    if ('project' in next && next.project === undefined) {
      delete rawExisting.project;
    }
    if (rawExisting.backend === 'omni' && next.backend === undefined) {
      delete rawExisting.backend;
    }
  }

  const merged = { ...rawExisting, ...next };
  // Drop undefined so the file stays clean.
  const clean = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined));
  const p = globalConfigPath(env);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  return p;
}

/**
 * Switch-safe persistence of a `SpannerConnectionProfile`: replaces the entire
 * connection block (`backend`, `project`, `instance`, `endpoint`) atomically
 * while preserving `registryDatabase` and any future unknown keys.
 * Delegates to `writeGlobalConfig` as the single config-writing implementation.
 */
export function writeConnectionProfile(
  profile: SpannerConnectionProfile,
  opts?: { registryDatabase?: string },
  env: NodeJS.ProcessEnv = process.env
): string {
  const regOpt = opts?.registryDatabase !== undefined ? { registryDatabase: opts.registryDatabase } : {};
  if (profile.backend === 'omni') {
    return writeGlobalConfig(
      {
        backend: 'omni',
        endpoint: profile.endpoint,
        ...regOpt,
      },
      env
    );
  }
  return writeGlobalConfig(
    {
      backend: 'cloud',
      project: profile.project,
      instance: profile.instance,
      ...regOpt,
    },
    env
  );
}

/** Persist PostgreSQL coordinates (never a password) and switch this machine to the PostgreSQL engine. */
export function writePostgresProfile(pg: GlobalPostgresConfig, env: NodeJS.ProcessEnv = process.env): string {
  const clean: GlobalPostgresConfig = {
    host: pg.host, database: pg.database,
    ...(pg.port !== undefined ? { port: pg.port } : {}),
    ...(pg.user ? { user: pg.user } : {}),
    ...(pg.sslmode ? { sslmode: pg.sslmode } : {}),
    ...(pg.sslRootCert ? { sslRootCert: pg.sslRootCert } : {}),
    ...(pg.registrySchema ? { registrySchema: pg.registrySchema } : {}),
    ...(pg.auth === 'iam' ? { auth: 'iam' as const } : {}),
    ...(pg.auth === 'iam' && pg.awsRegion ? { awsRegion: pg.awsRegion } : {}),
  };
  return writeGlobalConfig({ engine: 'postgres', postgres: clean }, env);
}

/** The effective default the wizard pre-fills from: env overrides the file,
 *  matching the precedence spanner-config.ts uses for a repo's own config. */
export function resolveGlobalDefault(env: NodeJS.ProcessEnv = process.env): GlobalSpannerConfig {
  const file = readGlobalConfig(env);
  const envBackend = env.SPANNERCG_SPANNER_BACKEND?.trim();
  const hasEnvCloud = Boolean(env.SPANNERCG_SPANNER_INSTANCE || env.SPANNERCG_SPANNER_PROJECT);
  const backend: SpannerBackendKind | undefined =
    envBackend === 'cloud' || envBackend === 'omni'
      ? envBackend
      : hasEnvCloud
        ? 'cloud'
        : file.backend;
  return {
    backend,
    project: env.SPANNERCG_SPANNER_PROJECT ?? file.project,
    instance: env.SPANNERCG_SPANNER_INSTANCE ?? file.instance,
    registryDatabase: env.SPANNERCG_REGISTRY_DATABASE ?? file.registryDatabase,
    endpoint: env.SPANNERCG_SPANNER_ENDPOINT ?? file.endpoint,
  };
}
