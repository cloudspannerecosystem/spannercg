/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Unified Spanner client factory and local Spanner Omni gRPC transport layer.
 *
 * NOTE ON NODE.JS SPANNER OMNI SUPPORT:
 * The official `@google-cloud/spanner` Node.js SDK does not yet provide a
 * built-in Spanner Omni client mode (currently only the Java, Go, and Python
 * Spanner client libraries expose native `OMNI` connection options).
 *
 * Until native Node.js Omni support lands upstream, this module is the sole
 * place in SpannerCG that imports `@google-cloud/spanner` and configures the
 * underlying `google-gax` / `@grpc/grpc-js` transport directly when
 * `profile.backend === 'omni'`:
 *   1. Loopback-only endpoint validation (`parseOmniEndpoint`) restricting
 *      plaintext connections to `localhost`, `127.0.0.0/8`, or `::1`
 *      (default port `15000`).
 *   2. Plaintext gRPC credentials (`grpc.credentials.createInsecure()`), which
 *      bypass Google Application Default Credentials (ADC) and OAuth token
 *      exchange completely for local unauthenticated Omni containers.
 *   3. Fixed Omni resource coordinates (`projectId: 'default'`,
 *      `instance: 'default'`) and `disableBuiltInMetrics: true` so
 *      `MetricsTracerFactory` never exports telemetry to Cloud Monitoring.
 *   4. Multiplexed session enforcement (`GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS`
 *      must not be `'false'`), as Spanner Omni supports multiplexed sessions only.
 *   5. Top-level `'grpc.enable_http_proxy': 0` channel option so corporate
 *      `http_proxy` / `https_proxy` environment variables never intercept local
 *      loopback gRPC traffic.
 *   6. Bounded 5-second `/grpc.health.v1.Health/Check` wire-format preflight
 *      (`ensureOmniHealthy`) cached once per `(host, port)` per process and
 *      automatically invalidated whenever an RPC fails with `UNAVAILABLE`
 *      (`recordOmniRpcError`).
 */

import { CodeGraphPackageVersion } from '../mcp/version';
import {
  parseOmniEndpoint,
  SpannerConfigError,
  toConnectionProfile,
  type SpannerConnectionProfile,
} from './connection-profile';

export const PACKAGE_VERSION = CodeGraphPackageVersion;
export const SPANNERCG_USER_AGENT = `spannercg/${PACKAGE_VERSION}`;

export const DEFAULT_OMNI_HEALTH_TIMEOUT_MS = 5_000;
export const DEFAULT_OMNI_HEALTH_CACHE_TTL_MS = 1_000;

// ---------------------------------------------------------------------------
// Minimal structural types for @google-cloud/spanner
// ---------------------------------------------------------------------------

export interface SpannerMutationGroup {
  insert(table: string, rows: object | object[]): void;
  update(table: string, rows: object | object[]): void;
  upsert(table: string, rows: object | object[]): void;
  replace?(table: string, rows: object | object[]): void;
  deleteRows(table: string, keys: Array<string | Array<string | number | Buffer>>): void;
}

export interface SpannerRwTransaction {
  run(query: { sql: string; params?: Record<string, unknown>; json?: boolean }): Promise<[Array<Record<string, unknown>>]>;
  insert(table: string, rows: Record<string, unknown> | Array<Record<string, unknown>>): void;
  update(table: string, rows: Record<string, unknown> | Array<Record<string, unknown>>): void;
  upsert(table: string, rows: Record<string, unknown> | Array<Record<string, unknown>>): void;
  deleteRows(table: string, keys: Array<string | Array<string | number | Buffer>>): void;
  commit(): Promise<unknown>;
  end(): void;
  rollback?(): Promise<void>;
}

/** end() alone only releases the client handle. Release read locks on
 * rejected write transactions before a different session retries. */
export async function releaseTransaction(txn: SpannerRwTransaction): Promise<void> {
  if (txn.rollback) await txn.rollback();
  else txn.end();
}

