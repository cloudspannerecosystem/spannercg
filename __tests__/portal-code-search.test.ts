/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Portal code search — snippet-block math (context, merge, caps), match
 * finding (word-boundary vs substring), autocomplete assembly, and the full
 * searchSymbol flow over a faked store.
 */
import { describe, it, expect } from 'vitest';
import {
  buildSnippetBlocks,
  findMatchLines,
  suggestSymbols,
  searchSymbol,
  getFileForViewer,
  buildSymbolGraph,
  expandCallers,
  popularSymbolHint,
  PAGE_SIZE,
  type CodeSearchStore,
  type SymbolGraph,
  type CallerExpansion,
} from '../src/portal/code-search';
import type { Node, Edge, SearchResult } from '../src/types';

function node(over: Partial<Node> & { id: string; name: string }): Node {
  return {
    kind: 'function', qualifiedName: over.name, filePath: 'src/a.c', language: 'c',
    startLine: 1, endLine: 2, startColumn: 0, endColumn: 0,
    ...over,
  } as Node;
}

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

describe('findMatchLines', () => {
  it('matches identifier symbols on word boundaries only', () => {
    const lines = ['dictFind(d, key);', 'dictFindByHash(d);', 'x = mydictFind;', '  dictFind '];
    expect(findMatchLines(lines, 'dictFind')).toEqual([0, 3]);
  });

  it('falls back to substring for non-identifier symbols', () => {
    const lines = ['a.operator[](1)', 'plain line'];
    expect(findMatchLines(lines, 'operator[]')).toEqual([0]);
  });
});

describe('buildSnippetBlocks', () => {
  it('shows 5 lines above and 4 below a match (10-line block)', () => {
    const lines = numbered(40);
    const [b] = buildSnippetBlocks(lines, [19]); // 0-based idx 19 = line 20
    expect(b!.startLine).toBe(15);
    expect(b!.lines).toHaveLength(10);           // lines 15..24
    expect(b!.lines[0]).toBe('line 15');
    expect(b!.lines[9]).toBe('line 24');
    expect(b!.matchLines).toEqual([20]);
  });

  it('clamps at file edges', () => {
    const lines = numbered(6);
    const [b] = buildSnippetBlocks(lines, [1]);
    expect(b!.startLine).toBe(1);
    expect(b!.lines).toHaveLength(6);
  });

  it('merges matches that fall inside one block window', () => {
    const lines = numbered(40);
    const blocks = buildSnippetBlocks(lines, [10, 12]); // both inside one 10-line window
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.matchLines).toEqual([11, 13]);
  });

  it('caps at 4 blocks and never overlaps consecutive blocks', () => {
    const lines = numbered(200);
    const blocks = buildSnippetBlocks(lines, [10, 40, 70, 100, 130, 160]);
    expect(blocks).toHaveLength(4);
    for (let i = 1; i < blocks.length; i++) {
      const prev = blocks[i - 1]!;
      expect(blocks[i]!.startLine).toBeGreaterThan(prev.startLine + prev.lines.length - 1);
    }
  });
});

function fakeStore(over: Partial<CodeSearchStore> = {}): CodeSearchStore {
  return {
    getNodesByName: async () => [],
    getNodesByNamePrefix: async () => [],
    searchNodes: async () => [],
    getIncomingEdges: async () => [],
    getNodesByIds: async () => new Map(),
    getFileContents: async () => new Map(),
    getTopCallTargets: async () => [],
    ...over,
  };
}

describe('suggestSymbols', () => {
  it('prefix hits rank first, deduped by name, file/import excluded', async () => {
    const store = fakeStore({
      getNodesByNamePrefix: async () => [
        node({ id: '1', name: 'dictFind' }),
        node({ id: '2', name: 'dictFind', kind: 'method' }),
        node({ id: '3', name: 'dictFindByHash' }),
        node({ id: '4', name: 'a.c', kind: 'file' }),
      ],
      searchNodes: async () => [
        { node: node({ id: '5', name: 'DictFinder' }), score: 1 } as SearchResult,
      ],
    });
    const items = await suggestSymbols(store, 'dictF');
    expect(items.map((i) => i.name)).toEqual(['dictFind', 'dictFindByHash', 'DictFinder']);
    expect(items[0]).toEqual({ name: 'dictFind', kinds: ['function', 'method'], count: 2 });
  });

  it('returns nothing for a blank prefix', async () => {
    expect(await suggestSymbols(fakeStore(), '  ')).toEqual([]);
  });
});

