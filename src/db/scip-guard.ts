/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Run-level SCIP downgrade guard evaluated at the Spanner publish boundary.
 *
 * Rule: if the shared Spanner graph carries compiler-verified (SCIP) coverage,
 * any publishing run without `--scip` is refused with `ScipGuardError` (CLI
 * exit code 1) unless `--no-scip-guard` explicitly acknowledges the downgrade
 * for that run.
 */

export class ScipGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScipGuardError';
  }
}

export function isScipGuardError(err: unknown): err is ScipGuardError {
  return err instanceof ScipGuardError || (err instanceof Error && err.name === 'ScipGuardError');
}

export interface ScipCoverageProbe {
  scipCoverageExists(): Promise<boolean>;
}

/**
 * Refuse a publish when the remote graph carries SCIP coverage and this run
 * did not supply `--scip`, unless `--no-scip-guard` (`acknowledged`) is set.
 *
 * Probe failures (e.g. a brand-new or not-yet-created database) fail open so
 * the caller's normal missing-DB / transport handling runs cleanly.
 */
export async function assertScipRunPolicy(
  store: ScipCoverageProbe,
  run: { scipSupplied: boolean; acknowledged?: boolean }
): Promise<void> {
  if (run.scipSupplied || run.acknowledged) return;
  const remoteCovered = await store.scipCoverageExists().catch(() => false);
  if (!remoteCovered) return;

  throw new ScipGuardError(
    'Refusing to update: the remote codebase knowledge was built with compiler-verified data (SCIP), ' +
    'and this run did not apply a --scip artifact — updating would silently downgrade verified results to best-effort matching. ' +
    'Re-run with --scip <artifact>, or pass --no-scip-guard to accept the downgrade for this run.'
  );
}
