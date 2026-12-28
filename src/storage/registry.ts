/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Engine-neutral contracts for the registry (repo directory, cross-repo symbol
 * index) and the job ledger (single-writer coordination).
 *
 * Derived from the existing classes with `Pick` (see ./remote-graph.ts for the
 * rationale). `runTransaction` is intentionally absent from
 * {@link IRegistryStore}: it leaks Spanner's read-write transaction type, and
 * only `JobLedger` uses it. A PostgreSQL ledger takes its own pool instead.
 */

import type { RegistryStore } from '../registry/registry-store';
import type { JobLedger } from '../registry/job-ledger';

/** The registry methods used by the CLI, router, attach resolver, push and drop-repo. */
export type IRegistryStore = Pick<
  RegistryStore,
  | 'ensureRepo'
  | 'getRepo'
  | 'getRepoHeadSha'
  | 'listRepos'
  | 'listRecentJobs'
  | 'getJobEvents'
  | 'getRegistryFiles'
  | 'getExistingSymbolKeys'
  | 'pushFileBundles'
  | 'purgeRepo'
  | 'countRepoData'
  | 'lookupSymbol'
  | 'dropDatabase'
  | 'close'
>;

/**
 * The single-writer job state machine. `JobLedger` (Spanner) keeps its own
 * transaction code; another engine supplies its own implementation and shares
 * the pure decision rules in `src/registry/ledger-rules.ts`.
 */
export type IJobLedger = Pick<
  JobLedger,
  | 'claim'
  | 'transition'
  | 'heartbeat'
  | 'persistPlannedFiles'
  | 'fail'
  | 'commitPoint'
  | 'fastForwardEpoch'
>;
