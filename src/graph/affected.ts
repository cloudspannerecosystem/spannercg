/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/** Walk towards matching tests, sharing reads across all changed files. */
export async function affectedTests(
  changedFiles: string[],
  maxDepth: number,
  isTest: (file: string) => boolean,
  dependents: (file: string) => Promise<string[]>,
): Promise<{ affectedTests: string[]; totalDependentsTraversed: number }> {
  const tests = new Set<string>();
  const traversed = new Set<string>();
  const origins = new Map<string, Set<string>>();
  const edges = new Map<string, string[]>();
  const queue: Array<{ file: string; origin: string; depth: number }> = [];

  function visit(file: string, origin: string, depth: number): void {
    // The old per-root walk counts a changed file only if another root reaches it.
    if (file !== origin) traversed.add(file);
    if (isTest(file)) {
      tests.add(file);
      return;
    }
    if (depth >= maxDepth) return;

    // BFS gives us the two nearest distinct roots. For any downstream file
    // at least one differs from that file, so no third root can add a result.
    const seen = origins.get(file) ?? new Set<string>();
    if (seen.size === 2 || seen.has(origin)) return;
    seen.add(origin);
    origins.set(file, seen);
    queue.push({ file, origin, depth });
  }

  for (const file of changedFiles) visit(file, file, 0);
  for (const { file, origin, depth } of queue) {
    const next = edges.get(file) ?? await dependents(file);
    if (changedFiles.length > 1) edges.set(file, next);
    for (const dep of next) visit(dep, origin, depth + 1);
  }

  return { affectedTests: [...tests].sort(), totalDependentsTraversed: traversed.size };
}
