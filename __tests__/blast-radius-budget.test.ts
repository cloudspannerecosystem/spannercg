/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { describe, expect, it, vi } from 'vitest';
import { BatchingStore } from '../src/db/batching-store';
import { StaticSubgraphStore } from '../src/db/static-subgraph';
import { GraphTraverser } from '../src/graph/traversal';
import { ToolHandler } from '../src/mcp/tools';
import { isTestFile, isTestSource } from '../src/search/query-utils';
import type CodeGraph from '../src/index';
import type { Edge, Node } from '../src/types';

function symbol(id: string, filePath = 'prod.ts'): Node {
  return {
    id, name: id, filePath, kind: 'function', language: 'typescript', qualifiedName: id,
    startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, updatedAt: 1,
  };
}

function tree(width: number, depth: number, testId?: string, cycle = false) {
  const root = symbol('checkout', 'checkout.ts');
  const nodes = [root], edges: Edge[] = [];
  let frontier = [root.id];
  for (let hop = 0; hop < depth; hop++) {
    const next: string[] = [];
    for (const target of frontier) {
      for (let i = 0; i < width; i++) {
        const source = target + i;
        nodes.push(symbol(source, source === testId ? 'tests/checkout.test.ts' : 'prod.ts'));
        edges.push({ source, target, kind: 'calls' });
        next.push(source);
      }
    }
    frontier = next;
  }

  if (cycle) edges.push({ source: root.id, target: frontier[0]!, kind: 'calls' });

  // Count results at the storage boundary, including the old closure replay's
  // second edge fetch. No wall-clock assertions or live service dependency.
  const counts = { edges: 0, nodes: 0, induced: 0 };
  const source = new StaticSubgraphStore(nodes, edges);
  const storage = Object.assign(source, {
    async findEdgesBetweenNodes(ids: string[]) {
      const set = new Set(ids);
      const rows = edges.filter(e => set.has(e.source) && set.has(e.target));
      counts.induced += rows.length;
      return rows;
    },
  });
  const readEdges = storage.getEdgesForNodes.bind(storage);
  const readNodes = storage.getNodesByIds.bind(storage);
  const edgeReads = vi.spyOn(storage, 'getEdgesForNodes').mockImplementation(async (...args) => {
    const rows = await readEdges(...args);
    counts.edges += rows.length;
    return rows;
  });
  vi.spyOn(storage, 'getNodesByIds').mockImplementation(async ids => {
    const rows = await readNodes(ids);
    counts.nodes += rows.size;
    return rows;
  });
  const batched = BatchingStore.forRequest(storage.asGraphStore());
  const graph = Object.assign(new GraphTraverser(batched), { getRemoteGraphOps: () => batched });
  const render = () => new ToolHandler(null)['buildBlastRadiusSection'](graph as unknown as CodeGraph, {
    roots: [root.id], nodes: new Map([[root.id, root]]), edges: [],
  });
  return { render, counts, edgeReads };
}

describe('bounded reverse traversal for test discovery', () => {
  it('stops at a direct test on a 1,111-node reverse tree', async () => {
    const { render, counts } = tree(10, 3, 'checkout0');
    expect(await render()).toBe([
      '**Blast radius — what depends on these (update/verify before editing)**',
      '',
      '- `checkout` (checkout.ts:1) — 10 callers in `prod.ts`; tests: `tests/checkout.test.ts`',
      '',
    ].join('\n'));
    expect(counts).toEqual({ edges: 10, nodes: 10, induced: 0 });
  });

  it('stops at the first level containing a test, batching all callers', async () => {
    const { render, counts, edgeReads } = tree(10, 3, 'checkout00');
    expect(await render()).toContain('tested via callers: `tests/checkout.test.ts`');
    expect(edgeReads).toHaveBeenCalledTimes(2);
    expect(counts).toEqual({ edges: 110, nodes: 110, induced: 0 });
  });

  it('does not revisit the root through a cycle', async () => {
    const { render, edgeReads } = tree(1, 1, undefined, true);
    expect(await render()).toContain('no tests found within 3 caller hops');
    expect(edgeReads.mock.calls.map(([ids]) => ids)).toEqual([['checkout'], ['checkout0']]);
  });

  it('applies the 64-lookup limit before reading further callers', async () => {
    const { render, edgeReads } = tree(80, 1);
    expect(await render()).toContain('test search incomplete (64-lookup limit)');
    expect(edgeReads.mock.calls.map(([ids]) => ids.length)).toEqual([1, 64]);
  });

  it('does not report absent tests on a failed direct or indirect lookup', async () => {
    const direct = tree(2, 2);
    direct.edgeReads.mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
    expect(await direct.render()).toContain('Test reachability unknown');
    const indirect = tree(2, 2);
    const read = indirect.edgeReads.getMockImplementation()!;
    indirect.edgeReads.mockImplementationOnce(read).mockRejectedValueOnce(new Error('read failed'));
    expect(await indirect.render()).toContain('test search incomplete (caller lookup failed)');
  });

  it.each(['examples/checkout.ts', 'demos/go.ts', 'tests/fixtures/x.py', 'benchmarks/foo.ts'])(
    'keeps %s downranked without using it as a test witness', file => {
      expect(isTestFile(file)).toBe(true);
      expect(isTestSource(file)).toBe(false);
    });
  it('preserves test-name matches inside Java package paths', () => {
    expect(isTestSource('com/example/FooTest.java')).toBe(true);
  });
});