export interface SpannerDatabase {
  run(query: {
    sql: string;
    params?: Record<string, unknown>;
    types?: Record<string, unknown>;
    json?: boolean;
    gaxOptions?: { timeout?: number };
  }): Promise<[Array<Record<string, unknown>>]>;
  runStream(query: {
    sql: string;
    params?: Record<string, unknown>;
    types?: Record<string, unknown>;
    json?: boolean;
    gaxOptions?: { timeout?: number };
  }): NodeJS.ReadableStream & { destroy(error?: Error): void };
  table(name: string): {
    read(query: {
      columns: string[];
      index?: string;
      ranges?: Array<({ startOpen: string[] } | { startClosed: string[] }) & { endClosed: string[] }>;
      all?: true;
      limit?: number; json: true; gaxOptions: { timeout: number };
    }): Promise<[unknown[]]>;
    upsert(rows: Record<string, unknown> | Array<Record<string, unknown>>): Promise<unknown>;
    insert(rows: Record<string, unknown> | Array<Record<string, unknown>>): Promise<unknown>;
    update(rows: Record<string, unknown> | Array<Record<string, unknown>>): Promise<unknown>;
  };
  batchWriteAtLeastOnce(groups: SpannerMutationGroup[]): NodeJS.ReadableStream;
  create(options?: { schema?: string[]; extraStatements?: string[] }): Promise<[unknown, { promise(): Promise<unknown> }]>;
  getMetadata?(): Promise<[Record<string, unknown>]>;
  exists?(): Promise<[boolean]>;
  delete(): Promise<unknown>;
  close(): Promise<unknown>;
  formattedName_?: string;
  runPartitionedUpdate?(query: { sql: string; params: Record<string, unknown> }): Promise<[number]>;
  runTransactionAsync<T>(fn: (txn: SpannerRwTransaction) => Promise<T>): Promise<T>;
}

export interface SpannerInstance {
  database(id: string, options?: Record<string, unknown>): SpannerDatabase;
  createDatabase?(
    name: string,
    options?: { extraStatements?: string[]; schema?: string[] }
  ): Promise<[SpannerDatabase, { promise(): Promise<unknown> }]>;
  getMetadata?: () => Promise<[Record<string, unknown>]>;
  exists?: () => Promise<[boolean]>;
  getDatabases?: () => Promise<[Array<{ id?: string; formattedName_?: string }>]>;
}

export interface SpannerDatabaseAdminClient {
  addSplitPoints(request: {
    database: string;
    splitPoints: Array<{
      table?: string;
      index?: string;
      keys: Array<{ keyParts: { values: Array<{ stringValue: string }> } }>;
    }>;
  }): Promise<unknown>;
}

export interface SpannerClient {
  readonly profile?: SpannerConnectionProfile;
  instance(id: string): SpannerInstance;
  getDatabaseAdminClient?(): SpannerDatabaseAdminClient;
  close(): void;
}

export interface SpannerConstructorOptions {
  projectId?: string;
  apiEndpoint?: string;
  port?: number;
  sslCreds?: unknown;
  disableBuiltInMetrics?: boolean;
  userAgent?: string;
  clientConfig?: Record<string, unknown>;
  grpcOptions?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SpannerModule {
  Spanner: new (options?: SpannerConstructorOptions) => SpannerClient;
  MutationGroup: new () => SpannerMutationGroup;
  protos?: unknown;
}

// ---------------------------------------------------------------------------
// Module loading & test injection
// ---------------------------------------------------------------------------

let injectedSpannerModule: SpannerModule | null = null;

/**
 * Test hook to inject a fake `@google-cloud/spanner` module so unit tests can
 * inspect constructor options without opening network sockets.
 */
export function __setSpannerModuleForTests(mod: SpannerModule | null): void {
  injectedSpannerModule = mod;
}

export function isFakeSpannerModuleInjected(): boolean {
  return injectedSpannerModule !== null;
}

export function loadSpannerModule(): SpannerModule {
  if (injectedSpannerModule) return injectedSpannerModule;
  /* v8 ignore start */
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('@google-cloud/spanner') as SpannerModule;
  } catch (err) {
    throw new Error(
      'The Spanner backend requires the "@google-cloud/spanner" package. ' +
      'Install it (npm install @google-cloud/spanner) and retry.',
      { cause: err }
    );
  }
  /* v8 ignore stop */
}