describe('searchSymbol', () => {
  const defFile = 'src/dict.c';
  const useFile = 'src/server.c';
  const defBody = ['/* dict */', 'int dictFind(dict *d) {', '  return probe(d);', '}', 'int other() { return dictFind(0); }'].join('\n');
  const useBody = ['#include "dict.h"', 'void handle() {', '  dictFind(d);', '}'].join('\n');

  function graphStore(): CodeSearchStore {
    return fakeStore({
      getNodesByName: async (name) =>
        name === 'dictFind' ? [node({ id: 'def1', name: 'dictFind', filePath: defFile, startLine: 2 })] : [],
      getIncomingEdges: async (id) =>
        id === 'def1' ? [{ source: 'caller1', target: 'def1', kind: 'calls' } as Edge] : [],
      getNodesByIds: async () => new Map([['caller1', node({ id: 'caller1', name: 'handle', filePath: useFile })]]),
      getFileContents: async (paths) => {
        const m = new Map<string, string>();
        for (const p of paths) m.set(p, p === defFile ? defBody : useBody);
        return m;
      },
    });
  }

  it('finds occurrences across definition and usage files, definition first', async () => {
    const r = await searchSymbol(graphStore(), 'dictFind');
    expect(r.symbol).toBe('dictFind');
    expect(r.kinds).toEqual(['function']);
    expect(r.definitions).toEqual([{ path: defFile, line: 2 }]);
    expect(r.files.map((f) => f.path)).toEqual([defFile, useFile]);
    expect(r.files[0]!.isDefinition).toBe(true);
    expect(r.files[0]!.occurrences).toBe(2); // declaration + local call
    expect(r.totalOccurrences).toBe(3);
    expect(r.files[0]!.blocks[0]!.matchLines).toContain(2);
  });

  it('resolves a near-miss query through similarity search', async () => {
    const store = fakeStore({
      getNodesByName: async (name) =>
        name === 'dictFind' ? [node({ id: 'def1', name: 'dictFind', filePath: defFile, startLine: 2 })] : [],
      searchNodes: async () => [{ node: node({ id: 'def1', name: 'dictFind', filePath: defFile }), score: 1 } as SearchResult],
      getFileContents: async () => new Map([[defFile, defBody]]),
    });
    const r = await searchSymbol(store, 'dictfind');
    expect(r.symbol).toBe('dictFind');
    expect(r.resolvedFrom).toBe('dictfind');
    expect(r.totalOccurrences).toBe(2);
  });

  it('reports empty (not an error) for an unknown symbol', async () => {
    const r = await searchSymbol(fakeStore(), 'nope');
    expect(r.files).toEqual([]);
    expect(r.totalOccurrences).toBe(0);
  });

  it('flags sourceUnavailable when no candidate body is stored', async () => {
    const store = fakeStore({
      getNodesByName: async () => [node({ id: 'def1', name: 'dictFind', filePath: defFile })],
      getFileContents: async () => new Map(), // repo pushed without stored source
    });
    const r = await searchSymbol(store, 'dictFind');
    expect(r.sourceUnavailable).toBe(true);
    expect(r.files).toEqual([]);
  });

  it('pages with a stable order: page 2 continues exactly where page 1 stopped', async () => {
    // 15 usage files, distinct occurrence counts, one definition file.
    const paths = Array.from({ length: 15 }, (_, i) => `src/u${String(i).padStart(2, '0')}.c`);
    const store = fakeStore({
      getNodesByName: async () => [node({ id: 'def1', name: 'dictFind', filePath: defFile, startLine: 2 })],
      getIncomingEdges: async () => paths.map((_, i) => ({ source: `c${i}`, target: 'def1', kind: 'calls' } as Edge)),
      getNodesByIds: async () => new Map(paths.map((p, i) => [`c${i}`, node({ id: `c${i}`, name: `f${i}`, filePath: p })])),
      getFileContents: async (req) => {
        const m = new Map<string, string>();
        for (const p of req) {
          if (p === defFile) { m.set(p, 'int dictFind(dict *d);'); continue; }
          const i = Number(p.slice(5, 7));
          // u00 gets 16 hits, u01 gets 15, … — strictly decreasing, unique
          m.set(p, Array.from({ length: 16 - i }, () => 'dictFind(x);').join('\n'));
        }
        return m;
      },
    });
    const p1 = await searchSymbol(store, 'dictFind', { offset: 0 });
    const p2 = await searchSymbol(store, 'dictFind', { offset: PAGE_SIZE });
    expect(p1.totalFiles).toBe(16);
    expect(p1.files).toHaveLength(PAGE_SIZE);
    expect(p2.files).toHaveLength(6);
    expect(p2.offset).toBe(PAGE_SIZE);
    // definition first, then strictly by count — and no overlap between pages
    expect(p1.files[0]!.path).toBe(defFile);
    const all = [...p1.files, ...p2.files].map((f) => f.path);
    expect(new Set(all).size).toBe(16);
    // re-running page 1 yields the identical order (stability)
    const p1again = await searchSymbol(store, 'dictFind', { offset: 0 });
    expect(p1again.files.map((f) => f.path)).toEqual(p1.files.map((f) => f.path));
  });
});

