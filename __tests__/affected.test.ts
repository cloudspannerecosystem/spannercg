/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, expect, it } from 'vitest';
import { affectedTests } from '../src/graph/affected';

const isTest = (file: string) => file.endsWith('.test.ts');
type Graph = Record<string, string[]>;

// Reference implementation of the original independent walks.
function reference(graph: Graph, roots: string[], depth: number) {
  const tests = new Set<string>();
  const traversed = new Set<string>();
  for (const root of roots) {
    const seen = new Set([root]);
    const queue = [{ file: root, distance: 0 }];
    for (const { file, distance } of queue) {
      if (isTest(file)) tests.add(file);
      else if (distance < depth) {
        for (const next of graph[file] ?? []) {
          if (seen.has(next)) continue;
          seen.add(next);
          traversed.add(next);
          queue.push({ file: next, distance: distance + 1 });
        }
      }
    }
  }
  return { affectedTests: [...tests].sort(), totalDependentsTraversed: traversed.size };
}

describe('affectedTests', () => {
  it('reads each shared dependency once and stops at matching files', async () => {
    const roots = Array.from({ length: 256 }, (_, i) => 'lib' + i);
    const calls: string[] = [];
    const result = await affectedTests([...roots, 'lib0', 'z.spec'], 5, f => f.endsWith('.spec'), async file => {
      calls.push(file);
      return file === 'hub' ? ['b.spec', 'a.spec'] : ['hub'];
    });
    expect(calls).toEqual([...roots, 'hub']);
    expect(result).toEqual({ affectedTests: ['a.spec', 'b.spec', 'z.spec'], totalDependentsTraversed: 3 });
  });

  it('counts a changed file reached through a cycle only from a different root', async () => {
    const graph: Graph = { a: ['hub'], b: ['hub'], hub: ['a'] };
    const run = (roots: string[]) => affectedTests(roots, 2, isTest, async f => graph[f] ?? []);
    expect((await run(['a'])).totalDependentsTraversed).toBe(1);
    expect((await run(['a', 'b'])).totalDependentsTraversed).toBe(2);
  });

  it('matches independent walks on every directed graph of three sources', async () => {
    const files = ['a', 'b', 'c'];
    const edges = files.flatMap(from => files.filter(to => to !== from).map(to => ({ from, to })));
    for (let mask = 0; mask < 2 ** edges.length; mask++) {
      const graph: Graph = { a: [], b: ['b.test.ts'], c: ['c.test.ts'] };
      edges.forEach(({ from, to }, i) => {
        if (mask & (1 << i)) graph[from]!.push(to);
      });
      for (const roots of [['a'], ['a', 'b'], ['c', 'b', 'a'], ['a', 'a', 'b.test.ts']]) {
        for (let depth = 0; depth <= 3; depth++) {
          const result = await affectedTests(roots, depth, isTest, async f => graph[f] ?? []);
          expect(result, JSON.stringify({ graph, roots, depth })).toEqual(reference(graph, roots, depth));
        }
      }
    }
  });
});