// ---------------------------------------------------------------------------
// Wire-format /grpc.health.v1.Health/Check preflight & process cache
// ---------------------------------------------------------------------------

export type OmniHealthFailureCode =
  | 'NOT_SERVING'
  | 'ECONNREFUSED'
  | 'UNIMPLEMENTED'
  | 'NON_GRPC'
  | 'DEADLINE_EXCEEDED'
  | 'UNAVAILABLE';

export type OmniHealthResult =
  | {
      readonly ok: true;
      readonly status: 'SERVING';
      readonly endpoint: string;
      readonly portWarning?: string;
    }
  | {
      readonly ok: false;
      readonly status: 'NOT_SERVING' | 'ERROR';
      readonly code: OmniHealthFailureCode;
      readonly endpoint: string;
      readonly message: string;
      readonly portWarning?: string;
    };

const healthyEndpoints = new Map<string, number>();
const inFlightHealthChecks = new Map<
  string,
  { readonly timeoutMs: number; readonly promise: Promise<OmniHealthResult> }
>();

/**
 * Return true if a health check failure or error indicates a connection-level
 * outage (stopped container, closed port, wrong service on port) rather than a
 * busy Spanner Omni instance (`DEADLINE_EXCEEDED` after TCP connect, or
 * `NOT_SERVING` during DDL / `DropDatabase` compaction).
 */
export function isConnectionLevelHealthError(err: unknown): boolean {
  const errObj = err as { omniHealthCode?: OmniHealthFailureCode; message?: string };
  const code = errObj.omniHealthCode;
  if (
    code === 'ECONNREFUSED' ||
    code === 'NON_GRPC' ||
    code === 'UNIMPLEMENTED'
  ) {
    return true;
  }
  if (code === 'DEADLINE_EXCEEDED' || code === 'NOT_SERVING') {
    return false;
  }
  return /ECONNREFUSED|No connection established|Failed to connect|UNIMPLEMENTED|not speaking HTTP\/2 gRPC/i.test(
    String(errObj.message ?? err)
  );
}

/**
 * Decode protobuf wire-format `grpc.health.v1.HealthCheckResponse` (`ServingStatus status = 1;`).
 * Tag `0x08` (field 1, wire type 0 varint) followed by varint status:
 * 0 = UNKNOWN, 1 = SERVING, 2 = NOT_SERVING, 3 = SERVICE_UNKNOWN.
 */
function decodeHealthCheckResponse(buf: Buffer): number {
  return buf.length >= 2 && buf[0] === 0x08 ? buf[1]! : 0;
}

/**
 * Execute a single `/grpc.health.v1.Health/Check` unary RPC against a local
 * Spanner Omni endpoint with a bounded deadline (default 5s).
 */