describe('buildSymbolGraph', () => {
  it('function symbol → calls mode with callers grouped by node (count + call-site line)', async () => {
    const store = fakeStore({
      getNodesByName: async () => [node({ id: 'fn1', name: 'dictFind', filePath: 'src/dict.c', startLine: 270 })],
      getIncomingEdges: async (id, kinds) => {
        expect(id).toBe('fn1');
        expect(kinds).toEqual(['calls']);
        return [
          { source: 'a', target: 'fn1', kind: 'calls', line: 10 } as Edge,
          { source: 'a', target: 'fn1', kind: 'calls', line: 40 } as Edge,
          { source: 'b', target: 'fn1', kind: 'calls', line: 7 } as Edge,
          { source: 'fn1', target: 'fn1', kind: 'calls', line: 280 } as Edge, // recursion
        ];
      },
      getNodesByIds: async () => new Map([
        ['a', node({ id: 'a', name: 'handleGet', qualifiedName: 'server.handleGet', filePath: 'src/server.c' })],
        ['b', node({ id: 'b', name: 'aclCheck', filePath: 'src/acl.c' })],
      ]),
    });
    const g = await buildSymbolGraph(store, 'dictFind') as SymbolGraph;
    expect(g.mode).toBe('calls');
    expect(g.root).toMatchObject({ id: 'fn1', name: 'dictFind', filePath: 'src/dict.c', line: 270 });
    expect(g.recursive).toBe(true);
    expect(g.callers).toEqual([
      { id: 'a', name: 'handleGet', qualifiedName: 'server.handleGet', kind: 'function', filePath: 'src/server.c', line: 10, count: 2 },
      { id: 'b', name: 'aclCheck', qualifiedName: 'aclCheck', kind: 'function', filePath: 'src/acl.c', line: 7, count: 1 },
    ]);
  });

  it('type symbol → refs mode: referencing FILES aggregated across all same-name defs; type outranks function', async () => {
    const body = ['#include "x.h"', 'static robj *o;', 'robj *make(void) {', '  return o;', '}'].join('\n');
    const queried: string[] = [];
    const store = fakeStore({
      getNodesByName: async () => [
        node({ id: 'fnX', name: 'robj', kind: 'function', filePath: 'src/helper.c' }),
        node({ id: 'st1', name: 'robj', kind: 'struct', filePath: 'src/server.h', startLine: 900 }),
      ],
      getIncomingEdges: async (id, kinds) => {
        queried.push(id);
        expect(kinds).toContain('references');
        if (id !== 'st1') return [];
        return [
          { source: 'u1', target: 'st1', kind: 'references', line: 2 } as Edge,
          { source: 'u2', target: 'st1', kind: 'references', line: 3 } as Edge,
        ];
      },
      getNodesByIds: async () => new Map([
        ['u1', node({ id: 'u1', name: 'o', kind: 'variable', filePath: 'src/object.c' })],
        ['u2', node({ id: 'u2', name: 'make', filePath: 'src/object.c' })],
      ]),
      getFileContents: async () => new Map([['src/object.c', body]]),
    });
    const g = await buildSymbolGraph(store, 'robj') as SymbolGraph;
    expect(g.mode).toBe('refs');
    expect(g.root.kind).toBe('struct'); // struct wins the root pick despite the header path
    expect(g.defCount).toBe(2);
    expect(queried.sort()).toEqual(['fnX', 'st1']); // BOTH defs walked
    expect(g.refFiles).toHaveLength(1);
    expect(g.refFiles[0]).toMatchObject({ path: 'src/object.c', count: 2, line: 2 });
    expect(g.refFiles[0]!.snippet!.lines).toContain('static robj *o;');
  });

  it('unions callers across every same-name definition (the twin-implementation trap)', async () => {
    const store = fakeStore({
      getNodesByName: async () => [
        node({ id: 'own', name: 'dictReplace', filePath: 'src/dict.c', startLine: 100 }),
        node({ id: 'vendored', name: 'dictReplace', filePath: 'deps/libvalkey/src/dict.c', startLine: 181 }),
      ],
      getIncomingEdges: async (id) => {
        if (id === 'own') return [
          { source: 'srvCaller', target: 'own', kind: 'calls', line: 9 } as Edge,
          { source: 'vendored', target: 'own', kind: 'calls', line: 1 } as Edge, // def-to-def: skipped
        ];
        return [{ source: 'libCaller', target: 'vendored', kind: 'calls', line: 4 } as Edge];
      },
      getNodesByIds: async (ids) =>
        new Map([...ids].map((id) => [id, node({ id, name: 'fn_' + id, filePath: 'src/x.c' })])),
    });
    const g = await buildSymbolGraph(store, 'dictReplace') as SymbolGraph;
    expect(g.mode).toBe('calls');
    expect(g.defCount).toBe(2);
    expect(g.callers.map((c) => c.id).sort()).toEqual(['libCaller', 'srvCaller']); // both sides present
    expect(g.recursive).toBe(false); // def-to-def edge is not recursion
  });

  it('answers a plain error for an unknown symbol', async () => {
    const g = await buildSymbolGraph(fakeStore(), 'nope');
    expect(g).toHaveProperty('error');
  });
});

