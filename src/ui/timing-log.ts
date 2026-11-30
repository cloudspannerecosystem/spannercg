/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Engineering instrumentation gate. The pipeline's stage-timing lines
 * ([push-timing] and friends) are for people developing THIS package —
 * a user running `index`/`sync` should see a short plain-language story,
 * not internals. Opt in with SPANNERCG_TIMING=1, or --verbose on the
 * command (which sets SPANNERCG_VERBOSE=1). Perf runbooks that parse the
 * timing lines must set one of these.
 */
export function timingEnabled(): boolean {
  return process.env.SPANNERCG_TIMING === '1' || process.env.SPANNERCG_VERBOSE === '1';
}

export function tlog(line: string): void {
  if (timingEnabled()) console.log(line);
}