export async function checkOmniHealth(
  endpointRaw: string,
  opts?: number | { timeoutMs?: number }
): Promise<OmniHealthResult> {
  const parsed = parseOmniEndpoint(endpointRaw);
  const timeoutMs =
    typeof opts === 'number'
      ? opts
      : opts?.timeoutMs ?? DEFAULT_OMNI_HEALTH_TIMEOUT_MS;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const grpc = require('google-gax').grpc as typeof import('@grpc/grpc-js');

  const target = parsed.host === '::1' ? `[::1]:${parsed.port}` : `${parsed.host}:${parsed.port}`;
  const client = new grpc.Client(target, grpc.credentials.createInsecure(), {
    'grpc.enable_http_proxy': 0,
  });

  const warnSuffix = parsed.portWarning ? ` Note: ${parsed.portWarning}` : '';

  return new Promise<OmniHealthResult>((resolve) => {
    let settled = false;
    const finish = (res: OmniHealthResult) => {
      /* v8 ignore if -- @preserve */
      if (settled) return;
      settled = true;
      client.close();
      resolve(parsed.portWarning ? { ...res, portWarning: parsed.portWarning } : res);
    };

    /* v8 ignore start */
    const timer = setTimeout(() => {
      finish({
        ok: false,
        status: 'ERROR',
        code: 'DEADLINE_EXCEEDED',
        endpoint: parsed.normalized,
        message:
          `Timed out after ${timeoutMs}ms waiting for local Spanner Omni (omni @ ${parsed.normalized}) (DEADLINE_EXCEEDED). ` +
          `Check that the local Spanner Omni container is running and responsive (\`docker ps\`, \`docker logs <container>\`).` +
          warnSuffix,
      });
    }, timeoutMs + 100);
    /* v8 ignore stop */

    client.makeUnaryRequest(
      '/grpc.health.v1.Health/Check',
      (x: Buffer) => x,
      (x: Buffer) => x,
      Buffer.alloc(0),
      new grpc.Metadata(),
      { deadline: Date.now() + timeoutMs },
      (err: (Error & { code?: number; details?: string }) | null, response?: Buffer) => {
        clearTimeout(timer);
        if (!err && response) {
          const status = decodeHealthCheckResponse(response);
          if (status === 1) {
            finish({
              ok: true,
              status: 'SERVING',
              endpoint: parsed.normalized,
            });
            return;
          }
          finish({
            ok: false,
            status: 'NOT_SERVING',
            code: 'NOT_SERVING',
            endpoint: parsed.normalized,
            message:
              `Local Spanner Omni (omni @ ${parsed.normalized}) is still starting up or unhealthy (NOT_SERVING). ` +
              `Wait a few seconds and retry, or inspect container logs with \`docker logs <container>\`.` +
              warnSuffix,
          });
          return;
        }

        const grpcCode = err!.code;
        const details = String(err!.details || err!.message);

        if (grpcCode === 12 || /UNIMPLEMENTED/i.test(details)) {
          finish({
            ok: false,
            status: 'ERROR',
            code: 'UNIMPLEMENTED',
            endpoint: parsed.normalized,
            message:
              `Endpoint ${parsed.normalized} (omni @ ${parsed.normalized}) answered gRPC but does not implement grpc.health.v1.Health/Check (UNIMPLEMENTED) — wrong service on port ${parsed.port}. ` +
              `Spanner Omni always enables gRPC Health on its gRPC port (default 15000).` +
              warnSuffix,
          });
          return;
        }

        if (/Protocol error|NGHTTP2|Expected HTTP\/2|HPE_|Parse Error/i.test(details)) {
          finish({
            ok: false,
            status: 'ERROR',
            code: 'NON_GRPC',
            endpoint: parsed.normalized,
            message:
              `Endpoint ${parsed.normalized} (omni @ ${parsed.normalized}) is not speaking HTTP/2 gRPC (non-gRPC service on port ${parsed.port}). ` +
              `Use Spanner Omni's gRPC port (default 15000).` +
              warnSuffix,
          });
          return;
        }

        if (/ECONNREFUSED|No connection established|Failed to connect/i.test(details)) {
          finish({
            ok: false,
            status: 'ERROR',
            code: 'ECONNREFUSED',
            endpoint: parsed.normalized,
            message:
              `Could not connect to local Spanner Omni (omni @ ${parsed.normalized}) (ECONNREFUSED). ` +
              `Make sure the local Spanner Omni Docker container is running (\`docker ps\`), or if you just started the container (\`docker run -d ...\`), wait a few seconds for port ${parsed.port} to open and retry.` +
              warnSuffix,
          });
          return;
        }

        if (grpcCode === 4 || /DEADLINE_EXCEEDED|Deadline exceeded/i.test(details)) {
          finish({
            ok: false,
            status: 'ERROR',
            code: 'DEADLINE_EXCEEDED',
            endpoint: parsed.normalized,
            message:
              `Timed out after ${timeoutMs}ms waiting for local Spanner Omni (omni @ ${parsed.normalized}) (DEADLINE_EXCEEDED). ` +
              `Check that the local Spanner Omni container is running and responsive (\`docker ps\`, \`docker logs <container>\`).` +
              warnSuffix,
          });
          return;
        }

        /* v8 ignore start */
        finish({
          ok: false,
          status: 'ERROR',
          code: 'UNAVAILABLE',
          endpoint: parsed.normalized,
          message:
            `Could not reach local Spanner Omni (omni @ ${parsed.normalized}): ${details}. ` +
            `Check that the local Spanner Omni Docker container is running (\`docker ps\`).` +
            warnSuffix,
        });
        /* v8 ignore stop */
      }
    );
  });
}

