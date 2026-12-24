/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { execFileSync } from 'child_process';
import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { temporaryGraph } from './helpers/temporary-graph';
import { extractFromSource } from '../src/extraction';
import { ToolHandler } from '../src/mcp/tools';
import {
  detectLanguage, getLanguageDisplayName, getParser, isSourceFile, loadGrammarsForLanguages, readGrammarWasmBytes,
} from '../src/extraction/grammars';

function extractFixture(file: string) {
  const source = readFileSync(join(__dirname, 'fixtures/verilog', file), 'utf8');
  return extractFromSource(file, source);
}

// Exercise the built CLI, as in cli-version.test.ts. CI builds before Vitest.
function projectCli(dir: string) {
  return (cmd: string, symbol: string, ...flags: string[]) =>
    execFileSync(process.execPath, [join(__dirname, '../dist/bin/codegraph.js'), cmd, symbol, '-p', dir, ...flags], {
      encoding: 'utf8',
      env: { ...process.env, SPANNERCG_NO_DAEMON: '1', SPANNERCG_WASM_RELAUNCHED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
}

describe('Verilog and SystemVerilog', () => {
  beforeAll(async () => {
    const bytes = await readGrammarWasmBytes(['verilog']);
    expect(getLanguageDisplayName('verilog')).toBe('Verilog / SystemVerilog');
    await loadGrammarsForLanguages(['verilog'], bytes);
  });

  it('uses one worker-loadable grammar for sources and headers in both dialects', async () => {
    for (const file of ['top.v', 'defs.vh', 'bus.sv', 'types.svh']) {
      expect(detectLanguage(file)).toBe('verilog');
      expect(isSourceFile(file)).toBe(true);
    }
    const bytes = await readGrammarWasmBytes(['verilog']);
    expect(bytes.verilog).toBeInstanceOf(Uint8Array);
    expect(getParser('verilog')).not.toBeNull();
  });

  it('recognizes .v include fragments with standalone register, net or assignment lines', () => {
    const rtl = readFileSync(join(__dirname, 'fixtures/verilog/axis_eth_fcs.v'), 'utf8');
    for (const line of [73, 77, 79]) {
      expect(detectLanguage('fragment.v', rtl.split('\n')[line - 1])).toBe('verilog');
    }
    const assign = rtl.split('\n')[78]!.replace(' = ', ' =\n  ');
    expect.soft(detectLanguage('fragment.v', assign)).toBe('verilog');
    expect(detectLanguage('theory.v', 'Parameter width : nat.')).toBe('unknown');
    expect.soft(detectLanguage('proof.v', '(* outer (* inner *) endmodule *)\nDefinition x := 1.')).toBe('unknown');
  });

  it('skips Coq and V sources sharing .v unless the project explicitly selects Verilog', async () => {
    const { graph, dir } = temporaryGraph();
    for (const [file, source] of [
      ['proof.v', 'Theorem ok : True. Proof. exact I. Qed.'],
      ['program.v', 'module main\nfn main() { println("hi") }'],
      ['binding.v', 'module main\nfn main() {\n  assign := 1; println(assign)\n}'],
      ['notes.v', '(* endmodule *)\nTheorem ok : True. Proof. exact I. Qed.'],
      ['text.v', 'module main\n// endmodule\nfn main() { println("endmodule") }'],
      ['single.v', "module main\nfn main() { println('endmodule') }"],
      ['method.v', "module main\nstruct Item {}\npub fn (item Item) describe() string { return 'endmodule' }"],
    ] as const) {
      expect(detectLanguage(file, source)).toBe('unknown');
      expect(detectLanguage(file, source, { '.v': 'verilog' })).toBe('verilog');
      writeFileSync(join(dir, file), source);
    }
    copyFileSync(join(__dirname, 'fixtures/verilog/oddr.v'), join(dir, 'oddr.v'));
    const result = await graph.indexAll();
    expect(result.filesErrored).toBe(0);
    expect(result.filesSkipped).toBe(7);
    expect((await graph.getNodesByKind('file')).map(n => n.filePath)).toEqual(['oddr.v']);
  });

  it('drops stale module definitions when a .v file becomes non-RTL during sync', async () => {
    const { graph, dir } = temporaryGraph();
    const file = join(dir, 'oddr.v');
    copyFileSync(join(__dirname, 'fixtures/verilog/oddr.v'), file);
    await graph.indexAll();
    expect(await graph.getNodesByKind('class')).toHaveLength(1);
    writeFileSync(file, 'Theorem ok : True. Proof. exact I. Qed.');
    await graph.sync();
    expect(await graph.getNodesByKind('class')).toEqual([]);
    expect(await graph.getNodesByKind('file')).toEqual([]);
    expect(await graph.sync()).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
  });

  it('retains a complete module header when an assertion macro disrupts the body', () => {
    const result = extractFixture('ibex/prim_esc_sender.sv');
    const unit = result.nodes.find(n => n.kind === 'class' && n.name === 'prim_esc_sender');
    expect(unit?.decorators).toEqual(['module']);
    expect(result.nodes.some(n => n.qualifiedName === 'prim_esc_sender::ping_req_i')).toBe(true);
    expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
      fromNodeId: unit!.id, referenceKind: 'instantiates', referenceName: 'prim_sec_anchor_buf',
    }));
  });

  it('records one reference per parameterized instance at its own source position', () => {
    const result = extractFixture('ssio_ddr_out.v');
    const mod = result.nodes.find(n => n.kind === 'class' && n.name === 'ssio_ddr_out');
    expect(mod).toMatchObject({ language: 'verilog', startLine: 34 });
    // Keep the syntactic distinction until resolution picks a design unit.
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'instantiates')
      .map(r => [r.fromNodeId, r.referenceName, r.line, r.column])).toEqual([
      [mod!.id, 'oddr', 65, 0],
      [mod!.id, 'oddr', 77, 0],
    ]);
  });

  it('does not assign bind instances to the wrapper module or the file', () => {
    const source = readFileSync(join(__dirname, 'fixtures/verilog/ibex/core_ibex_fcov_bind.sv'), 'utf8');
    const bare = source.slice(source.indexOf('bind ibex_core'), source.lastIndexOf('endmodule'));
    for (const input of [source, bare]) {
      const tree = getParser('verilog')!.parse(input)!;
      try {
        expect(tree.rootNode.hasError).toBe(false);
      } finally {
        tree.delete();
      }
      const refs = extractFromSource('bind.sv', input).unresolvedReferences;
      expect.soft(refs.filter(r => r.referenceKind === 'instantiates')).toEqual([]);
    }
  });

  it('keeps two instances from one declaration on the same line', async () => {
    const { graph, dir } = temporaryGraph();
    const design = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/25.3-interface.sv'), 'utf8');
    const line = '   sub sub (.iface), sub2 (.iface);';
    writeFileSync(join(dir, 'top.sv'), design.replace('   sub sub (.iface);', line));
    await graph.indexAll();
    const top = (await graph.getNodesByKind('class')).find(n => n.name === 'top')!;
    const sub = (await graph.getNodesByKind('class')).find(n => n.name === 'sub')!;
    const sites = (await graph.getOutgoingEdges(top.id)).filter(e => e.target === sub.id);
    expect(sites).toHaveLength(2);
    expect(sites.every(e => e.kind === 'instantiates' && e.metadata?.verilogInstance)).toBe(true);
    expect(new Set(sites.map(e => e.line)).size).toBe(1);
    expect(sites.map(e => e.column).sort((a, b) => a! - b!)).toEqual([line.indexOf('sub ('), line.indexOf('sub2')]);
  });

  it.each(['declaration', 'reference'])('matches a simple design name with an escaped %s', async mode => {
    const { graph, dir } = temporaryGraph();
    const design = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/25.3-interface.sv'), 'utf8');
    // IEEE 1800 §5.6.1. The backslash and terminating whitespace are not part of the name.
    const source = mode === 'declaration'
      ? design.replace('module sub(', 'module \\sub (')
      : design.replace('sub sub (', '\\sub sub (');
    writeFileSync(join(dir, 'top.sv'), source);
    await graph.indexAll();
    const top = (await graph.getNodesByKind('class')).find(n => n.name === 'top')!;
    const edges = (await graph.getOutgoingEdges(top.id)).filter(e => e.metadata?.verilogInstance);
    const sub = (await graph.getNodesByKind('class')).find(n => n.name === 'sub');
    expect(sub).toBeDefined();
    expect(edges.map(e => e.target)).toContain(sub!.id);
  });

  it('indexes the packed variable without leaking its members into the module', () => {
    const result = extractFixture('sv-tests/7.2.1--basic-packed.sv');
    expect(result.nodes.filter(n => n.kind === 'field').map(n => n.qualifiedName)).toEqual(['top::p1']);
  });

  it('keeps case and punctuation inside escaped module names', async () => {
    const { graph, dir } = temporaryGraph();
    const design = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/25.3-interface.sv'), 'utf8');
    const source = design.replace('module sub(', 'module \\sub.x (').replace('sub sub (', '\\Sub.x sub (');
    const file = join(dir, 'top.sv');
    writeFileSync(file, source);
    await graph.indexAll();
    const top = (await graph.getNodesByKind('class')).find(n => n.name === 'top')!;
    const sub = (await graph.getNodesByKind('class')).find(n => n.name === 'sub.x')!;
    expect((await graph.getOutgoingEdges(top.id)).some(e => e.target === sub.id)).toBe(false);
    writeFileSync(file, source.replace('Sub.x', 'sub.x'));
    await graph.sync();
    expect(await graph.getOutgoingEdges(top.id)).toContainEqual(
      expect.objectContaining({ kind: 'instantiates', target: sub.id }),
    );
  });

  it('links modules across files as structural instances and preserves both sites', async () => {
    const { graph, dir } = temporaryGraph();
    for (const file of ['ssio_ddr_out.v', 'oddr.v']) {
      copyFileSync(join(__dirname, 'fixtures/verilog', file), join(dir, file));
    }
    await graph.indexAll();
    const modules = await graph.getNodesByKind('class');
    const parent = modules.find(n => n.name === 'ssio_ddr_out')!;
    const child = modules.find(n => n.name === 'oddr')!;
    const edges = (await graph.getOutgoingEdges(parent.id)).filter(e => e.target === child.id);
    expect(edges.map(e => [e.kind, e.line, e.metadata?.verilogInstance]).sort()).toEqual([
      ['instantiates', 65, true], ['instantiates', 77, true],
    ]);
    expect((await graph.getCallers(child.id)).map(c => c.node.id)).toEqual([parent.id]);
    expect((await graph.getCallees(parent.id)).map(c => c.node.id)).toEqual([child.id]);
    // The primitive ODDR in oddr.v is a different, case-sensitive name.
    expect((await graph.getOutgoingEdges(child.id)).some(e => e.target === child.id)).toBe(false);
  });

  it.each([
    { design: 'ssio_ddr_out.v', target: 'oddr.v', expected: [[65, false], [77, false]] },
    { design: 'axis_eth_fcs.v', target: 'lfsr.v', expected: [[98, true]] },
  ])('restores instance sites after deleting and re-adding $target', async ({ design, target, expected }) => {
    const { graph, dir } = temporaryGraph();
    const fixture = join(__dirname, 'fixtures/verilog');
    for (const file of [design, target]) copyFileSync(join(fixture, file), join(dir, file));
    await graph.indexAll();
    const parent = (await graph.getNodesByKind('class')).find(n => n.filePath === design)!;
    const sites = async () => (await graph.getOutgoingEdges(parent.id))
      .filter(e => e.kind === 'instantiates' && e.metadata?.verilogInstance)
      .map(e => [e.line, !!e.metadata?.verilogGenerate]).sort();
    expect(await sites()).toEqual(expected);
    rmSync(join(dir, target));
    await graph.sync();
    expect(await sites()).toEqual([]);
    copyFileSync(join(fixture, target), join(dir, target));
    await graph.sync();
    expect(await sites()).toEqual(expected);
  });

  it('marks a generate loop as one unevaluated instance site even after rebind', async () => {
    const { graph, dir } = temporaryGraph();
    for (const file of ['axis_eth_fcs.v', 'lfsr.v']) {
      copyFileSync(join(__dirname, 'fixtures/verilog', file), join(dir, file));
    }
    await graph.indexAll();
    const parent = (await graph.getNodesByKind('class')).find(n => n.name === 'axis_eth_fcs')!;
    const sites = async () => (await graph.getOutgoingEdges(parent.id))
      .filter(e => e.metadata?.verilogInstance)
      .map(e => [e.kind, e.line, e.metadata?.verilogGenerate]);
    expect(await sites()).toEqual([['instantiates', 98, true]]);
    const result = await new ToolHandler(graph).execute('spannercg_callees', { symbol: 'axis_eth_fcs' });
    expect(result.content[0]?.text).toContain('RTL instance (unevaluated generate)');
    const impact = await new ToolHandler(graph).execute('spannercg_impact', { symbol: 'lfsr' });
    expect(impact.content[0]?.text).toContain('may be inactive');
    expect(impact.content[0]?.text).toMatch(/axis_eth_fcs:\d+ \(includes unevaluated generate sites\)/);
    copyFileSync(join(dir, 'lfsr.v'), join(dir, 'second.v'));
    await graph.sync();
    expect(await sites()).toEqual([]);
    rmSync(join(dir, 'second.v'));
    await graph.sync();
    expect(await sites()).toEqual([['instantiates', 98, true]]);
  });

  it('does not label an uncalled TypeScript function as an RTL parent', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'util.ts'), 'export function uncalledFunction() {}');
    await graph.indexAll();
    const handler = new ToolHandler(graph);
    const result = await handler.execute('spannercg_explore', { query: 'uncalledFunction' });
    expect(result.content[0]?.text).toContain('uncalledFunction');
    expect(result.content[0]?.text).not.toContain('RTL instance');
  });

  it('labels hierarchy in MCP caller, callee and impact results', async () => {
    const { graph, dir } = temporaryGraph();
    for (const file of ['ssio_ddr_out.v', 'oddr.v']) {
      copyFileSync(join(__dirname, 'fixtures/verilog', file), join(dir, file));
    }
    await graph.indexAll();
    const handler = new ToolHandler(graph);
    const search = await handler.execute('spannercg_search', { query: 'oddr' });
    expect(search.content[0]?.text).toContain('**oddr** (RTL module');
    for (const [tool, symbol] of [
      ['spannercg_callers', 'oddr'], ['spannercg_callees', 'ssio_ddr_out'], ['spannercg_impact', 'oddr'],
    ] as const) {
      const result = await handler.execute(tool, { symbol });
      expect(result.content[0]?.text, tool).toContain('RTL instance');
    }
  });

  it('labels RTL in CLI text and JSON for hierarchy and impact', async () => {
    const { graph, dir } = temporaryGraph();
    for (const file of ['ssio_ddr_out.v', 'oddr.v', 'axis_eth_fcs.v', 'lfsr.v']) {
      copyFileSync(join(__dirname, 'fixtures/verilog', file), join(dir, file));
    }
    await graph.indexAll();
    const cli = projectCli(dir);
    for (const [cmd, symbol] of [['callers', 'oddr'], ['callees', 'ssio_ddr_out']] as const) {
      const listing = cli(cmd, symbol);
      expect(listing).toContain('RTL module');
      expect(listing).toContain('RTL instance (structural)');
      expect(JSON.parse(cli(cmd, symbol, '--json'))[cmd][0]).toMatchObject({
        kind: 'class', decorators: ['module'], relationship: 'RTL instance (structural)',
      });
    }
    const impact = cli('impact', 'oddr');
    expect(impact).toContain('RTL module');
    expect(impact).toContain('Port connectivity');
    expect(JSON.parse(cli('impact', 'oddr', '--json')).note).toContain('Port connectivity');
    expect(impact).not.toContain('unevaluated generate');
    const generated = JSON.parse(cli('impact', 'lfsr', '--json'));
    expect(generated.note).toContain('may be inactive');
    expect(generated.affected).toContainEqual(expect.objectContaining({
      name: 'axis_eth_fcs', decorators: ['module'], verilogGenerate: true,
    }));
  }, 30000);

  it('distinguishes structural relationships from invocations in node and explore output', async () => {
    const { graph, dir } = temporaryGraph();
    for (const file of ['ssio_ddr_out.v', 'oddr.v']) {
      copyFileSync(join(__dirname, 'fixtures/verilog', file), join(dir, file));
    }
    await graph.indexAll();
    const handler = new ToolHandler(graph);
    for (const symbol of ['ssio_ddr_out', 'oddr']) {
      const node = await handler.execute('spannercg_node', { symbol, includeCode: false });
      expect(node.content[0]?.text).toContain('RTL instance (structural)');
    }
    const result = await handler.execute('spannercg_explore', { query: 'ssio_ddr_out oddr' });
    expect(result.content[0]?.text).toContain('RTL instance');
  });

  it('keeps instance hierarchy out of execution flow alongside a task invocation', async () => {
    const { graph, dir } = temporaryGraph();
    const fixture = (file: string) => readFileSync(join(__dirname, 'fixtures/verilog/sv-tests', file), 'utf8');
    // Combine the two public top modules without changing the task or either instance.
    const task = fixture('13.3--task.sv');
    const design = fixture('25.3-interface.sv');
    writeFileSync(join(dir, 'mixed.sv'), design.replace(/endmodule\s*$/, task.slice(task.indexOf('task mytask'))));
    await graph.indexAll();
    const top = (await graph.getNodesByKind('class')).find(n => n.name === 'top')!;
    const init = (await graph.getNodesByKind('method')).find(n => n.name === 'initial#1')!;
    expect((await graph.getCallees(top.id)).map(c => c.node.name).sort()).toEqual(['sub', 'test_bus']);
    expect((await graph.getCallees(init.id)).map(c => c.node.name)).toEqual(['mytask']);
    const result = await new ToolHandler(graph).execute('spannercg_explore', { query: 'top sub test_bus mytask' });
    expect(result.content[0]?.text).toContain('mytask');
    expect(result.content[0]?.text).toContain('RTL instance');
    expect(result.content[0]?.text).not.toContain('Flow (call path');
  });

  it('keeps both instances unconditional inside a bare generate region', () => {
    const rtl = readFileSync(join(__dirname, 'fixtures/verilog/ssio_ddr_out.v'), 'utf8');
    const source = rtl.replace('oddr #(', 'generate\noddr #(').replace('endmodule', 'endgenerate\nendmodule');
    const sites = extractFromSource('ssio_ddr_out.v', source).unresolvedReferences.filter(r => r.referenceName === 'oddr');
    expect(sites.map(r => r.referenceKind)).toEqual(['instantiates', 'instantiates']);
  });

  it('retains generate warnings when a parent has both plain and generated sites', async () => {
    const { graph, dir } = temporaryGraph();
    const fixtures = join(__dirname, 'fixtures/verilog');
    copyFileSync(join(fixtures, 'oddr.v'), join(dir, 'oddr.v'));
    const rtl = readFileSync(join(fixtures, 'ssio_ddr_out.v'), 'utf8');
    const second = rtl.lastIndexOf('oddr #(');
    writeFileSync(join(dir, 'ssio_ddr_out.v'), rtl.slice(0, second) + 'generate if (WIDTH > 0) begin\n' +
      rtl.slice(second).replace('endmodule', 'end endgenerate\nendmodule'));
    await graph.indexAll();
    const top = (await graph.getNodesByKind('class')).find(n => n.name === 'ssio_ddr_out')!;
    const sites = (await graph.getOutgoingEdges(top.id)).filter(e => e.metadata?.verilogInstance);
    expect(sites.map(e => !!e.metadata?.verilogGenerate).sort()).toEqual([false, true]);
    const [summary] = await graph.getCallees(top.id);
    expect(summary!.edge.line).toBe(sites.find(e => e.metadata?.verilogGenerate)!.line);
    const handler = new ToolHandler(graph);
    const impact = await handler.execute('spannercg_impact', { symbol: 'oddr' });
    expect(impact.content[0]?.text).toMatch(/ssio_ddr_out:\d+ \(includes unevaluated generate sites\)/);
    const explore = await handler.execute('spannercg_explore', { query: 'oddr' });
    expect(explore.content[0]?.text).toContain('RTL instance parent (includes unevaluated generate sites');
    const cli = projectCli(dir);
    expect(cli('impact', 'oddr')).toMatch(/ssio_ddr_out:\d+ \(includes unevaluated generate sites\)/);
    for (const [cmd, symbol] of [['callers', 'oddr'], ['callees', 'ssio_ddr_out']] as const) {
      const rows = JSON.parse(cli(cmd, symbol, '--json'))[cmd];
      expect(rows).toHaveLength(1);
      expect.soft(rows[0].relationship, cmd).toContain('structural and unevaluated generate');
      const result = await handler.execute(`spannercg_${cmd}`, { symbol });
      expect.soft(result.content[0]?.text, cmd).toContain('structural and unevaluated generate');
    }
    // Only the summary is mixed. Each original site still has its own flags.
    const original = (await graph.getOutgoingEdges(top.id)).filter(e => e.metadata?.verilogInstance);
    expect(original.map(e => !!e.metadata?.verilogGenerate).sort()).toEqual([false, true]);
    expect(original.some(e => e.metadata?.verilogMixedSites)).toBe(false);
  }, 30000);

  it('indexes ANSI ports and a net without treating parameters or connections as fields', () => {
    const result = extractFixture('ssio_ddr_out.v');
    expect(result.nodes.filter(n => n.kind === 'field').map(n => n.qualifiedName)).toEqual(
      ['clk', 'clk90', 'input_d1', 'input_d2', 'output_clk', 'output_q', 'ref_clk']
        .map(name => 'ssio_ddr_out::' + name)
    );
  });

  it('keeps same-line ports with the same name distinct across modules', () => {
    const headers = ['oddr.v', 'ssio_ddr_out.v'].map(file => {
      const rtl = readFileSync(join(__dirname, 'fixtures/verilog', file), 'utf8');
      const header = rtl.match(/^module [^]*?\);/m)![0];
      return header.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ') + ' endmodule';
    });
    const result = extractFromSource('ports.v', headers.join(' '));
    const ports = result.nodes.filter(n => n.kind === 'field' && n.name === 'clk');
    expect(ports.map(n => n.qualifiedName)).toEqual(['oddr::clk', 'ssio_ddr_out::clk']);
    expect(ports[0]!.id).not.toBe(ports[1]!.id);
  });

  it('attaches data declarations to interfaces and interface ports to modules', () => {
    const result = extractFixture('sv-tests/25.3-interface.sv');
    expect(result.nodes.map(n => [n.kind, n.qualifiedName])).toEqual(expect.arrayContaining([
      ['interface', 'test_bus'],
      ['field', 'test_bus::test_pad'],
      ['field', 'sub::iface'],
    ]));
  });

  it('keeps non-ANSI ports once when an output is redeclared as logic', () => {
    const result = extractFixture('sv-tests/10.6.1--assign-deassign.sv');
    expect(result.nodes.filter(n => n.kind === 'field').map(n => n.name).sort())
      .toEqual(['clk', 'clr', 'd', 'q', 'set']);
  });

  it('matches an escaped non-ANSI port to its unescaped declaration', () => {
    const file = 'sv-tests/10.6.1--assign-deassign.sv';
    const source = readFileSync(join(__dirname, 'fixtures/verilog', file), 'utf8')
      .replace('clk, q,', 'clk, \\q ,');
    const result = extractFromSource(file, source);
    expect(result.nodes.filter(n => n.kind === 'field').map(n => n.name).sort())
      .toEqual(['clk', 'clr', 'd', 'q', 'set']);
  });

  it('keeps a single non-ANSI output when declared as a reg', () => {
    const file = 'sv-tests/10.6.1--assign-deassign.sv';
    const source = readFileSync(join(__dirname, 'fixtures/verilog', file), 'utf8')
      .replace('output q;\nlogic q;', 'output reg q;');
    expect(source).toContain('output reg q;');
    const result = extractFromSource(file, source);
    expect(result.nodes.filter(n => n.kind === 'field' && n.name === 'q')).toHaveLength(1);
  });

  it('keeps constructor and class fields, excluding process-local variables', () => {
    const result = extractFixture('sv-tests/8.7--constructor.sv');
    expect(result.nodes.map(n => [n.kind, n.qualifiedName])).toEqual(expect.arrayContaining([
      ['class', 'class_tb::test_cls'],
      ['method', 'class_tb::test_cls::new'],
      ['method', 'class_tb::initial#1'],
    ]));
    expect(result.nodes.filter(n => n.kind === 'field').map(n => n.qualifiedName))
      .toEqual(['class_tb::test_cls::a']);
  });

  it('keeps separate processes on one line and stable names across comment edits', async () => {
    const { graph, dir } = temporaryGraph();
    // Collapse only whitespace in the three adjacent always blocks of the MIT fixture.
    const source = readFileSync(join(__dirname, 'fixtures/verilog/oddr.v'), 'utf8')
      .replace(/always @[^]*?(?=assign q = q_reg;)/, blocks => blocks.replace(/\s+/g, ' '));
    const file = join(dir, 'oddr.v');
    const processes = extractFromSource('oddr.v', source).nodes.filter(n => n.kind === 'method');
    expect(processes).toHaveLength(3);
    expect(new Set(processes.map(n => n.startLine)).size).toBe(1);
    expect(new Set(processes.map(n => n.id)).size).toBe(3);
    writeFileSync(file, source);
    await graph.indexAll();
    const names = async () => (await graph.getNodesByKind('method')).map(n => n.qualifiedName).sort();
    const before = await names();
    expect(before).toHaveLength(3);
    writeFileSync(file, '// Shift all source lines.\n' + source);
    await graph.sync();
    expect(await names()).toEqual(before);
  });

  it.each([
    ['oddr.v', ['always#1', 'always#2', 'always#3']],
    ['sv-tests/9.2.2.2--always_comb.sv', ['always_comb#1']],
    ['sv-tests/9.2.2.3--always_latch.sv', ['always_latch#1']],
    ['sv-tests/9.2.2.4--always_ff.sv', ['always_ff#1']],
    ['sv-tests/9.2.3--final.sv', ['final#1']],
    ['sv-tests/9.6.2--disable.sv', ['block']],
  ] as const)('gives processes in %s distinct method names', (file, expected) => {
    const result = extractFixture(file);
    expect(result.nodes.filter(n => n.kind === 'method').map(n => n.name)).toEqual(expected);
  });

  it('normalizes an escaped process label without splitting embedded punctuation', () => {
    const file = 'sv-tests/9.6.2--disable.sv';
    const source = readFileSync(join(__dirname, 'fixtures/verilog', file), 'utf8');
    const result = extractFromSource(file, source.replace(/\bblock\b/g, '\\block.a '));
    expect(result.nodes.filter(n => n.kind === 'method').map(n => n.name)).toEqual(['block.a']);
  });

  it('keeps an interface task used through a port out of dead code', async () => {
    const { graph, dir } = temporaryGraph();
    const fixtures = join(__dirname, 'fixtures/verilog/sv-tests');
    const bus = readFileSync(join(fixtures, '25.3-interface.sv'), 'utf8');
    const task = readFileSync(join(fixtures, '13.3--task.sv'), 'utf8').match(/task mytask;[^]*?endtask/)![0];
    const source = bus.replace('endinterface', task + '\nendinterface')
      .replace('module sub(test_bus iface);', 'module sub(test_bus iface); initial iface.mytask();');
    writeFileSync(join(dir, 'bus.sv'), source);
    await graph.indexAll();
    const methods = await graph.getNodesByKind('method');
    expect(methods.map(n => n.qualifiedName)).toContain('test_bus::mytask');
    const caller = methods.find(n => n.qualifiedName === 'sub::initial#1')!;
    expect(await graph.getCallees(caller.id)).toEqual([]);
    expect((await graph.findDeadCode()).map(n => n.qualifiedName)).toEqual([]);
  });

  it('keeps hardware entry points out of dead code while reporting an unused task', async () => {
    const { graph, dir } = temporaryGraph();
    const fixtures = join(__dirname, 'fixtures/verilog');
    const task = readFileSync(join(fixtures, 'sv-tests/13.3--task.sv'), 'utf8');
    writeFileSync(join(dir, 'task.sv'), task.replace(/initial\s+mytask;/, ''));
    copyFileSync(join(fixtures, 'sv-tests/9.6.2--disable.sv'), join(dir, 'named.sv'));
    copyFileSync(join(fixtures, 'oddr.v'), join(dir, 'oddr.v'));
    await graph.indexAll();
    expect((await graph.findDeadCode()).map(n => n.qualifiedName).sort()).toEqual(['top::mytask']);
    const result = await new ToolHandler(graph).execute('spannercg_search', { query: 'block' });
    expect(result.content[0]?.text).toContain('**block** (RTL process');
  });

  it.each([
    ['8.21--abstract_class.sv', 'print'],
    ['8.7--constructor.sv', 'new'],
    ['8.24--out_of_block_methods.sv', 'test_method'],
  ])('does not label SV classes and their methods as dead in %s', async (file, name) => {
    const { graph, dir } = temporaryGraph();
    copyFileSync(join(__dirname, 'fixtures/verilog/sv-tests', file), join(dir, file));
    await graph.indexAll();
    expect((await graph.getNodesByKind('method')).map(n => n.qualifiedName))
      .toContain('class_tb::test_cls::' + name);
    expect((await graph.findDeadCode()).map(n => n.qualifiedName)).toEqual([]);
  });

  it('does not resolve a task call to a named process', async () => {
    const { graph, dir } = temporaryGraph();
    const fixtures = join(__dirname, 'fixtures/verilog/sv-tests');
    const named = readFileSync(join(fixtures, '9.6.2--disable.sv'), 'utf8');
    const task = readFileSync(join(fixtures, '13.3--task.sv'), 'utf8');
    const invocation = task.match(/initial\s+mytask;/)![0].replace('mytask', 'block');
    writeFileSync(join(dir, 'named.sv'), named.replace('endmodule', invocation + '\nendmodule'));
    await graph.indexAll();
    const methods = await graph.getNodesByKind('method');
    expect(methods.map(n => n.name).sort()).toEqual(['block', 'initial#1']);
    const caller = methods.find(n => n.name === 'initial#1')!;
    expect(await graph.getCallees(caller.id)).toEqual([]);
  });

  it('attributes a bare task invocation to its process and ignores system tasks', () => {
    const result = extractFixture('sv-tests/13.3--task.sv');
    const init = result.nodes.find(n => n.qualifiedName === 'top::initial#1')!;
    expect(result.nodes).toContainEqual(expect.objectContaining({
      kind: 'method', qualifiedName: 'top::mytask',
    }));
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')).toEqual([
      expect.objectContaining({ fromNodeId: init.id, referenceName: 'mytask', line: 23 }),
    ]);
  });

  it.each(['declaration', 'call'])('normalizes a simple escaped task %s', async mode => {
    const { graph, dir } = temporaryGraph();
    const task = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/13.3--task.sv'), 'utf8');
    const source = mode === 'declaration' ? task.replace('task mytask;', 'task \\mytask ;')
      : task.replace(/initial\s+mytask;/, 'initial \\mytask ;');
    writeFileSync(join(dir, 'task.sv'), source);
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.name === 'initial#1')!;
    expect((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual(['top::mytask']);
  });

  it('keeps a literal scope separator inside a bare escaped task name', async () => {
    const { graph, dir } = temporaryGraph();
    const task = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/13.3--task.sv'), 'utf8')
      .replaceAll('mytask;', '\\my::task ;');
    const outer = task.slice(task.indexOf('task \\'), task.indexOf('initial'));
    writeFileSync(join(dir, 'tasks.sv'), outer + task);
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.name === 'initial#1')!;
    expect((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual(['top::\\my::task']);
  });

  it.each(['missing', 'outer', 'local'])('resolves the %s task by containment despite :: in a module name', async mode => {
    const { graph, dir } = temporaryGraph();
    const fixture = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/13.3--task.sv'), 'utf8');
    const task = fixture.match(/task mytask;[^]*?endtask/)![0];
    const escaped = fixture.replace('module top', 'module \\top::sub ')
      .replace(task, mode === 'local' ? task : '');
    const outer = mode === 'outer' ? task + '\n' : '';
    writeFileSync(join(dir, 'tasks.sv'), outer + fixture + '\n' + escaped);
    await graph.indexAll();
    const methods = await graph.getNodesByKind('method');
    const caller = methods.find(n => n.qualifiedName === 'top::sub::initial#1')!;
    const targets = (await graph.getCallees(caller.id)).map(c => c.node.qualifiedName);
    expect(targets).toEqual(mode === 'missing' ? [] : [mode === 'local' ? 'top::sub::mytask' : 'mytask']);
  });

  it('looks up bare tasks in their enclosing module even when another module defines the same name', async () => {
    const { graph, dir } = temporaryGraph();
    const fixtures = join(__dirname, 'fixtures/verilog/sv-tests');
    const source = readFileSync(join(fixtures, '13.3--task.sv'), 'utf8');
    const include = readFileSync(join(fixtures, '22.4--include_basic.sv'), 'utf8').match(/`include .*/)![0];
    const other = source.replace('module top', 'module other');
    const path = join(dir, 'other.sv');
    writeFileSync(join(dir, 'top.sv'), source);
    writeFileSync(path, other.replace(/task mytask;[\s\S]*?endtask/, include));
    await graph.indexAll();
    const callees = async (unit: string) => {
      const methods = await graph.getNodesByKind('method');
      const proc = methods.find(n => n.qualifiedName === unit + '::initial#1')!;
      return (await graph.getCallees(proc.id)).map(c => c.node.qualifiedName);
    };
    expect(await callees('top')).toEqual(['top::mytask']);
    expect(await callees('other')).toEqual([]);
    writeFileSync(path, other);
    await graph.sync();
    expect(await callees('top')).toEqual(['top::mytask']);
    expect(await callees('other')).toEqual(['other::mytask']);
  });

  it('keeps package qualification on function calls nested inside system tasks', () => {
    const result = extractFixture('sv-tests/26.3--package-ref.sv');
    const init = result.nodes.find(n => n.qualifiedName === 'top::initial#1')!;
    expect(result.nodes.map(n => [n.kind, n.qualifiedName])).toEqual(expect.arrayContaining([
      ['module', 'mypkg'],
      ['function', 'mypkg::add'],
    ]));
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')).toEqual([
      expect.objectContaining({ fromNodeId: init.id, referenceName: 'mypkg::add', line: 27 }),
    ]);
  });

  const classBases = [
    ['8.21--abstract_class.sv', 'test_cls', 'extends', 'base_cls', 'class'],
    ['8.26.2--implements.sv', 'Hello', 'implements', 'ihello', 'interface'],
  ] as const;

  it.each(classBases)('links class inheritance in %s without binding to a design unit', async (file, derived, kind, base, targetKind) => {
    const { graph, dir } = temporaryGraph();
    const fixture = join(__dirname, 'fixtures/verilog');
    copyFileSync(join(fixture, 'sv-tests', file), join(dir, file));
    const hardware = readFileSync(join(fixture, 'sv-tests/25.3-interface.sv'), 'utf8');
    writeFileSync(join(dir, 'design.sv'), targetKind === 'class'
      ? hardware.replace('module sub(', `module ${base}(`).replace('sub sub (', `${base} sub (`)
      : hardware.replaceAll('test_bus', base));
    await graph.indexAll();
    const owner = (await graph.getNodesByKind('class')).find(n => n.name === derived)!;
    const target = (await graph.getNodesByKind(targetKind)).find(n => n.qualifiedName === 'class_tb::' + base)!;
    const edges = (await graph.getOutgoingEdges(owner.id)).filter(e => e.kind === kind);
    expect(edges.map(e => e.target)).toEqual([target.id]);
  });

  it.each(classBases)('respects scope and package visibility for %s', async (file, derived, kind, base, targetKind) => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests', file), 'utf8');
    const declaration = source.slice(source.indexOf('();') + 3, source.indexOf('endclass') + 'endclass'.length);
    const caller = source.replace(declaration, '');
    writeFileSync(join(dir, 'types.sv'), 'package test_pkg;\n' + declaration + '\nendpackage\n');
    writeFileSync(join(dir, 'design.sv'), 'module test_pkg;\n' + declaration + '\nendmodule\n');
    writeFileSync(join(dir, 'hidden.sv'), caller.replace('class_tb', 'hidden'));
    writeFileSync(join(dir, 'visible.sv'), caller.replace('class_tb ();', 'visible ();\nimport test_pkg::*;'));
    const targets = async (scope: string) => {
      const owner = (await graph.getNodesByKind('class')).find(n => n.qualifiedName === scope + '::' + derived)!;
      return (await graph.getOutgoingEdges(owner.id)).filter(e => e.kind === kind).map(e => e.target);
    };
    await graph.indexAll();
    const imported = (await graph.getNodesByKind(targetKind)).find(n =>
      n.filePath === 'types.sv' && n.qualifiedName === 'test_pkg::' + base)!;
    expect.soft(await targets('hidden')).toEqual([]);
    expect.soft(await targets('visible')).toEqual([imported.id]);
    writeFileSync(join(dir, file), source);
    await graph.sync();
    const local = (await graph.getNodesByKind(targetKind)).find(n => n.qualifiedName === 'class_tb::' + base)!;
    expect(await targets('class_tb')).toEqual([local.id]);
    expect(await targets('visible')).toEqual([imported.id]);
    expect(await targets('hidden')).toEqual([]);
  });

  it('captures package imports and scopes methods below their package and class', () => {
    const result = extractFixture('sv-tests/8.15--super-default-new.sv');
    expect(result.nodes).toContainEqual(expect.objectContaining({
      kind: 'import', name: 'test_pkg', signature: 'import test_pkg::*;',
    }));
    expect(result.nodes).toContainEqual(expect.objectContaining({
      kind: 'method', qualifiedName: 'test_pkg::uvm_object::print',
    }));
    expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
      referenceKind: 'calls', referenceName: 'u0.print', line: 43,
    }));
  });

  it('leaves object calls unresolved even when a single method shares the name', async () => {
    const { graph, dir } = temporaryGraph();
    const fixture = '8.15--super-default-new.sv';
    copyFileSync(join(__dirname, 'fixtures/verilog/sv-tests', fixture), join(dir, fixture));
    await graph.indexAll();
    const methods = await graph.getNodesByKind('method');
    expect(methods.filter(n => n.name === 'print')).toHaveLength(1);
    const initial = methods.find(n => n.qualifiedName === 'm::test')!;
    expect((await graph.getOutgoingEdges(initial.id)).filter(e => e.kind === 'calls')).toEqual([]);
  });

  it('indexes a literal include without executing the preprocessor', () => {
    const result = extractFixture('sv-tests/22.4--include_basic.sv');
    expect(result.nodes).toContainEqual(expect.objectContaining({
      kind: 'import', name: 'dummy_include.sv', signature: '`include "dummy_include.sv"',
    }));
    expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
      referenceKind: 'imports', referenceName: 'dummy_include.sv', line: 16,
    }));
  });

  it('never binds missing RTL instances to Python models or Python calls to modules', async () => {
    const { graph, dir } = temporaryGraph();
    copyFileSync(join(__dirname, 'fixtures/verilog/ssio_ddr_out.v'), join(dir, 'ssio_ddr_out.v'));
    writeFileSync(join(dir, 'model.py'), 'class oddr: pass\ndef simulate(): ssio_ddr_out()\n');
    await graph.indexAll();
    const classes = await graph.getNodesByKind('class');
    expect(classes.map(n => n.name).sort()).toEqual(['oddr', 'ssio_ddr_out']);
    for (const target of classes) {
      expect(await graph.getCallers(target.id)).toEqual([]);
    }
  });

  it('records constant function calls in module-level declarations', () => {
    const result = extractFixture('sv-tests/13.4.3--const-function.sv');
    const top = result.nodes.find(n => n.kind === 'class' && n.name === 'top')!;
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')).toEqual([
      expect.objectContaining({ fromNodeId: top.id, referenceName: 'fun', line: 18 }),
    ]);
  });

  it('does not turn reads of members and scoped constants into procedure calls', () => {
    const members = extractFixture('sv-tests/18.5.8.2--array-reduction-iterative-constraints_1.sv');
    const calls = members.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName);
    expect(calls).toContain('phase.raise_objection');
    expect(calls).not.toContain('obj.B');
    const constant = extractFixture('sv-tests/8.25.1--parametrized_class_invalid_scope_resolution.sv');
    expect(constant.unresolvedReferences.filter(r => r.referenceKind === 'calls')).toEqual([]);
  });

  it('distinguishes a pure virtual prototype from the overriding method', () => {
    const result = extractFixture('sv-tests/8.21--abstract_class.sv');
    expect(result.nodes.filter(n => n.name === 'print').map(n => [n.kind, n.qualifiedName]))
      .toEqual([['method', 'class_tb::base_cls::print'], ['method', 'class_tb::test_cls::print']]);
  });

  it.each(classBases)('normalizes escaped base declarations and references in %s', async (file, derived, kind, base, targetKind) => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests', file), 'utf8');
    const declaration = source.replace('class ' + base, 'class \\' + base + ' ');
    const reference = source.replace(kind + ' ' + base, kind + ' \\' + base + ' ');
    writeFileSync(join(dir, 'decl.sv'), declaration.replace('class_tb', 'decl'));
    writeFileSync(join(dir, 'ref.sv'), reference.replace('class_tb', 'ref_mod'));
    await graph.indexAll();
    const owners = await graph.getNodesByKind('class');
    const targets = await graph.getNodesByKind(targetKind);
    for (const module of ['decl', 'ref_mod']) {
      const owner = owners.find(n => n.qualifiedName === module + '::' + derived)!;
      const target = targets.find(n => n.qualifiedName === module + '::' + base);
      const edges = (await graph.getOutgoingEdges(owner.id)).filter(e => e.kind === kind);
      expect.soft(target, module).toBeDefined();
      expect.soft(edges.map(e => e.target), module).toEqual([target?.id]);
    }
  });

  it('preserves both direct bases in a diamond of interface classes', async () => {
    const { graph, dir } = temporaryGraph();
    const file = '8.26.6.3--diamond_relationship.sv';
    copyFileSync(join(__dirname, 'fixtures/verilog/sv-tests', file), join(dir, file));
    await graph.indexAll();
    const interfaces = await graph.getNodesByKind('interface');
    const id = (name: string) => interfaces.find(n => n.qualifiedName === 'class_tb::' + name)!.id;
    for (const [child, ...bases] of [['ic1', 'ibase'], ['ic2', 'ibase'], ['ic3', 'ic1', 'ic2']]) {
      const edges = await graph.getOutgoingEdges(id(child!));
      expect.soft(edges.filter(e => e.kind === 'extends').map(e => e.target).sort()).toEqual(bases.map(id).sort());
      expect(edges.filter(e => e.kind === 'implements')).toEqual([]);
    }
  });

  it('indexes interface classes and their method contracts', () => {
    const result = extractFixture('sv-tests/8.26.2--implements.sv');
    expect(result.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'interface', qualifiedName: 'class_tb::ihello' }),
      expect.objectContaining({ kind: 'method', qualifiedName: 'class_tb::ihello::hello', isAbstract: true }),
      expect.objectContaining({ kind: 'method', qualifiedName: 'class_tb::Hello::hello' }),
    ]));
  });

  it('keeps out-of-block owners separate in a package and a module with the same name', () => {
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/8.24--out_of_block_methods.sv'), 'utf8');
    const pkg = source.slice(0, source.indexOf('test_cls test_obj;'))
      .replace('module class_tb ();', 'package class_tb;') + 'endpackage';
    const result = extractFromSource('both.sv', source + '\n' + pkg);
    const owners = result.nodes.filter(n => n.kind === 'class' && n.name === 'test_cls');
    const methods = result.nodes.filter(n => n.kind === 'method' && n.name === 'test_method');
    expect(owners).toHaveLength(2);
    expect(methods).toHaveLength(2);
    for (const [i, owner] of owners.entries()) {
      const parents = result.edges.filter(e => e.kind === 'contains' && e.target === methods[i]!.id);
      expect(parents.map(e => e.source)).toEqual([owner.id]);
    }
  });

  it('does not attach an out-of-block method to a namesake module', () => {
    const fixtures = join(__dirname, 'fixtures/verilog');
    const module = readFileSync(join(fixtures, 'oddr.v'), 'utf8').replace('module oddr', 'module test_cls');
    const source = readFileSync(join(fixtures, 'sv-tests/8.24--out_of_block_methods.sv'), 'utf8');
    const method = source.match(/function void test_cls::[^]*?endfunction/)![0];
    const result = extractFromSource('partial.sv', module + '\n' + method);
    expect(result.nodes.some(n => n.qualifiedName === 'test_cls::test_method')).toBe(false);
  });

  it('does not expose an out-of-block definition with a missing owner as a module routine', async () => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/8.24--out_of_block_methods.sv'), 'utf8');
    const partial = source.replace('class test_cls;', 'class test_cls2;')
      .replace('endmodule', 'initial test_method(1);\nendmodule');
    writeFileSync(join(dir, 'partial.sv'), partial);
    await graph.indexAll();
    const processes = (await graph.getNodesByKind('method')).filter(n => n.decorators?.includes('process'));
    expect(processes).toHaveLength(2);
    for (const process of processes) {
      expect((await graph.getCallees(process.id)).filter(c => c.edge.kind === 'calls')).toEqual([]);
    }
  });

  it('attaches an out-of-block definition to its class without duplicating the extern prototype', () => {
    const result = extractFixture('sv-tests/8.24--out_of_block_methods.sv');
    const owner = result.nodes.find(n => n.qualifiedName === 'class_tb::test_cls')!;
    const methods = result.nodes.filter(n => n.name === 'test_method');
    expect(methods).toEqual([expect.objectContaining({
      kind: 'method', qualifiedName: 'class_tb::test_cls::test_method', startLine: 22,
    })]);
    expect(result.edges).toContainEqual({ source: owner.id, target: methods[0]!.id, kind: 'contains' });
  });

  it('indexes one import per package in each import statement and skips re-exports', () => {
    const csr = extractFixture('ibex/csr_utils_pkg.sv');
    expect(csr.nodes.filter(n => n.kind === 'import').map(n => n.name))
      .toEqual(['uvm_pkg', 'dv_utils_pkg', 'dv_base_reg_pkg']);
    const mem = extractFixture('ibex/mem_bkdr_util_pkg.sv');
    expect(mem.unresolvedReferences.filter(r => r.referenceKind === 'imports').map(r => r.referenceName))
      .toEqual(['bus_params_pkg', 'dv_utils_pkg', 'lc_ctrl_state_pkg', 'prim_secded_pkg']);
  });

  it('resolves interface and module instances across dialects and header extensions', async () => {
    const { graph, dir } = temporaryGraph();
    // Split the public fixture at its design-unit boundaries.
    const file = join(__dirname, 'fixtures/verilog/sv-tests/25.3-interface.sv');
    const source = readFileSync(file, 'utf8');
    const sub = source.indexOf('module sub');
    const top = source.indexOf('module top');
    writeFileSync(join(dir, 'bus.svh'), source.slice(0, sub));
    writeFileSync(join(dir, 'sub.vh'), source.slice(sub, top));
    writeFileSync(join(dir, 'top.sv'), source.slice(top));
    await graph.indexAll();
    const parent = (await graph.getNodesByKind('class')).find(n => n.name === 'top')!;
    const calls = await graph.getCallees(parent.id);
    expect(calls.map(c => [c.node.kind, c.node.name]).sort()).toEqual([
      ['class', 'sub'], ['interface', 'test_bus'],
    ]);
    const edges = (await graph.getOutgoingEdges(parent.id)).filter(e => e.kind === 'instantiates');
    expect(edges.map(e => e.metadata?.verilogInstance)).toEqual([true, true]);
    const handler = new ToolHandler(graph);
    const result = await handler.execute('spannercg_search', { query: 'test_bus' });
    expect(result.content[0]?.text).toContain('**test_bus** (RTL interface');
  });

  it('links an interface instantiated inside another interface exactly once', async () => {
    const { graph, dir } = temporaryGraph();
    for (const file of ['ibex_icache_mem_if.sv', 'ibex_icache_mem_protocol_checker.sv']) {
      copyFileSync(join(__dirname, 'fixtures/verilog/ibex', file), join(dir, file));
    }
    await graph.indexAll();
    const interfaces = await graph.getNodesByKind('interface');
    const parent = interfaces.find(n => n.name === 'ibex_icache_mem_if')!;
    const child = interfaces.find(n => n.name === 'ibex_icache_mem_protocol_checker')!;
    const edges = (await graph.getOutgoingEdges(parent.id)).filter(e => e.target === child.id);
    expect(edges.map(e => [e.kind, e.line, e.metadata?.verilogInstance])).toEqual([
      ['instantiates', 19, true],
    ]);
  });

  it('distinguishes a package function invocation from structural instances in the graph', async () => {
    const { graph, dir } = temporaryGraph();
    const file = join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv');
    const source = readFileSync(file, 'utf8');
    const top = source.indexOf('module top');
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top));
    writeFileSync(join(dir, 'top.sv'), source.slice(top));
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.name === 'initial#1')!;
    const add = (await graph.getNodesByKind('function')).find(n => n.qualifiedName === 'mypkg::add')!;
    const calls = (await graph.getOutgoingEdges(proc.id)).filter(e => e.kind === 'calls');
    expect(calls.map(e => [e.target, e.metadata?.verilogInstance])).toEqual([[add.id, undefined]]);
    const search = await new ToolHandler(graph).execute('spannercg_search', { query: 'mypkg' });
    expect(search.content[0]?.text).toContain('**mypkg** (SystemVerilog package)');
  });

  it('resolves a task in the nearest scope when it shadows a compilation-unit task', async () => {
    const { graph, dir } = temporaryGraph();
    const task = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/13.3--task.sv'), 'utf8');
    const outer = task.match(/task mytask;[^]*?endtask/)![0];
    writeFileSync(join(dir, 'tasks.sv'), outer + '\n' + task);
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.name === 'initial#1')!;
    expect((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual(['top::mytask']);
  });

  it.each(['my::fn', 'my.fn'])('retries escaped %s through an import and a qualified call', async name => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const escaped = '\\' + name + ' ';
    const caller = source.slice(top).replace('add(', escaped + '(');
    writeFileSync(join(dir, 'top.sv'), caller);
    writeFileSync(join(dir, 'bare.sv'), caller.replace('module top', 'module bare')
      .replace('mypkg::', '').replace('initial', 'import mypkg::*;\ninitial'));
    await graph.indexAll();
    const processes = (await graph.getNodesByKind('method')).filter(n => n.decorators?.includes('process'));
    expect(processes).toHaveLength(2);
    for (const proc of processes) expect(await graph.getCallees(proc.id)).toEqual([]);
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top).replace('add(', escaped + '('));
    await graph.sync();
    for (const proc of processes) {
      const callees = (await graph.getCallees(proc.id)).map(c => c.node.qualifiedName);
      expect.soft(callees, proc.qualifiedName).toEqual(['mypkg::\\' + name]);
    }
  });

  it.each([
    ['\\my.pkg', 'add'],
    ['\\my::pkg', '\\my.fn'],
    ['\\my.pkg', '\\my::fn'],
  ])('distinguishes a call in escaped package %s from literal punctuation in %s', async (pkg, name) => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8')
      .replaceAll('mypkg', pkg + ' ').replaceAll('add(', name + ' (');
    const top = source.indexOf('module top');
    const caller = source.slice(top);
    writeFileSync(join(dir, 'top.sv'), caller);
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.name === 'initial#1')!;
    expect(await graph.getCallees(proc.id)).toEqual([]);
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top));
    await graph.sync();
    const callee = pkg + '::' + name;
    expect.soft((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual([callee]);
    await graph.indexAll();
    expect((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual([callee]);
  });

  it('keeps an escaped bare function distinct from an identically spelled package path', async () => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const fn = source.match(/function int add[^]*?endfunction/)![0];
    const bare = '\\my.pkg::add ';
    const caller = source.slice(top);
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top).replaceAll('mypkg', '\\my.pkg '));
    writeFileSync(join(dir, 'client.sv'), [
      fn.replace('add', bare),
      caller.replace('mypkg::', '\\my.pkg ::'),
      caller.replace('module top', 'module bare').replace('mypkg::add', bare),
    ].join('\n'));
    await graph.indexAll();
    const methods = await graph.getNodesByKind('method');
    for (const [mod, target] of [['top', 'math.sv'], ['bare', 'client.sv']] as const) {
      const proc = methods.find(n => n.qualifiedName === mod + '::initial#1')!;
      expect((await graph.getCallees(proc.id)).map(c => c.node.filePath)).toEqual([target]);
    }
  });

  it.each(['add', '\\my.fn'])('reads a qualified %s call past comments around the scope separator', async name => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8')
      .replaceAll('add(', name + ' (')
      .replace('mypkg::', 'mypkg /* before */ :: /* after */ ');
    writeFileSync(join(dir, 'comments.sv'), source);
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.name === 'initial#1')!;
    expect((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual(['mypkg::' + name]);
  });

  it.each(['declaration', 'caller'])('normalizes a simple escaped package in the %s', async part => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const pkg = source.slice(0, top);
    const caller = source.slice(top);
    const both = caller + caller.replace('module top', 'module bare')
      .replace('mypkg::', '').replace('initial', 'import mypkg::*;\ninitial');
    writeFileSync(join(dir, 'math.sv'), part === 'declaration' ? pkg.replaceAll('mypkg', '\\mypkg ') : pkg);
    writeFileSync(join(dir, 'client.sv'), part === 'caller' ? both.replaceAll('mypkg', '\\mypkg ') : both);
    await graph.indexAll();
    const processes = (await graph.getNodesByKind('method')).filter(n => n.decorators?.includes('process'));
    expect(processes).toHaveLength(2);
    for (const proc of processes) {
      expect.soft((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual(['mypkg::add']);
    }
    expect((await graph.getNodesByKind('import')).map(n => n.name)).toEqual(['mypkg']);
  });

  it('resolves a bare call through a module header import before its parameter list', async () => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top));
    writeFileSync(join(dir, 'client.sv'), source.slice(top)
      .replace('module top()', 'module top\n import mypkg::*;\n #(parameter int a = 1) ()')
      .replace('mypkg::add(1, 3)', 'add(a, 3)'));
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.qualifiedName === 'top::initial#1')!;
    expect((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual(['mypkg::add']);
  });

  it.each([
    ['unit and explicit', 'unit', 'import mypkg::add;', 'mypkg::add'],
    ['unit and wildcard', 'unit', 'import mypkg::*;', 'mypkg::add'],
    ['module and wildcard', 'module', 'import mypkg::*;', 'top::add'],
    ['unit only', 'unit', '', 'add'],
    ['outer import', 'outer', 'import mypkg::*;', 'mypkg::add'],
    ['explicit first', '', 'import mypkg::add; import other::*;', 'mypkg::add'],
    ['wildcard first', '', 'import other::*; import mypkg::add;', 'mypkg::add'],
    ['ambiguous wildcards', '', 'import other::*; import mypkg::*;', ''],
  ])('chooses the nearest declaration or package import for %s', async (_, scope, imports, target) => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const pkg = source.slice(0, top);
    const add = pkg.match(/function int add[\s\S]*?endfunction/)![0];
    const outer = scope === 'unit' ? add : scope === 'outer' ? 'import other::add;' : '';
    const inner = scope === 'module' ? add : '';
    const client = source.slice(top).replace('mypkg::add', 'add')
      .replace('initial', [imports, inner, 'initial'].join('\n'));
    writeFileSync(join(dir, 'math.sv'), pkg);
    writeFileSync(join(dir, 'other.sv'), pkg.replaceAll('mypkg', 'other'));
    writeFileSync(join(dir, 'client.sv'), outer + '\n' + client);
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.qualifiedName === 'top::initial#1')!;
    expect((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual(target ? [target] : []);
  });

  it.each([
    ['add', true, 'mypkg::add'],
    ['*', true, 'add'],
    ['add', false, 'mypkg::add'],
    ['*', false, ''],
  ] as const)('checks a later import of %s for a bare call with a unit function %s', async (item, hasUnit, target) => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const add = source.match(/function int add[\s\S]*?endfunction/)![0];
    const client = source.slice(top).replace('mypkg::add', 'add')
      .replace('endmodule', 'import mypkg::' + item + ';\nendmodule');
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top));
    writeFileSync(join(dir, 'client.sv'), (hasUnit ? add + '\n' : '') + client);
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.qualifiedName === 'top::initial#1')!;
    expect((await graph.getCallees(proc.id)).map(c => c.node.qualifiedName)).toEqual(target ? [target] : []);
  });

  it.each(['module', 'interface'])('does not resolve package calls against hardware of kind %s', async kind => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const pkg = source.slice(0, top);
    writeFileSync(join(dir, 'client.sv'), source.slice(top));
    writeFileSync(join(dir, 'design.sv'), pkg.replace('package mypkg;', kind + ' mypkg;')
      .replace('endpackage : mypkg', 'end' + kind + ' : mypkg'));
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.qualifiedName === 'top::initial#1')!;
    const files = async () => (await graph.getCallees(proc.id)).map(c => c.node.filePath);
    expect.soft(await files()).toEqual([]);
    writeFileSync(join(dir, 'math.sv'), pkg);
    await graph.sync();
    expect(await files()).toEqual(['math.sv']);
  });

  it.each(['*', 'add'])('keeps commas inside escaped package names in imports of %s', async member => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top).replaceAll('mypkg', '\\p,1 '));
    writeFileSync(join(dir, 'client.sv'), source.slice(top).replace('mypkg::add', 'add')
      .replace('initial', 'import \\p,1 ::' + member + ';\ninitial'));
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.qualifiedName === 'top::initial#1')!;
    expect((await graph.getCallees(proc.id)).map(c => c.node.filePath)).toEqual(['math.sv']);
  });

  it('ignores comments inside package imports, including commas and commented-out members', async () => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const caller = source.slice(top).replace('mypkg::add', 'add');
    const visible = caller.replace('initial', 'import /* a, b */ mypkg:: // math\n add;\ninitial');
    const hidden = caller.replace('module top', 'module other')
      .replace('initial', 'import /* skip, mypkg::add, */ mypkg::sub;\ninitial');
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top));
    writeFileSync(join(dir, 'clients.sv'), visible + '\n' + hidden);
    await graph.indexAll();
    const methods = await graph.getNodesByKind('method');
    const calls = async (name: string) => {
      const proc = methods.find(n => n.qualifiedName === name + '::initial#1')!;
      return (await graph.getCallees(proc.id)).map(c => c.node.qualifiedName);
    };
    expect(await calls('top')).toEqual(['mypkg::add']);
    expect(await calls('other')).toEqual([]);
  });

  it('requires a visible package import for an unqualified call', async () => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/verilog/sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const caller = source.slice(top).replace('mypkg::add', 'add');
    writeFileSync(join(dir, 'math.sv'), source.slice(0, top));
    const other = caller.replace('module top', 'module other').replace('initial', 'import mypkg::add;\ninitial');
    writeFileSync(join(dir, 'clients.sv'), other + '\n' + caller);
    await graph.indexAll();
    const processes = await graph.getNodesByKind('method');
    const callees = async (name: string) => {
      const proc = processes.find(n => n.qualifiedName === name)!;
      return (await graph.getCallees(proc.id)).map(c => c.node.qualifiedName);
    };
    expect(await callees('other::initial#1')).toEqual(['mypkg::add']);
    expect(await callees('top::initial#1')).toEqual([]);
  });

  it.each(['qualified', 'imported'])('keeps %s calls separate from a namesake module on sync', async mode => {
    const { graph, dir } = temporaryGraph();
    const fixtures = join(__dirname, 'fixtures/verilog');
    const source = readFileSync(join(fixtures, 'sv-tests/26.3--package-ref.sv'), 'utf8');
    const top = source.indexOf('module top');
    const caller = source.slice(top);
    writeFileSync(join(dir, 'top.sv'), mode === 'qualified' ? caller :
      caller.replace('mypkg::add', 'add').replace('initial', 'import mypkg::*;\ninitial'));
    const module = readFileSync(join(fixtures, 'oddr.v'), 'utf8').replace('module oddr', 'module add');
    writeFileSync(join(dir, 'add.sv'), module);
    const pkg = join(dir, 'math.sv');
    writeFileSync(pkg, source.slice(0, top));
    await graph.indexAll();
    const proc = (await graph.getNodesByKind('method')).find(n => n.name === 'initial#1')!;
    const add = (await graph.getNodesByKind('function')).find(n => n.qualifiedName === 'mypkg::add')!;
    const targets = async () => (await graph.getOutgoingEdges(proc.id))
      .filter(e => e.kind === 'calls' || e.kind === 'instantiates')
      .map(e => [e.kind, e.target]);
    expect(await targets()).toEqual([['calls', add.id]]);
    rmSync(pkg);
    await graph.sync();
    expect(await targets()).toEqual([]);
    writeFileSync(pkg, source.slice(0, top));
    await graph.sync();
    expect(await targets()).toEqual([['calls', add.id]]);
  });

  it('binds instances to a design unit even when a package function has the same name', async () => {
    const { graph, dir } = temporaryGraph();
    for (const file of ['ibex_riscv_compliance.sv', 'prim_secded_pkg.sv', 'prim_secded_inv_39_32_enc.sv']) {
      copyFileSync(join(__dirname, 'fixtures/verilog/ibex', file), join(dir, file));
    }
    await graph.indexAll();
    const modules = await graph.getNodesByKind('class');
    const parent = modules.find(n => n.name === 'ibex_riscv_compliance')!;
    const child = modules.find(n => n.name === 'prim_secded_inv_39_32_enc')!;
    const func = (await graph.getNodesByKind('function')).find(n => n.name === child.name)!;
    expect(await graph.getCallers(func.id)).toEqual([]);
    const edges = (await graph.getOutgoingEdges(parent.id)).filter(e => e.kind === 'instantiates');
    expect(edges.map(e => [e.target, e.metadata?.verilogInstance])).toEqual([
      [child.id, true], [child.id, true],
    ]);
  });

  it('keeps promoted Python constructor edges intact when a namesake RTL module appears', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'model.py'), 'class oddr: pass\ndef simulate(): return oddr()\n');
    await graph.indexAll();
    const [simulate] = await graph.getNodesByKind('function');
    const [model] = await graph.getNodesByKind('class');
    const targets = async () => (await graph.getOutgoingEdges(simulate!.id))
      .filter(e => e.kind === 'instantiates').map(e => e.target);
    expect(await targets()).toEqual([model!.id]);
    copyFileSync(join(__dirname, 'fixtures/verilog/oddr.v'), join(dir, 'oddr.v'));
    await graph.sync();
    expect(await targets()).toEqual([model!.id]);
    rmSync(join(dir, 'oddr.v'));
    await graph.sync();
    expect(await targets()).toEqual([model!.id]);
  });

  it('does not choose between competing definitions in preprocessor branches', async () => {
    const { graph, dir } = temporaryGraph();
    const rtl = readFileSync(join(__dirname, 'fixtures/verilog/oddr.v'), 'utf8');
    writeFileSync(join(dir, 'oddr.v'), ['`ifdef SIM', rtl, '`else', rtl, '`endif'].join('\n'));
    copyFileSync(join(__dirname, 'fixtures/verilog/ssio_ddr_out.v'), join(dir, 'ssio_ddr_out.v'));
    await graph.indexAll();
    const modules = await graph.getNodesByKind('class');
    expect(modules.filter(n => n.name === 'oddr')).toHaveLength(2);
    const parent = modules.find(n => n.name === 'ssio_ddr_out')!;
    expect(await graph.getCallees(parent.id)).toEqual([]);
    const result = await new ToolHandler(graph).execute('spannercg_callees', { symbol: 'ssio_ddr_out' });
    expect(result.content[0]?.text).not.toContain('RTL instance');
  });

  it.each(['full', 'scoped'])('rechecks an unchanged instance when a namesake class becomes a module on %s sync', async mode => {
    const { graph, dir } = temporaryGraph();
    const fixtures = join(__dirname, 'fixtures/verilog');
    for (const file of ['oddr.v', 'ssio_ddr_out.v']) copyFileSync(join(fixtures, file), join(dir, file));
    // Reuse the ISC class from sv-tests under the same name as the MIT module.
    const source = readFileSync(join(fixtures, 'sv-tests/8.21--abstract_class.sv'), 'utf8');
    const namesake = source.slice(source.indexOf('virtual class'), source.indexOf('endclass') + 8)
      .replace('base_cls', 'oddr');
    const changed = join(dir, 'other.sv');
    writeFileSync(changed, namesake);
    await graph.indexAll();
    const parent = (await graph.getNodesByKind('class')).find(n => n.name === 'ssio_ddr_out')!;
    const targets = async () => (await graph.getCallees(parent.id)).map(c => c.node.filePath);
    expect(await targets()).toEqual(['oddr.v']);
    const options = mode === 'scoped' ? { paths: ['other.sv'] } : {};
    copyFileSync(join(fixtures, 'oddr.v'), changed);
    await graph.sync(options);
    expect(await targets()).toEqual([]);
    writeFileSync(changed, namesake);
    await graph.sync(options);
    expect(await targets()).toEqual(['oddr.v']);
  });

  it.each(['sub.x', 'sub::x'])('retries escaped design %s after addition and deletion-only disambiguation', async name => {
    const { graph, dir } = temporaryGraph();
    const fixture = (file: string) => readFileSync(join(__dirname, 'fixtures/verilog', file), 'utf8');
    const unit = fixture('oddr.v').replace('module oddr #', 'module \\' + name + ' #');
    const top = fixture('ssio_ddr_out.v').replaceAll('oddr #', '\\' + name + ' #');
    writeFileSync(join(dir, 'top.sv'), top);
    await graph.indexAll();
    const parent = (await graph.getNodesByKind('class')).find(n => n.name === 'ssio_ddr_out')!;
    expect(await graph.getCallees(parent.id)).toEqual([]);
    writeFileSync(join(dir, 'a.sv'), unit);
    await graph.sync();
    expect((await graph.getCallees(parent.id)).map(c => c.node.filePath)).toEqual(['a.sv']);
    writeFileSync(join(dir, 'b.sv'), unit);
    await graph.sync();
    expect(await graph.getCallees(parent.id)).toEqual([]);
    rmSync(join(dir, 'b.sv'));
    await graph.sync();
    expect((await graph.getCallees(parent.id)).map(c => c.node.filePath)).toEqual(['a.sv']);
  });

  it.each(['full', 'scoped'])('rechecks ambiguous designs and the instance kind after %s sync', async mode => {
    const { graph, dir } = temporaryGraph();
    const file = join(__dirname, 'fixtures/verilog/oddr.v');
    copyFileSync(file, join(dir, 'oddr.v'));
    copyFileSync(join(__dirname, 'fixtures/verilog/ssio_ddr_out.v'), join(dir, 'ssio_ddr_out.v'));
    await graph.indexAll();
    const parent = (await graph.getNodesByKind('class')).find(n => n.name === 'ssio_ddr_out')!;
    expect(await graph.getCallees(parent.id)).toHaveLength(1);
    const options = mode === 'scoped' ? { paths: ['other.v'] } : {};
    copyFileSync(file, join(dir, 'other.v'));
    await graph.sync(options);
    expect(await graph.getCallees(parent.id)).toEqual([]);
    rmSync(join(dir, 'other.v'));
    await graph.sync(options);
    const calls = (await graph.getOutgoingEdges(parent.id)).filter(e => e.kind === 'instantiates');
    expect(calls.map(e => [e.metadata?.refKind, e.metadata?.verilogInstance])).toEqual([
      [undefined, true], [undefined, true],
    ]);
  });
});
