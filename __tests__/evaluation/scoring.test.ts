/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import CodeGraph from '../../src/index';
import { describe, expect, it } from 'vitest';
import type { Node, Subgraph } from '../../src/types';
import { scoreFindRelevantContext, scoreSearchNodes } from './scoring';
import { testCases } from './test-cases';
import type { ExpectedPath } from './types';

const path: ExpectedPath = { from: 'Cart::checkout', to: 'Storage::persist', kinds: ['calls'] };
const text = ['checkout() {', '  validate()', '}', 'validate() { persist() }', 'persist() {}'].join('\n');
const file = { text, indexedHash: createHash('sha256').update(text).digest('hex') };
const sources = { revision: 'fixture-revision', files: new Map([['app.ts', file]]) };

function symbol(qualifiedName: string, startLine: number, endLine = startLine): Node {
  const name = qualifiedName.split('::').pop()!;
  return {
    id: name, name, qualifiedName, kind: 'method', language: 'typescript',
    filePath: 'app.ts', startLine, endLine, startColumn: 0, endColumn: 1, updatedAt: 1,
  };
}
function fixture(): Subgraph {
  const nodes = [symbol(path.from, 1, 3), symbol('Cart::validate', 4), symbol(path.to, 5)];
  return {
    nodes: new Map(nodes.map(n => [n.id, n])),
    edges: [
      { source: 'checkout', target: 'validate', kind: 'calls', line: 2 },
      { source: 'validate', target: 'persist', kind: 'calls', line: 4 },
    ],
    roots: ['checkout'],
  };
}
function score(graph: Subgraph) {
  return scoreFindRelevantContext('test', ['checkout', 'persist'], graph, 2, sources, path);
}

describe('evidence-aware retrieval evaluation', () => {
  it('computes reciprocal rank from the first hit, independently of expected-label order', () => {
    const hits = ['other', 'Beta', 'Alpha'].map(name => ({ node: { name }, score: 1 }));
    for (const expected of [['Alpha', 'Beta'], ['Beta', 'Alpha']]) {
      expect(scoreSearchNodes('query', expected, hits, 2).mrr).toBe(0.5);
    }
  });

  it('does not let name recall pass the existing transport relationship case', () => {
    const tc = testCases.find(t => t.id === 'explore-transport-search')!;
    const graph = fixture();
    graph.edges = [];
    graph.nodes = new Map(tc.expectedSymbols.map(name => [name, symbol(name, 1)]));
    const result = scoreFindRelevantContext(tc.id, tc.expectedSymbols, graph, 1);
    expect(result.recall).toBe(1);
    expect(result.pass).toBe(false);
  });

  it('accepts a directed chain with exact identities, revision hashes, source ranges and sites', () => {
    const result = score(fixture());
    expect(result.outcome).toBe('pass');
    expect(result.path?.map(n => n.qualifiedName)).toEqual(['Cart::checkout', 'Cart::validate', 'Storage::persist']);
    expect(result.path?.map(n => n.viaLine)).toEqual([undefined, 2, 4]);
  });

  it.each(['disconnected', 'backwards', 'wrong kind', 'same-name decoy', 'wrong line', 'invalid range'])(
    'rejects a %s answer even at full recall', variant => {
      const graph = fixture();
      if (variant === 'disconnected') graph.edges.length = 0;
      if (variant === 'backwards') graph.edges[0] = { source: 'validate', target: 'checkout', line: 4, kind: 'calls' };
      if (variant === 'wrong kind') graph.edges[1]!.kind = 'references';
      if (variant === 'same-name decoy') graph.nodes.get('persist')!.qualifiedName = 'Other::persist';
      if (variant === 'wrong line') graph.edges[0]!.line = 3;
      if (variant === 'invalid range') graph.nodes.get('persist')!.endLine = 9;
      expect(score(graph)).toMatchObject({ recall: 1, pass: false, outcome: 'fail' });
    });

  it('rejects a similarly named target at the cited site', () => {
    const changed = text.replace('validate() { persist()', 'validate() { persistLater()');
    const indexedHash = createHash('sha256').update(changed).digest('hex');
    const input = { ...sources, files: new Map([['app.ts', { text: changed, indexedHash }]]) };
    expect(scoreFindRelevantContext('test', ['checkout'], fixture(), 2, input, path).pass).toBe(false);
  });

  it('rejects a graph built from different file bytes', () => {
    const stale = { ...sources, files: new Map([['app.ts', { ...file, text: text + '\n' }]]) };
    expect(scoreFindRelevantContext('test', ['checkout'], fixture(), 2, stale, path).pass).toBe(false);
  });

  it('marks truncated or unavailable evidence unknown, never a success', () => {
    const partial = score({ ...fixture(), truncated: true });
    expect(partial).toMatchObject({ pass: false, outcome: 'unknown' });
    expect(partial.path).toEqual(score(fixture()).path);
    expect(score({ ...fixture(), edges: [], truncated: true }).path).toBeUndefined();
    expect(scoreFindRelevantContext('test', ['checkout'], fixture(), 2, undefined, path).outcome).toBe('unknown');
  });

  it('propagates a full traversal budget from real retrieval to the evaluator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cg-truncated-'));
    try {
      writeFileSync(join(dir, 'api.ts'), 'export function createCart() { return storeCart(); }\nfunction storeCart() {}');
      const cg = CodeGraph.initSync(dir);
      try {
        await cg.indexAll();
        const capped = await cg.findRelevantContext('createCart', { maxNodes: 1 });
        expect(capped.truncated).toBe(true);
        expect(scoreFindRelevantContext('test', ['createCart'], capped, 1).outcome).toBe('unknown');
      } finally { cg.destroy(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not infer measured execution from static test, fixture or example paths', () => {
    const graph = fixture();
    for (const filePath of ['examples/cart.ts', 'fixtures/cart.ts', 'benchmarks/load.ts', 'tests/cart.test.ts']) {
      graph.nodes.set(filePath, { ...symbol(filePath, 1), filePath });
    }
    expect(score(graph).evidence).toEqual({
      examples: ['examples/cart.ts'], fixtures: ['fixtures/cart.ts'], benchmarks: ['benchmarks/load.ts'],
      testCandidates: ['tests/cart.test.ts'], executedTests: null,
    });
  });
});