/**
 * Invalidate the process-level Omni health cache (all endpoints when `endpointRaw`
 * is omitted, or a single normalized `(host, port)`).
 */
export function invalidateOmniHealthCache(endpointRaw?: string): void {
  if (!endpointRaw) {
    healthyEndpoints.clear();
    inFlightHealthChecks.clear();
    return;
  }
  const { normalized } = parseOmniEndpoint(endpointRaw);
  healthyEndpoints.delete(normalized);
  inFlightHealthChecks.delete(normalized);
}

/**
 * Ensure the given Omni endpoint has passed `/grpc.health.v1.Health/Check` in
 * this process (cached per `(host, port)` with a `1_000ms` TTL via
 * `DEFAULT_OMNI_HEALTH_CACHE_TTL_MS`, or until invalidated by an `UNAVAILABLE`
 * RPC failure or bypassed via `{ force: true }`). Concurrent callers share a
 * single in-flight probe per endpoint. Throws an `Error` with `code: 14` (or
 * `4` on deadline exceeded) if unhealthy.
 */
export async function ensureOmniHealthy(
  endpointRaw: string,
  opts?: number | { timeoutMs?: number; force?: boolean }
): Promise<OmniHealthResult> {
  const normalizedOpts = typeof opts === 'number' ? { timeoutMs: opts } : opts;
  const { normalized } = parseOmniEndpoint(endpointRaw);
  const cachedAt = healthyEndpoints.get(normalized);
  if (
    !normalizedOpts?.force &&
    cachedAt !== undefined &&
    Date.now() - cachedAt < DEFAULT_OMNI_HEALTH_CACHE_TTL_MS
  ) {
    return { ok: true, status: 'SERVING', endpoint: normalized };
  }

  const effectiveTimeoutMs = normalizedOpts?.timeoutMs ?? DEFAULT_OMNI_HEALTH_TIMEOUT_MS;
  const existing = inFlightHealthChecks.get(normalized);
  let pending: Promise<OmniHealthResult>;
  if (existing && existing.timeoutMs >= effectiveTimeoutMs) {
    pending = existing.promise;
  } else {
    const promise = checkOmniHealth(normalized, { timeoutMs: effectiveTimeoutMs }).finally(() => {
      if (inFlightHealthChecks.get(normalized)?.promise === promise) {
        inFlightHealthChecks.delete(normalized);
      }
    });
    inFlightHealthChecks.set(normalized, { timeoutMs: effectiveTimeoutMs, promise });
    pending = promise;
  }

  const res = await pending;
  if (res.ok) {
    healthyEndpoints.set(normalized, Date.now());
    return res;
  }

  healthyEndpoints.delete(normalized);
  const err = Object.assign(new Error(res.message), {
    code: res.code === 'DEADLINE_EXCEEDED' ? 4 : 14,
    omniHealthCode: res.code,
    endpoint: normalized,
  });
  throw err;
}

