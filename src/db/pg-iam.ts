/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * RDS / Aurora IAM database authentication.
 *
 * With `auth: 'iam'` the connection password is a short-lived (15 minute) token signed with the
 * caller's AWS credentials, minted per physical connection by the pool (node-postgres accepts an
 * async password function) and cached for a few minutes so a burst of connections shares one
 * signature. Nothing is ever written to disk or put in a URL, and the token is scrubbed from errors
 * like any other password.
 *
 * `@aws-sdk/rds-signer` is an OPTIONAL peer dependency, loaded only here and only when a profile asks
 * for IAM, so installs that do not use it carry no AWS code.
 */

import { PgConfigError, type PgConnectionProfile } from './pg-config';

export interface RdsSignerLike {
  getAuthToken(): Promise<string>;
}
export type RdsSignerFactory = (cfg: { hostname: string; port: number; username: string; region: string }) => RdsSignerLike;

/** Tokens last 15 minutes; refresh well inside that. */
export const IAM_TOKEN_TTL_MS = 10 * 60 * 1000;

let factoryOverride: RdsSignerFactory | null = null;
/** Test seam: replace the AWS signer. */
export function __setRdsSignerFactoryForTests(f: RdsSignerFactory | null): void { factoryOverride = f; }

function defaultFactory(): RdsSignerFactory {
  let mod: { Signer: new (cfg: Record<string, unknown>) => RdsSignerLike };
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('@aws-sdk/rds-signer');
  } catch {
    throw new PgConfigError(
      'IAM authentication needs the optional package @aws-sdk/rds-signer. Install it next to spannercg ' +
      '(npm install -g @aws-sdk/rds-signer, or in the same project) and re-run.'
    );
  }
  return (cfg) => new mod.Signer(cfg);
}

/** The AWS region: explicit, else the environment, else parsed from an RDS/Aurora host name. */
export function resolveAwsRegion(profile: Pick<PgConnectionProfile, 'host' | 'awsRegion'>, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = profile.awsRegion?.trim() || env.SPANNERCG_PG_AWS_REGION?.trim() || env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim();
  if (explicit) return explicit;
  const m = /\.([a-z]{2}(?:-[a-z]+)+-\d)\.rds\.amazonaws\.com(?:\.cn)?$/i.exec(profile.host);
  if (m && m[1]) return m[1].toLowerCase();
  throw new PgConfigError(
    'IAM authentication needs the AWS region: pass --pg-aws-region, or set SPANNERCG_PG_AWS_REGION (or AWS_REGION).'
  );
}

/**
 * A password function for node-postgres. The signer is built lazily on first use (so a configuration
 * problem surfaces at the first connection, with a clear message) and tokens are cached.
 */
export function createIamTokenProvider(
  profile: PgConnectionProfile,
  now: () => number = Date.now,
  env: NodeJS.ProcessEnv = process.env,
): () => Promise<string> {
  let signer: RdsSignerLike | null = null;
  let cached: { token: string; at: number } | null = null;
  let inflight: Promise<string> | null = null;
  return async () => {
    if (cached && now() - cached.at < IAM_TOKEN_TTL_MS) return cached.token;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        if (!signer) {
          const region = resolveAwsRegion(profile, env);
          signer = (factoryOverride ?? defaultFactory())({ hostname: profile.host, port: profile.port, username: profile.user, region });
        }
        const token = await signer.getAuthToken();
        cached = { token, at: now() };
        return token;
      } catch (err) {
        if (err instanceof PgConfigError) throw err;
        throw new PgConfigError(
          `Could not get an IAM authentication token for ${profile.user}@${profile.host}: ${err instanceof Error ? err.message : String(err)}. ` +
          'Check your AWS credentials (for example AWS_PROFILE) and that the role has rds-db:connect on this database user.'
        );
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
}
