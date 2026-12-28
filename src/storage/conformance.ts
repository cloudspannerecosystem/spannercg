/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Compile-time conformance checks (no runtime code). `tsc` fails if the
 * Spanner implementations stop satisfying the engine-neutral contracts, which
 * is the gate that keeps a second engine honest.
 */

import type { SpannerStore } from '../db/spanner-store';
import type { PostgresStore } from '../db/postgres-store';
import type { GraphStore } from '../db/driver';
import type { RegistryStore } from '../registry/registry-store';
import type { JobLedger } from '../registry/job-ledger';
import type { PostgresRegistryStore } from '../registry/postgres-registry-store';
import type { PgJobLedger } from '../registry/postgres-job-ledger';
import type { RemoteGraphStore, WriteSink, HydrationSource, TraversalOps } from './remote-graph';
import type { IRegistryStore, IJobLedger } from './registry';

type Assert<T extends true> = T;

export type SpannerStoreIsRemoteGraphStore = Assert<SpannerStore extends RemoteGraphStore ? true : false>;
export type RemoteGraphStoreIsGraphStore = Assert<RemoteGraphStore extends GraphStore ? true : false>;
export type RemoteGraphStoreIsWriteSink = Assert<RemoteGraphStore extends WriteSink ? true : false>;
export type RemoteGraphStoreIsHydrationSource = Assert<RemoteGraphStore extends HydrationSource ? true : false>;
export type RemoteGraphStoreIsTraversalOps = Assert<RemoteGraphStore extends TraversalOps ? true : false>;
export type RegistryStoreIsIRegistryStore = Assert<RegistryStore extends IRegistryStore ? true : false>;
export type JobLedgerIsIJobLedger = Assert<JobLedger extends IJobLedger ? true : false>;
export type PostgresStoreIsRemoteGraphStore = Assert<PostgresStore extends RemoteGraphStore ? true : false>;
export type PostgresRegistryStoreIsIRegistryStore = Assert<PostgresRegistryStore extends IRegistryStore ? true : false>;
export type PgJobLedgerIsIJobLedger = Assert<PgJobLedger extends IJobLedger ? true : false>;