function isUnavailableLikeError(err: unknown): boolean {
  const errObj = err as { code?: number; grpcCode?: number; message?: string };
  if (errObj.code === 14 || errObj.grpcCode === 14) return true;
  return /UNAVAILABLE|ECONNREFUSED|ECONNRESET|socket hang up|RST_STREAM/i.test(
    String(errObj.message ?? err)
  );
}

/**
 * Record an RPC error from an Omni client; if the error is `UNAVAILABLE` or a
 * broken local socket, invalidates the cached health check for `endpoint` so
 * the next operation re-runs `/grpc.health.v1.Health/Check`.
 */
export function recordOmniRpcError(endpointRaw: string, err: unknown): void {
  if (isUnavailableLikeError(err)) {
    invalidateOmniHealthCache(endpointRaw);
  }
}

/**
 * Profile-level health gate for owned store and preflight code: when `profile`
 * targets local Spanner Omni (and no fake Spanner module is injected for unit
 * tests), runs `ensureOmniHealthy(profile.endpoint, opts)`. Fails fast ONLY on
 * connection-level failures (`ECONNREFUSED`, `"No connection established"`,
 * `NON_GRPC`, `UNIMPLEMENTED`). Treats `DEADLINE_EXCEEDED` (TCP open, no reply)
 * and `NOT_SERVING` as "busy" so the caller proceeds with the Spanner RPC under
 * its own deadline without caching the endpoint as healthy.
 */
export async function ensureProfileHealthy(
  profile: SpannerConnectionProfile,
  opts?: { timeoutMs?: number }
): Promise<void> {
  if (profile.backend === 'omni' && !isFakeSpannerModuleInjected()) {
    try {
      await ensureOmniHealthy(profile.endpoint, opts);
    } catch (err) {
      if (isConnectionLevelHealthError(err)) {
        throw err;
      }
    }
  }
}

/**
 * Profile-level RPC error hook: when `profile` targets local Spanner Omni,
 * invalidates the cached health check on `UNAVAILABLE` / broken socket errors.
 */
export function recordProfileRpcError(profile: SpannerConnectionProfile, err: unknown): void {
  if (profile.backend === 'omni') {
    recordOmniRpcError(profile.endpoint, err);
  }
}

/**
 * Guard an in-flight Spanner RPC against a local Spanner Omni container that
 * stops mid-session while `google-gax` is stuck in `UNAVAILABLE` retry backoff
 * up to `RPC_TIMEOUT_MS` (120s). If `op()` takes longer than 1.2s on an Omni
 * profile, probes `ensureOmniHealthy(profile.endpoint, { force: true, timeoutMs: 1_500 })`
 * and fails fast ONLY on connection-level failures (`ECONNREFUSED`,
 * `"No connection established"`, `NON_GRPC`, `UNIMPLEMENTED`). When Omni is
 * merely busy (`DEADLINE_EXCEEDED` or `NOT_SERVING`), keeps waiting for `op()`
 * and re-probes periodically.
 */
