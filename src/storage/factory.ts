/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Entry points that open a remote graph store.
 *
 * Callers used to construct `SpannerStore` directly. Going through the factory
 * means the engine is chosen in one place, and callers hold the engine-neutral
 * {@link RemoteGraphStore} type. Spanner (Cloud
 * Spanner or local Omni) and PostgreSQL are supported. The `pg` driver itself
 * is loaded lazily inside postgres-client.ts, so Spanner-only runs never load it.
 *
 * This is the one file under src/storage/ allowed a runtime import of a
 * concrete store (architecture-guards).
 */

import type { SpannerBackendConfig } from '../db/spanner-config';
import {
  isPostgresBackendConfig, isPgRegistryTarget, pgPasswordFromEnv,
  type PostgresBackendConfig, type PgRegistryBackendConfig,
} from '../db/pg-config';
import type { RegistryBackendConfig } from '../db/spanner-config';
import type { IRegistryStore, IJobLedger } from './registry';
import { PostgresRegistryStore } from '../registry/postgres-registry-store';
import { PgJobLedger } from '../registry/postgres-job-ledger';
import { SpannerStore } from '../db/spanner-store';
import { PostgresStore } from '../db/postgres-store';
import { openOrCreateSpannerStore } from '../db/spanner-push';
import type { RemoteGraphStore, RemoteBackendConfig } from './remote-graph';

function pgOptions(): { password?: string } {
  const password = pgPasswordFromEnv();
  return password === undefined ? {} : { password };
}

/** Open an existing graph store (does not create or probe it). */
export function openGraphStore(cfg: RemoteBackendConfig): RemoteGraphStore {
  if (isPostgresBackendConfig(cfg)) return PostgresStore.open(cfg as PostgresBackendConfig, pgOptions());
  return SpannerStore.open(cfg as SpannerBackendConfig);
}

/** Create the graph store; fails if it already exists. */
export async function createGraphStore(cfg: RemoteBackendConfig): Promise<RemoteGraphStore> {
  if (isPostgresBackendConfig(cfg)) return PostgresStore.create(cfg as PostgresBackendConfig, pgOptions());
  return SpannerStore.create(cfg as SpannerBackendConfig);
}

/** Open the graph store, creating it first if it does not exist (writer-mode entry point). */
export async function openOrCreateGraphStore(cfg: RemoteBackendConfig): Promise<RemoteGraphStore> {
  if (isPostgresBackendConfig(cfg)) return PostgresStore.openOrCreate(cfg as PostgresBackendConfig, pgOptions());
  return openOrCreateSpannerStore(cfg as SpannerBackendConfig);
}

/** The graph's name in the registry (`repos.graph_database`): a Spanner database id or a PostgreSQL schema. */
export function graphNameOf(cfg: RemoteBackendConfig): string {
  return isPostgresBackendConfig(cfg) ? cfg.schema : (cfg as SpannerBackendConfig).database;
}

/** What `spannercg` writes a repo's registry to: Spanner coordinates or a PostgreSQL profile, plus repo identity. */
export type RegistryTarget = RegistryBackendConfig | PgRegistryBackendConfig;

/** Open the registry store (bootstrapping it if absent) together with the job ledger over it. */
export async function openOrCreateRegistry(target: RegistryTarget): Promise<{ store: IRegistryStore; ledger: IJobLedger }> {
  if (isPgRegistryTarget(target)) {
    const store = await PostgresRegistryStore.openOrCreate(target.conn, target.password === undefined ? {} : { password: target.password });
    return { store, ledger: new PgJobLedger(store) };
  }
  const { RegistryStore } = await import('../registry/registry-store');
  const { JobLedger } = await import('../registry/job-ledger');
  const store = await RegistryStore.openOrCreate(target as RegistryBackendConfig);
  return { store, ledger: new JobLedger(store) };
}

/** Open the registry read-only (no bootstrap) — for guidance checks that must not create anything. */
export async function openRegistryReader(target: RegistryTarget): Promise<IRegistryStore> {
  if (isPgRegistryTarget(target)) {
    return PostgresRegistryStore.open(target.conn, target.password === undefined ? {} : { password: target.password });
  }
  const { RegistryStore } = await import('../registry/registry-store');
  const { fromConnectionProfile, toConnectionProfile } = await import('../db/connection-profile');
  const t = target as RegistryBackendConfig;
  return RegistryStore.open({ ...fromConnectionProfile(toConnectionProfile(t)), database: t.database });
}