describe('expandCallers', () => {
  it('expands strictly by node id — never touches name lookups', async () => {
    const store = fakeStore({
      getNodesByName: async () => { throw new Error('name lookup must not happen on expansion'); },
      searchNodes: async () => { throw new Error('similarity must not happen on expansion'); },
      getIncomingEdges: async (id) => (id === 'a' ? [{ source: 'z', target: 'a', kind: 'calls', line: 5 } as Edge] : []),
      getNodesByIds: async (ids) =>
        new Map([...ids].map((id) => [id, node({ id, name: 'n' + id, filePath: 'src/z.c' })])),
    });
    const x = await expandCallers(store, 'a') as CallerExpansion;
    expect(x.id).toBe('a');
    expect(x.callers).toHaveLength(1);
    expect(x.callers[0]).toMatchObject({ id: 'z', name: 'nz', line: 5, count: 1 });
  });

  it('reports a vanished node plainly', async () => {
    const x = await expandCallers(fakeStore(), 'gone');
    expect(x).toHaveProperty('error');
  });
});

describe('popularSymbolHint', () => {
  it('picks the most-called plainly-named function, preferring the repo\'s own code over vendored', async () => {
    const store = fakeStore({
      getTopCallTargets: async () => [
        { id: 't1', count: 500 }, // a struct — not a callable example
        { id: 't2', count: 400 }, // pathological name — skipped
        { id: 't3', count: 300 }, // vendored — only a fallback
        { id: 't4', count: 200 },
      ],
      getNodesByIds: async () => new Map([
        ['t1', node({ id: 't1', name: 'dict', kind: 'struct' })],
        ['t2', node({ id: 't2', name: 'x'.repeat(40) })],
        ['t3', node({ id: 't3', name: 'malloc_printf', filePath: 'deps/jemalloc/src/malloc_io.c' })],
        ['t4', node({ id: 't4', name: 'lookupCommand', filePath: 'src/server.c' })],
      ]),
    });
    expect(await popularSymbolHint(store)).toBe('lookupCommand'); // own code beats bigger vendored count
    expect(await popularSymbolHint(fakeStore())).toBeNull();
  });
});

describe('getFileForViewer', () => {
  it('returns the stored body with the symbol match lines', async () => {
    const store = fakeStore({
      getFileContents: async () => new Map([['src/a.c', 'int a;\ndictFind(x);\nint b;\ndictFind(y);']]),
    });
    const v = await getFileForViewer(store, 'src/a.c', 'dictFind');
    expect(v.content).toContain('dictFind(x);');
    expect(v.matchLines).toEqual([2, 4]);
    expect(v.truncated).toBe(false);
  });

  it('answers content:null when no body is stored', async () => {
    const v = await getFileForViewer(fakeStore(), 'src/missing.c', 'x');
    expect(v.content).toBeNull();
    expect(v.matchLines).toEqual([]);
  });
});