export async function withOmniHealthWatch<T>(
  profile: SpannerConnectionProfile,
  op: () => Promise<T>
): Promise<T> {
  if (profile.backend !== 'omni' || isFakeSpannerModuleInjected()) {
    return op();
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer!: ReturnType<typeof setTimeout>;

    const scheduleProbe = (delayMs: number) => {
      /* v8 ignore if -- @preserve */
      if (settled) return;
      const nextDelayMs = Math.min(5_000, Math.round(delayMs * 1.75));
      timer = setTimeout(() => {
        /* v8 ignore if -- @preserve */
        if (settled) return;
        ensureOmniHealthy(profile.endpoint, { force: true, timeoutMs: 1_500 }).then(
          () => {
            scheduleProbe(nextDelayMs);
          },
          (healthErr) => {
            /* v8 ignore if -- @preserve */
            if (settled) return;
            if (isConnectionLevelHealthError(healthErr)) {
              settled = true;
              reject(healthErr);
              return;
            }
            // Busy (DEADLINE_EXCEEDED or NOT_SERVING): keep waiting for op()
            // and re-probe with gentle backoff (capped at 5s).
            scheduleProbe(nextDelayMs);
          }
        );
      }, delayMs);
      timer.unref();
    };

    scheduleProbe(1_200);

    op().then(
      (val) => {
        /* v8 ignore if -- @preserve */
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        /* v8 ignore if -- @preserve */
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// ---------------------------------------------------------------------------
// GAX clientConfig (write deadlines for Commit and BatchWrite)
// ---------------------------------------------------------------------------

function writeDeadlineMethods(): Record<string, unknown> {
  const ms = Math.max(1_000, Number(process.env.SPANNERCG_WRITE_DEADLINE_MS ?? 120_000) || 120_000);
  return {
    Commit: { timeout_millis: ms },
    BatchWrite: { timeout_millis: ms },
  };
}

function buildWriteDeadlineClientConfig(): Record<string, unknown> {
  return {
    interfaces: {
      'google.spanner.v1.Spanner': {
        methods: writeDeadlineMethods(),
      },
    },
  };
}

export interface CreateSpannerClientOptions {
  mod?: SpannerModule;
  env?: NodeJS.ProcessEnv;
}

/**
 * Construct a `@google-cloud/spanner` client from a validated
 * `SpannerConnectionProfile`.
 */
export function createSpannerClient(
  profileInput: SpannerConnectionProfile | { backend: 'omni'; endpoint: string; project?: 'default'; instance?: 'default' },
  opts?: CreateSpannerClientOptions
): SpannerClient {
  const env = opts?.env ?? process.env;
  const mod = opts?.mod ?? loadSpannerModule();
  const profile = toConnectionProfile(profileInput);

  if (profile.backend === 'omni') {
    const muxEnv = env.GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS?.trim().toLowerCase();
    if (muxEnv === 'false') {
      throw new SpannerConfigError(
        'Spanner Omni supports multiplexed sessions only; unset GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS (or set it to "true").'
      );
    }

    const parsed = parseOmniEndpoint(profile.endpoint);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const gax = require('google-gax') as { grpc: { credentials: { createInsecure(): unknown } } };

    // google-gax builds the gRPC target string as `${servicePath}:${port}`
    // (node_modules/google-gax/build/src/grpc.js). IPv6 loopback must be
    // bracketed (`[::1]`) so `@grpc/grpc-js` splitHostPort parses `[::1]:15000`
    // into host `::1` and port `15000`.
    const apiEndpoint = parsed.host === '::1' ? '[::1]' : parsed.host;

    const client = new mod.Spanner({
      projectId: 'default',
      apiEndpoint,
      port: parsed.port,
      sslCreds: gax.grpc.credentials.createInsecure(),
      disableBuiltInMetrics: true,
      userAgent: SPANNERCG_USER_AGENT,
      clientConfig: buildWriteDeadlineClientConfig(),
      // Corporate environments often export http_proxy / https_proxy, which
      // would otherwise route plaintext loopback gRPC through an HTTP proxy.
      'grpc.enable_http_proxy': 0,
    });
    (client as { profile?: SpannerConnectionProfile }).profile = profile;
    return client;
  }

  const client = new mod.Spanner({
    ...(profile.project ? { projectId: profile.project } : {}),
    userAgent: SPANNERCG_USER_AGENT,
    clientConfig: buildWriteDeadlineClientConfig(),
  });
  (client as { profile?: SpannerConnectionProfile }).profile = profile;
  return client;
}

/**
 * Convenience wrapper accepting a pre-loaded `SpannerModule` and coordinate
 * fields, routing through `createSpannerClient`.
 */
export function loadSpannerClient(
  mod: SpannerModule,
  gcpProjectId?: string,
  endpoint?: string
): SpannerClient {
  const profile = toConnectionProfile(
    endpoint
      ? { backend: 'omni', endpoint }
      : { backend: 'cloud', instance: 'default', project: gcpProjectId }
  );
  return createSpannerClient(profile, { mod });
}

