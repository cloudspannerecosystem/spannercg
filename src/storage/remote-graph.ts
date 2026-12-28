/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Engine-neutral contracts for a remote (shared) graph store.
 *
 * `GraphStore` (../db/driver.ts) covers only the read/serve seam. A remote
 * backend also has to support the indexing write path, stateless-sync
 * hydration and the server-side traversal operations. Those surfaces used to
 * be reachable only through the concrete `SpannerStore` class; this module
 * names them so a second engine (PostgreSQL) can implement them.
 *
 * The types are DERIVED from `SpannerStore` with `Pick`/`Omit`, the same way
 * `GraphStore` is derived from `QueryBuilder`: each method keeps its exact
 * parameter and return types, so the contracts and the implementation cannot
 * drift apart (`tsc` is the gate, see ./conformance.ts). No `@google-cloud/spanner`
 * or `pg` import is allowed in this directory (architecture-guards).
 */

import type { SpannerStore } from '../db/spanner-store';
import type { GraphStore } from '../db/driver';
import type { SpannerBackendConfig } from '../db/spanner-config';
import type { PostgresBackendConfig } from '../db/pg-config';

/** Coordinates of a remote graph: Spanner (Cloud or Omni) or PostgreSQL. */
export type RemoteBackendConfig = SpannerBackendConfig | PostgresBackendConfig;

/**
 * Indexing write path: the methods the push pipeline (spanner-push*.ts,
 * index.ts `pushToSpanner`) calls on the store, plus the metadata
 * compare-and-set the writer fence relies on.
 *
 * `addSplitPoints` is an OPTIONAL capability (Spanner pre-splits tablets before
 * a bulk load); engines that have no equivalent simply omit it.
 */
export type WriteSink = Pick<
  SpannerStore,
  | 'getAllFiles'
  | 'hasAnyGraphRows'
  | 'filterPathsWithRemoteNodes'
  | 'deleteFiles'
  | 'storeFileBundles'
  | 'putFileContents'
  | 'insertEdges'
  | 'getMetadata'
  | 'setMetadata'
  | 'casMetadata'
  | 'stampMetadataAtomic'
  | 'scipCoverageExists'
  | 'close'
> & {
  /** Optional capability: pre-split storage before a bulk load (Spanner only). */
  addSplitPoints?: SpannerStore['addSplitPoints'];
};

/** Reads used to rebuild a local working set from the remote graph (stateless sync). */
export type HydrationSource = Pick<
  SpannerStore,
  | 'streamNodesByIds'
  | 'streamNodesByNames'
  | 'streamNodesByFilePaths'
  | 'streamVerifiedOverridesBySourceIds'
  | 'getNodesByFilePaths'
  | 'getMethodsOfClasses'
  | 'getIncomingEdgesForFiles'
  | 'getImplementsEdgesByTargetNames'
  | 'getFailedRefsByTails'
  | 'getEdgesBySourceFiles'
  | 'getAllFiles'
>;

/**
 * Server-side traversal operations. The `gql*` prefix is historical (Spanner
 * property-graph queries); other engines implement them with joins or
 * recursive CTEs. `BatchingStore.gqlCall` rejects when the inner store lacks
 * one, so every remote engine must provide all nine.
 */
export type TraversalOps = Pick<
  SpannerStore,
  | 'gqlFlowWitnesses'
  | 'gqlFlowWitnessesMulti'
  | 'gqlNeighborhoodIds'
  | 'gqlNeighborhoodIdsMulti'
  | 'gqlDirectedClosureIds'
  | 'gqlSupertypeImplCounts'
  | 'gqlImplementerCounts'
  | 'gqlSynthEdges'
  | 'gqlHeuristicTouchIds'
>;

/** Members of the Spanner implementation that are not part of the engine-neutral contract. */
type EngineSpecific = 'dropDatabase' | 'addSplitPoints';

/**
 * Everything the serve and push paths use from a remote graph store.
 * `dropGraph` is the engine-neutral name for dropping a repo's graph
 * (`dropDatabase` on Spanner, `DROP SCHEMA ... CASCADE` on PostgreSQL).
 */
export type RemoteGraphStore = Omit<SpannerStore, EngineSpecific> & {
  dropGraph(): Promise<void>;
  /** Optional capability: pre-split storage before a bulk load (Spanner only). */
  addSplitPoints?: SpannerStore['addSplitPoints'];
};

/** The compile-time relationship that keeps the pieces consistent. */
export type RemoteGraphStoreParts = GraphStore & WriteSink & HydrationSource & TraversalOps;
