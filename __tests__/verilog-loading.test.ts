/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { copyFileSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { expect, it, vi } from 'vitest';
import { Language as WasmLanguage } from 'web-tree-sitter';
import { isGrammarLoaded, readGrammarWasmBytes } from '../src/extraction/grammars';
import { ParseWorkerPool } from '../src/extraction/parse-pool';
import { temporaryGraph } from './helpers/temporary-graph';

// Run separately from the extractor suite, which preloads the parser.
it('defers the Verilog grammar until a .v file contains RTL, including on sync', async () => {
  const { graph, dir } = temporaryGraph();
  const file = join(dir, 'oddr.v');
  writeFileSync(file, 'Theorem ok : True. Proof. exact I. Qed.');
  expect(isGrammarLoaded('verilog')).toBe(false);
  expect(await graph.indexAll()).toMatchObject({ filesErrored: 0, filesSkipped: 1 });
  expect(isGrammarLoaded('verilog')).toBe(false);
  writeFileSync(file, 'Theorem still_ok : True. Proof. exact I. Qed.');
  await graph.sync();
  expect(isGrammarLoaded('verilog')).toBe(false);
  copyFileSync(join(__dirname, 'fixtures/verilog/oddr.v'), file);
  await graph.sync();
  expect(isGrammarLoaded('verilog')).toBe(true);
  expect((await graph.getNodesByKind('class')).map(n => n.name)).toEqual(['oddr']);
});

it('loads the grammar once for concurrent first requests in a worker', async () => {
  vi.resetModules();
  const grammars = await import('../src/extraction/grammars');
  await grammars.initGrammars();
  const load = vi.spyOn(WasmLanguage, 'load');
  try {
    await Promise.all([
      grammars.loadGrammarsForLanguages(['verilog']),
      grammars.loadGrammarsForLanguages(['verilog']),
    ]);
    expect(grammars.isGrammarLoaded('verilog')).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    load.mockRestore();
  }
});

it('indexes RTL through the compiled pool without loading the grammar on the main thread', async () => {
  // Only the built package has parse-worker.js. CI builds before Vitest.
  const { CodeGraph } = require('../dist') as typeof import('../src');
  const grammars = require('../dist/extraction/grammars') as typeof import('../src/extraction/grammars');
  const { graph, dir } = temporaryGraph(CodeGraph);
  for (const file of ['ssio_ddr_out.v', 'oddr.v']) {
    copyFileSync(join(__dirname, 'fixtures/verilog', file), join(dir, file));
  }
  expect(grammars.isGrammarLoaded('verilog')).toBe(false);
  expect(await graph.indexAll()).toMatchObject({ filesIndexed: 2, filesErrored: 0 });
  const parent = (await graph.getNodesByKind('class')).find(n => n.name === 'ssio_ddr_out')!;
  const edges = (await graph.getOutgoingEdges(parent.id)).filter(e => e.kind === 'instantiates');
  expect(edges).toHaveLength(2);
  expect(grammars.isGrammarLoaded('verilog')).toBe(false);
}, 30000);

it('loads SystemVerilog on demand in a real TypeScript worker', async () => {
  const pool = new ParseWorkerPool({
    size: 1, languages: ['typescript'],
    workerScriptPath: join(__dirname, '../dist/extraction/parse-worker.js'),
  });
  try {
    const filePath = '13.3--task.sv';
    const content = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests', filePath), 'utf8');
    const grammarBuffers = await readGrammarWasmBytes(['verilog']);
    const rtl = await pool.requestParse({ language: 'verilog', filePath, content, grammarBuffers });
    expect(rtl.errors).toEqual([]);
    expect(rtl.nodes.some(n => n.qualifiedName === 'top::mytask')).toBe(true);
    const ts = await pool.requestParse({
      language: 'typescript', filePath: 'fixture.ts', content: 'export function example() {}',
    });
    expect(ts.errors).toEqual([]);
    // The optional native kernel can defer decoding TypeScript nodes to the store.
    expect(ts.kernelCounts?.nodes ?? ts.nodes.length).toBeGreaterThan(0);
  } finally {
    await pool.destroy();
  }
});
