/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Deterministic failure-injection seams for the §6 failure-domain suite
 * (implementation plan phase 4). Compiled in, env-gated, inert in
 * production:
 *
 * - SPANNERCG_TEST_CRASH_AT="<point>[:n]" — process.exit(43) the nth time
 *   the labeled point is reached (default n=1). Tests fork the REAL CLI and
 *   assert on the corpse; exit code 43 distinguishes an injected crash from
 *   a genuine failure.
 * - SPANNERCG_TEST_HOLD_AT="<point>" — on reaching the point, write
 *   `<root>/.cg-hold-reached` and wait until `<root>/.cg-hold-release`
 *   exists. The wait is an async poll, so heartbeats keep flowing — the
 *   zombie rig then SIGSTOPs the held process (freezing timers with
 *   everything else), lets the TTL lapse, runs the successor, SIGCONTs the
 *   zombie, and releases the hold; the zombie's next fence read finds the
 *   newer epoch.
 *
 * Points wired (fused wrapper): after-claim, after-plan, graph-slab,
 * between-pushes, registry-request, before-commit.
 */
import * as fs from 'fs';
import * as path from 'path';

const arrivals = new Map<string, number>();

export async function testSeam(point: string, projectRoot: string): Promise<void> {
  const crash = process.env.SPANNERCG_TEST_CRASH_AT;
  if (crash) {
    const [p, nStr] = crash.split(':');
    if (p === point) {
      const n = Math.max(1, Number(nStr ?? 1));
      const seen = (arrivals.get(point) ?? 0) + 1;
      arrivals.set(point, seen);
      if (seen >= n) process.exit(43);
    }
  }
  const hold = process.env.SPANNERCG_TEST_HOLD_AT;
  if (hold === point) {
    const reached = path.join(projectRoot, '.cg-hold-reached');
    const release = path.join(projectRoot, '.cg-hold-release');
    fs.writeFileSync(reached, point);
    // Poll asynchronously; SIGSTOP is what actually freezes the process.
    for (;;) {
      if (fs.existsSync(release)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
