/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { traceEndpointPath } from '../src/graph/endpoint-path';
import { StaticSubgraphStore } from '../src/db/static-subgraph';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import type { Edge, Node } from '../src/types';

function symbol(id: string): Node {
  return {
    id, name: id, filePath: id + '.ts', kind: 'function', language: 'typescript', qualifiedName: id,
    startLine: 1, endLine: 4, startColumn: 0, endColumn: 1, updatedAt: 1,
  };
}
function call(source: string, target: string, provenance: Edge['provenance'] = 'scip'): Edge {
  return { source, target, kind: 'calls', line: 2, provenance };
}

function graph(edges: Edge[]) {
  const ids = new Set(edges.flatMap(e => [e.source, e.target]));
  const store = new StaticSubgraphStore([...ids].map(symbol), edges);
  return {
    getNodesByIdsBatched: vi.fn((keys: string[]) => store.getNodesByIds(keys)),
    getEdgesForNodesBatched: vi.fn(async (keys: string[], direction: 'outgoing' | 'incoming') => {
      const grouped = new Map<string, Edge[]>(keys.map(id => [id, []]));
      for (const edge of await store.getEdgesForNodes(keys, direction)) {
        grouped.get(direction === 'outgoing' ? edge.source : edge.target)!.push(edge);
      }
      return grouped;
    }),
  };
}

const from = symbol('checkout'), to = symbol('persist');
const chain = [call('checkout', 'validate'), call('validate', 'reserve'), call('reserve', 'persist')];

describe('directed endpoint traces', () => {
  it('crosses unnamed steps, bypassing a heuristic shortcut, irrelevant references and cycles', async () => {
    const g = graph([
      call(from.id, to.id, 'heuristic'), call('reserve', from.id),
      { ...call(from.id, to.id), kind: 'references' }, ...chain,
    ]);
    const { path } = await traceEndpointPath(g, from, to);
    expect(path?.map(step => step.node.id)).toEqual(['checkout', 'validate', 'reserve', 'persist']);
    expect(path?.slice(1).map(step => step.edge)).toEqual(chain);
    expect(g.getEdgesForNodesBatched.mock.calls.some(([, d]) => d === 'incoming')).toBe(true);
    expect(g.getNodesByIdsBatched).toHaveBeenCalledTimes(1);
    expect(g.getNodesByIdsBatched).toHaveBeenCalledWith(['validate', 'reserve']);
  });

  it('does not run backwards or connect endpoints through a shared callee', async () => {
    expect((await traceEndpointPath(graph(chain), to, from)).path).toBeNull();
    const g = graph([call(from.id, 'common'), call(to.id, 'common')]);
    expect((await traceEndpointPath(g, from, to)).path).toBeNull();
  });

  it('accepts a mixed path without changing its provenance', async () => {
    const links = [...chain];
    links[1] = call('validate', 'reserve', 'tree-sitter');
    const { path } = await traceEndpointPath(graph(links), from, to);
    expect(path?.slice(1).map(step => step.edge)).toEqual(links);
  });

  it('keeps the hop limit inclusive and reports a longer chain as bounded', async () => {
    const links = Array.from({ length: 8 }, (_, i) => call(String(i), String(i + 1)));
    const g = graph(links);
    expect((await traceEndpointPath(g, symbol('0'), symbol('7'))).path).toHaveLength(8);
    expect((await traceEndpointPath(g, symbol('0'), symbol('8'))).note).toContain('within 7 hops');
  });

  it('stops on a wide frontier without hydrating 1,500 symbols', async () => {
    const g = graph(Array.from({ length: 1500 }, (_, i) => call(from.id, 'branch' + i)));
    expect((await traceEndpointPath(g, from, to)).note).toContain('incomplete');
    expect(g.getNodesByIdsBatched).not.toHaveBeenCalled();
  });

  it('reports an incomplete path if a witness is missing during hydration', async () => {
    const g = graph(chain);
    g.getNodesByIdsBatched.mockResolvedValueOnce(new Map());
    expect((await traceEndpointPath(g, from, to)).note).toContain('missing definition');
  });

  it('returns all four steps with call sites from an actual local explore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cg-flow-'));
    try {
      writeFileSync(join(dir, 'flow.ts'), [
        'export function checkout() { return validate(); }',
        'function validate() { return reserve(); }',
        'function reserve() { return persist(); }',
        'export function persist() { return 1; }',
      ].join('\n'));
      const cg = CodeGraph.initSync(dir, { config: { include: ['**/*.ts'], exclude: [] } });
      try {
        await cg.indexAll();
        const result = await new ToolHandler(cg).execute('spannercg_explore', { query: 'checkout persist' });
        const text = result.content[0].text;
        expect(text).toMatch(/1\. checkout[\s\S]*2\. validate[\s\S]*3\. reserve[\s\S]*4\. persist/);
        for (const line of [1, 2, 3]) expect(text).toContain('@flow.ts:' + line);
        expect(text).not.toContain('[SCIP]');
      } finally {
        cg.destroy();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
