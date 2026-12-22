/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { temporaryGraph } from './helpers/temporary-graph';
import { extractFromSource } from '../src/extraction';
import {
  detectLanguage, getLanguageDisplayName, getParser, isSourceFile, loadGrammarsForLanguages, readGrammarWasmBytes,
} from '../src/extraction/grammars';

function parseClean(source: string) {
  const tree = getParser('rattle')!.parse(source)!;
  onTestFinished(() => tree.delete());
  expect(tree.rootNode.hasError).toBe(false);
  return tree.rootNode;
}

describe('Rattle', () => {
  beforeAll(async () => {
    const bytes = await readGrammarWasmBytes(['rattle']);
    await loadGrammarsForLanguages(['rattle'], bytes);
  });

  it('loads .rt from pre-read WASM bytes in-process and leaves .antt unindexed', async () => {
    const language = detectLanguage('lib.rt');
    expect(language).toBe('rattle');
    expect(getLanguageDisplayName(language)).toBe('Rattle');
    expect(isSourceFile('lib.rt')).toBe(true);
    expect(isSourceFile('proof.antt')).toBe(false);
    expect((await readGrammarWasmBytes([language])).rattle).toBeInstanceOf(Uint8Array);
    expect(getParser(language)).not.toBeNull();
  });

  it('attributes runtime calls to the function that owns the contract', () => {
    // Unmodified Apache-2.0 fixture. LICENSE and NOTICE in fixtures/rattle/
    // are verbatim upstream files. Paths in NOTICE refer to the upstream tree.
    // https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/tests/programs/by_hand/clauses/src/lib.rt
    const source = readFileSync(join(__dirname, 'fixtures/rattle/clauses.rt'), 'utf8');
    const result = extractFromSource('clauses.rt', source);
    const small = result.nodes.find(n => n.kind === 'function' && n.name === 'small');
    expect(small).toMatchObject({ language: 'rattle', signature: '() -> u8', startLine: 24 });
    expect(result.unresolvedReferences
      .filter(r => r.fromNodeId === small!.id && r.referenceKind === 'calls')
      .map(r => [r.referenceName, r.line])).toEqual([['halves', 27], ['below', 28]]);
    // This covers every clause in the fixture, including the closure contract.
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['halves', 'below', 'std::io::write']);
    const owner = result.nodes.find(n => n.qualifiedName === 'in_a_closure')!;
    const next = result.nodes.find(n => n.qualifiedName === 'in_a_closure::next')!;
    expect(result.edges.filter(e => e.kind === 'calls')).toEqual([
      expect.objectContaining({ source: owner.id, target: next.id, line: 80, column: 4 }),
    ]);
  });

  it('keeps call-shaped proof text opaque in the bundled grammar', () => {
    const source = 'fn demo() requires { guard() } { runtime(); }';
    const root = parseClean(source);
    const blocks = root.descendantsOfType('antt_block');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.descendantsOfType('call_expression')).toHaveLength(0);
    expect(root.descendantsOfType('call_expression').map(n => n!.text)).toEqual(['runtime()']);
  });

  it('keeps unfinished proof calls out of the graph in the compiled worker', async () => {
    // Only the built package has parse-worker.js. CI builds before Vitest.
    const { CodeGraph } = require('../dist') as typeof import('../src');
    const { graph, dir } = temporaryGraph(CodeGraph);
    // Leave the proof and function open. The recovered syntax tree still
    // contains calls to check and inner, with real definitions to bind to.
    writeFileSync(join(dir, 'editing.rt'),
      'fn work() {} fn inner() {} fn check() {} fn f() { work(); prove! { check(inner()) by { proof() } ');
    expect(await graph.indexAll()).toMatchObject({ filesIndexed: 1, filesErrored: 0 });
    const fn = (await graph.getNodesByKind('function')).find(n => n.name === 'f')!;
    expect(fn).toBeDefined();
    expect((await graph.getCallees(fn.id)).map(c => c.node.name)).toEqual(['work']);
  }, 30000);

  it('keeps an intact contract opaque during recovery from an unfinished function body', () => {
    const source = 'fn demo() requires { guard() } { runtime();';
    const tree = getParser('rattle')!.parse(source)!;
    onTestFinished(() => tree.delete());
    expect(tree.rootNode.hasError).toBe(true);
    const result = extractFromSource('incomplete.rt', source);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['runtime']);
  });

  it.each([
    'fn f() { work(); prove! { check(inner()) ',
    'fn f() { work(); prove! { by { inner() ',
    'fn f() { work(); prove! { by { inner() /*',
    'fn f() { work(); prove! { by { inner() "',
    'fn f() ensures { λ x. x ≡ x } { let s = "🙂"; work(); prove! { by { inner() ',
    'fn f() { work(); prove! { check(a()) by { inner() ',
    'fn f() { work(); prove! { by { nested { check(inner()) } ',
    'fn f() { work(); prove! { λ x, { check(inner()) ',
    'impl T { fn f() { work(); prove! { λ h, check(inner()) ',
    'fn f() { work(); ghost { check(inner()) ',
  ])('does not treat an unfinished proof as runtime code in %s', source => {
    const result = extractFromSource('editing.rt', source);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['work']);
  });

  it('restores later declarations on sync after a proof is closed', async () => {
    const { graph, dir } = temporaryGraph();
    const file = join(dir, 'lib.rt');
    const later = '\nfn b() { c(); }\nfn c() {}';
    const unfinished = 'fn a() { prove! { by { x() }';
    writeFileSync(file, unfinished + later);
    await graph.indexAll();
    const repaired = unfinished + ' } }' + later;
    parseClean(repaired);
    writeFileSync(file, repaired);
    await graph.sync();
    const functions = await graph.getNodesByKind('function');
    expect(functions.map(f => f.name).sort()).toEqual(['a', 'b', 'c']);
    const b = functions.find(f => f.name === 'b')!;
    expect((await graph.getCallees(b.id)).map(c => c.node.name)).toEqual(['c']);
  });

  it('preserves a runtime call after a complete nested proof in an unfinished function', () => {
    const result = extractFromSource('editing.rt', 'fn f() { work(); prove! { by { inner() } } finish();');
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['work', 'finish']);
  });

  it('keeps ordinary calls named prove and ghost even when a comment resembles a proof', () => {
    const source = 'fn f() { prove(parser); /* prove! { */ 1 + ghost();';
    const result = extractFromSource('keywords.rt', source);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['prove', 'ghost']);
  });

  it('keeps ghost items in an impl opaque alongside ordinary methods', () => {
    // Adapted from anthropics/rattle@3237c14, rattle/library/bump/src/lib.rt
    // (Apache-2.0, see fixtures/rattle). The runtime method is a test sentinel.
    const source = `
      unsafe impl Allocator for PerThread {
        ghost heap = { λ _. specs.the_heap };
        ghost Extra = { specs.Extra };
        fn allocate() { allocate_block(); }
      }
    `;
    expect(parseClean(source).descendantsOfType('ghost_item')).toHaveLength(2);
    const result = extractFromSource('heap.rt', source);
    expect(result.nodes.some(n => ['heap', 'Extra'].includes(n.name))).toBe(false);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['allocate_block']);
  });

  it('keeps in-body ghost declarations and nested proof terms out of runtime calls', () => {
    const source = `
      fn run() {
        ghost { from Core use model };
        ghost prop: { T } = { known() };
        prove! { p(inner()) }
        while active() { prove! { invariant(x()) }; work(); }
      }
    `;
    parseClean(source);
    const result = extractFromSource('body.rt', source);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['active', 'work']);
  });

  it('indexes a trait as an interface with its declared methods', () => {
    const result = extractFromSource('traits.rt', 'trait Read { fn read(&self) -> u8; }');
    expect(result.nodes.map(n => [n.kind, n.qualifiedName])).toEqual(expect.arrayContaining([
      ['interface', 'Read'],
      ['method', 'Read::read'],
    ]));
  });

  it('scopes methods to generic and explicitly named implementations', () => {
    const source = `
      struct Cell<T> { value: T }
      impl<T> Cell<T> { fn get(&self) -> &T { &self.value } }
      impl Read for Cell<u8> as Bytes { fn read(&self) -> u8 { self.value } }
    `;
    const result = extractFromSource('impl.rt', source);
    expect(result.nodes.map(n => [n.kind, n.qualifiedName])).toEqual(expect.arrayContaining([
      ['struct', 'Cell'],
      ['class', 'Cell'],
      ['method', 'Cell::get'],
      ['class', 'Bytes'],
      ['method', 'Bytes::read'],
    ]));
  });

  it('indexes referenced, qualified and pointer impls under their target type', () => {
    const result = extractFromSource('impl.rt', `
      impl Read for &Cell { fn read(&self) {} }
      impl Send for queues::Queue<u8> { fn send(&self) {} }
      impl Get for *const store::Entry { fn get(&self) {} }
    `);
    expect(result.nodes.filter(n => n.kind === 'method').map(n => n.qualifiedName))
      .toEqual(['Cell::read', 'Queue::send', 'Entry::get']);
  });

  it('links each trait implementation to its interface, excluding inherent impls', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      trait Read<T> { fn read(&self) -> T; }
      struct Cell;
      impl Cell { fn get(&self) -> u8 { 1 } }
      impl Read<u8> for Cell as Bytes { fn read(&self) -> u8 { self.get() } }
    `);
    await graph.indexAll();
    const [read] = await graph.getNodesByKind('interface');
    expect(read?.name).toBe('Read');
    const classes = await graph.getNodesByKind('class');
    expect(classes.map(n => n.name).sort()).toEqual(['Bytes', 'Cell']);
    for (const impl of classes) {
      const edges = (await graph.getOutgoingEdges(impl.id)).filter(e => e.kind === 'implements');
      expect(edges.map(e => e.target)).toEqual(impl.name === 'Bytes' ? [read!.id] : []);
    }
  });

  it('links a blanket implementation to its scoped trait despite a local namesake', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), 'mod io; trait Read {} impl<T> io::Read for T {}');
    writeFileSync(join(dir, 'io.rt'), 'pub trait Read {}');
    await graph.indexAll();
    const [impl] = await graph.getNodesByKind('class');
    expect(impl?.name).toBe('T');
    const read = (await graph.getNodesByKind('interface')).find(n => n.filePath === 'io.rt')!;
    const edges = (await graph.getOutgoingEdges(impl!.id)).filter(e => e.kind === 'implements');
    expect(edges.map(e => e.target)).toEqual([read.id]);
  });

  it('resolves spaced and commented trait paths on impls and supertraits', async () => {
    const { graph, dir } = temporaryGraph();
    const source = `
      mod io; use crate::io as m;
      trait Read {} trait Write<T> {}
      struct A; struct B;
      impl io :: Read for A {}
      impl m::/* path */Write<u8> for B {}
      trait Sub: 'static + m :: Read + crate::io::/* path */Write<u8> + for<'a> m::Borrow<'a> {}
    `;
    parseClean(source);
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'io.rt'), "pub trait Read {} pub trait Write<T> {} pub trait Borrow<'a> {}");
    await graph.indexAll();
    const traits = await graph.getNodesByKind('interface');
    const base = (name: string) => traits.find(n => n.filePath === 'io.rt' && n.name === name)!.id;
    const impls = await graph.getNodesByKind('class');
    expect(impls).toHaveLength(2);
    for (const impl of impls) {
      const edges = (await graph.getOutgoingEdges(impl.id)).filter(e => e.kind === 'implements');
      expect.soft(edges.map(e => e.target)).toEqual([base(impl.name === 'A' ? 'Read' : 'Write')]);
    }
    const sub = traits.find(n => n.name === 'Sub')!;
    const edges = (await graph.getOutgoingEdges(sub.id)).filter(e => e.kind === 'extends');
    expect(edges.map(e => e.target).sort()).toEqual([base('Read'), base('Write'), base('Borrow')].sort());
  });

  it('resolves trait and module aliases on impl headers independently of value bindings', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'io.rt'), 'pub const Read: u8 = 1; pub trait Read {}');
    writeFileSync(join(dir, 'lib.rt'), `
      mod io; use crate::io::Read as IoRead; use crate::io as m;
      const IoRead: u8 = 0;
      struct A; struct B; impl IoRead for A {} impl m::Read for B {}
    `);
    await graph.indexAll();
    const [read] = await graph.getNodesByKind('interface');
    const impls = await graph.getNodesByKind('class');
    expect(impls).toHaveLength(2);
    for (const impl of impls) {
      const edges = (await graph.getOutgoingEdges(impl.id)).filter(e => e.kind === 'implements');
      expect.soft(edges.map(e => e.target)).toEqual([read!.id]);
    }
  });

  it('keeps module functions distinct from methods and scopes nested symbols', () => {
    const result = extractFromSource('lib.rt', `
      mod external;
      mod inner {
        use crate::external::fetch;
        enum State { Ready, Done }
        fn run() { fetch(); }
      }
    `);
    expect(result.nodes.map(n => [n.kind, n.qualifiedName])).toEqual(expect.arrayContaining([
      ['module', 'external'],
      ['module', 'inner'],
      ['import', 'inner::fetch'],
      ['enum', 'inner::State'],
      ['function', 'inner::run'],
    ]));
  });

  it('does not emit an implements edge for a negative impl', () => {
    const result = extractFromSource('negative.rt', 'trait Send {} struct Cell; impl !Send for Cell {}');
    expect(result.errors).toEqual([]);
    expect(result.nodes.filter(n => n.kind === 'class').map(n => n.name)).toEqual(['Cell']);
    expect(result.unresolvedReferences.some(r => r.referenceKind === 'implements')).toBe(false);
  });

  it('keeps a negative impl distinct from a positive impl at the same position', () => {
    const id = (sign: string) => extractFromSource(
      'flag.rt', `trait Send {} struct Cell; impl ${sign}Send for Cell {}`,
    ).nodes.find(n => n.kind === 'class')!.id;
    expect(id('!')).not.toBe(id(''));
  });

  it('keeps unit structs even though they have no field body', () => {
    const result = extractFromSource('unit.rt', 'pub struct Marker;');
    expect(result.nodes).toContainEqual(expect.objectContaining({
      kind: 'struct', name: 'Marker', visibility: 'public',
    }));
  });

  it('resolves qualified calls and imports across .rt files, ignoring proof-only calls', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod math;
      mod other;
      use crate::math::Value;
      fn run() -> u8
          ghost limit: { proof() }
          requires { proof() }
          ensures { proof() }
      {
          prove! { proof() }
          math::value()
      }
    `);
    writeFileSync(join(dir, 'math.rt'), 'pub struct Value; pub fn value() -> u8 { 1 }');
    writeFileSync(join(dir, 'other.rt'), 'pub struct Value; pub fn value() -> u8 { 0 } fn proof() {}');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const run = functions.find(n => n.name === 'run')!;
    const value = functions.find(n => n.name === 'value' && n.filePath === 'math.rt')!;
    const calls = (await graph.getOutgoingEdges(run.id)).filter(e => e.kind === 'calls');
    expect(calls.map(e => e.target)).toEqual([value.id]);
    const type = (await graph.getNodesByKind('struct')).find(n => n.filePath === 'math.rt')!;
    const file = (await graph.getNodesByKind('file')).find(n => n.filePath === 'lib.rt')!;
    const imports = (await graph.getOutgoingEdges(file.id)).filter(e => e.kind === 'imports');
    expect(imports.map(e => e.target)).toContain(type.id);
  });

  it.each([
    ['as m', 'm'],
    ['::{self, value}', 'sub'],
    ['::{self as m}', 'm'],
  ])('expands a module binding from %s at the start of a qualified call', async (binding, name) => {
    const { graph, dir } = temporaryGraph();
    mkdirSync(join(dir, 'math'));
    const source = `use crate::math::sub ${binding}; fn run() { ${name}::value(); }`;
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'math.rt'), 'pub mod sub;');
    writeFileSync(join(dir, 'math/sub.rt'), 'pub fn value() {}');
    writeFileSync(join(dir, name + '.rt'), 'pub fn value() {}');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect((await graph.getCallees(run.id)).map(c => c.node.filePath)).toEqual(['math/sub.rt']);
  });

  it('keeps std::io::{self} calls out of an unrelated local io module', async () => {
    const { graph, dir } = temporaryGraph();
    const source = readFileSync(join(__dirname, 'fixtures/rattle/clauses.rt'), 'utf8');
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'io.rt'), 'pub fn write() {}');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const greet = functions.find(n => n.name === 'greet')!;
    const local = functions.find(n => n.name === 'write' && n.filePath === 'io.rt')!;
    expect(await graph.getCallees(greet.id)).toEqual([]);
    expect(await graph.getCallers(local.id)).toEqual([]);
  });

  it.each(['crate', 'self'])('keeps Rust mod.rs and Rattle module paths separate for %s in a mixed directory', async root => {
    const { graph, dir } = temporaryGraph();
    mkdirSync(join(dir, 'math'));
    writeFileSync(join(dir, 'lib.rs'), `mod math; fn from_rs() { ${root}::math::solve(); }`);
    writeFileSync(join(dir, 'math/mod.rs'), 'pub fn solve() {}');
    writeFileSync(join(dir, 'lib.rt'), `mod math; fn from_rt() { ${root}::math::solve(); }`);
    writeFileSync(join(dir, 'math.rt'), 'pub fn solve() {}');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    for (const [name, path] of [['from_rs', 'math/mod.rs'], ['from_rt', 'math.rt']]) {
      const caller = functions.find(n => n.name === name)!;
      expect((await graph.getCallees(caller.id)).map(c => c.node.filePath)).toEqual([path]);
    }
  });

  it.each([
    ['.foo', 'rust', '.rs'],
    ['.rt', 'rust', '.rs'],
    ['.foo', 'rattle', '.rt'],
  ])('uses the configured language for %s mapped to %s when resolving crate modules', async (ext, language, suffix) => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'spannercg.json'), JSON.stringify({ extensions: { [ext]: language } }));
    writeFileSync(join(dir, 'lib' + suffix), 'mod math; mod other;');
    writeFileSync(join(dir, 'client' + ext), 'fn run() { crate::math::value(); }');
    writeFileSync(join(dir, 'math' + suffix), 'pub fn value() {}');
    writeFileSync(join(dir, 'other' + suffix), 'pub fn value() {}');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect(run.language).toBe(language);
    expect((await graph.getCallees(run.id)).map(c => c.node.filePath)).toEqual(['math' + suffix]);
  });

  it('uses the module stem for a self path in a custom Rattle extension', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'spannercg.json'), JSON.stringify({ extensions: { '.foo': 'rattle' } }));
    mkdirSync(join(dir, 'client'));
    writeFileSync(join(dir, 'client.foo'), 'mod sub; fn run() { self::sub::value(); }');
    writeFileSync(join(dir, 'client/sub.rt'), 'pub fn value() {}');
    writeFileSync(join(dir, 'sub.rt'), 'pub fn value() {}');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect((await graph.getCallees(run.id)).map(c => c.node.filePath)).toEqual(['client/sub.rt']);
  });

  it('treats mod.rt as an ordinary source file for self-relative paths', async () => {
    const { graph, dir } = temporaryGraph();
    mkdirSync(join(dir, 'mod'));
    writeFileSync(join(dir, 'mod.rt'), 'fn run() { self::inner::value(); }');
    writeFileSync(join(dir, 'inner.rt'), 'pub fn value() {}');
    writeFileSync(join(dir, 'mod/inner.rt'), 'pub fn value() {}');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect((await graph.getCallees(run.id)).map(c => c.node.filePath)).toEqual(['mod/inner.rt']);
  });

  it('keeps unrelated Rust and Rattle functions out of each other’s call graphs', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'app.rt'), 'fn run_rt() { rs_only(); } fn rt_only() {}');
    writeFileSync(join(dir, 'app.rs'), 'fn run_rs() { rt_only(); } fn rs_only() {}');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    expect(functions).toHaveLength(4);
    for (const caller of functions.filter(n => n.name.startsWith('run_'))) {
      expect(await graph.getCallees(caller.id)).toEqual([]);
    }
  });

  it('preserves aliased and wildcard use declarations as imports', () => {
    const result = extractFromSource('lib.rt', `
      pub use crate::offset_in_type as offset_of;
      use base::*;
    `);
    expect(result.nodes.filter(n => n.kind === 'import').map(n => [n.name, n.signature])).toEqual([
      ['offset_of', 'pub use crate::offset_in_type as offset_of;'],
      ['base', 'use base::*;'],
    ]);
    expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
      referenceKind: 'imports', referenceName: 'crate::offset_in_type',
    }));
  });

  it.each([
    ['qualified', 'mod math; fn run() { math::Value(); }'],
    ['imported', 'mod math; use crate::math::Value; fn run() { Value(); }'],
    ['root', 'fn run() { crate::Value(); }'],
  ])('selects the %s function beside a braced struct with the same name', async (kind, caller) => {
    const { graph, dir } = temporaryGraph();
    const definitions = 'pub struct Value { pub x: u8 } pub fn Value() {}';
    parseClean(definitions);
    writeFileSync(join(dir, 'lib.rt'), kind === 'root' ? definitions + ' mod math;' : caller);
    writeFileSync(join(dir, 'math.rt'), kind === 'root' ? caller : definitions);
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const run = functions.find(n => n.name === 'run')!;
    const value = functions.find(n => n.name === 'Value')!;
    expect((await graph.getCallees(run.id)).map(c => c.node.id)).toEqual([value.id]);
  });

  it.each(['const', 'static'])('skips %s function pointers sharing a name with a braced struct', async kind => {
    const { graph, dir } = temporaryGraph();
    const definitions = `
      pub struct Value { pub x: u8 }
      pub ${kind} Value: fn() = f;
      fn f() {}
    `;
    parseClean(definitions);
    writeFileSync(join(dir, 'lib.rt'), definitions + ' mod client;');
    writeFileSync(join(dir, 'client.rt'), `
      use crate::Value;
      fn qualified() { crate::Value(); }
      fn imported() { Value(); }
    `);
    writeFileSync(join(dir, 'other.rt'), 'pub fn Value() {}');
    await graph.indexAll();
    const callers = (await graph.getNodesByKind('function')).filter(n => n.filePath === 'client.rt');
    expect(callers).toHaveLength(2);
    for (const caller of callers) {
      expect.soft(await graph.getCallees(caller.id)).toEqual([]);
    }
  });

  it('normalizes comments and spaces in direct and grouped use paths', async () => {
    const { graph, dir } = temporaryGraph();
    const source = `
      mod math;
      use crate :: math::/* source */left as a;
      use crate::/* group */math :: {right as b};
      fn run() { a(); b(); }
    `;
    parseClean(source);
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'math.rt'), 'pub fn left() {} pub fn right() {}');
    writeFileSync(join(dir, 'other.rt'), 'pub fn a() {} pub fn b() {}');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const run = functions.find(n => n.name === 'run')!;
    const targets = functions.filter(n => n.filePath === 'math.rt').map(n => n.id).sort();
    expect(targets).toHaveLength(2);
    expect.soft((await graph.getCallees(run.id)).map(c => c.node.id).sort()).toEqual(targets);
    const file = (await graph.getNodesByKind('file')).find(n => n.filePath === 'lib.rt')!;
    const imports = (await graph.getOutgoingEdges(file.id)).filter(e => e.kind === 'imports');
    expect(imports.map(e => e.target).sort()).toEqual(targets);
  });

  it('resolves spaced and commented paths by name across files', async () => {
    const { graph, dir } = temporaryGraph();
    const source = `
      mod math; mod other;
      fn spaced() { math :: value(); }
      fn commented() { math::/* note */value(); }
      fn nested() { crate /* note */ :: math
          :: value(); }
    `;
    parseClean(source);
    writeFileSync(join(dir, 'lib.rt'), source);
    for (const file of ['math.rt', 'other.rt']) {
      writeFileSync(join(dir, file), 'pub fn value() {}');
    }
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    for (const name of ['spaced', 'commented', 'nested']) {
      const caller = functions.find(n => n.name === name)!;
      expect((await graph.getCallees(caller.id)).map(c => c.node.filePath), name).toEqual(['math.rt']);
    }
  });

  it('resolves generic calls by their callee, without type arguments', () => {
    const result = extractFromSource('generic.rt', `
      fn run() { foo::<u8>(); math::value::<i32>(); }
      fn foo<T>() {}
    `);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['foo', 'math::value']);
  });

  it('keeps module-level function pointers out of direct calls regardless of declaration order', () => {
    const source = `
      fn target() {}
      fn run() { cb(); hook(); target(); }
      const cb: fn() = target;
      static hook: fn() = target;
      mod inner { fn cb() {} fn use_local() { cb(); } }
    `;
    const root = parseClean(source);
    expect(root.descendantsOfType(['const_item', 'static_item']).map(n => n.type))
      .toEqual(['const_item', 'static_item']);
    const result = extractFromSource('lib.rt', source);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => [r.line, r.referenceName])).toEqual([[3, 'target'], [6, 'cb']]);
  });

  it('resolves crate functions from a submodule despite competing local and sibling names', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), 'mod sub; mod aaa; pub fn helper() {}');
    writeFileSync(join(dir, 'aaa.rt'), 'pub fn helper() {}');
    writeFileSync(join(dir, 'sub.rt'), `
      fn helper() {}
      fn rooted() { crate::helper(); }
      fn imported() { use crate::helper as root; root(); }
      fn here() { helper(); }
    `);
    await graph.indexAll();
    const nodes = await graph.getNodesByKind('function');
    for (const [caller, target] of [['rooted', 'lib.rt'], ['imported', 'lib.rt'], ['here', 'sub.rt']]) {
      const calls = await graph.getCallees(nodes.find(n => n.name === caller)!.id);
      expect.soft(calls.filter(c => c.edge.kind === 'calls').map(c => c.node.filePath), caller).toEqual([target]);
    }
  });

  it('imports root types and calls the root tuple constructor despite same-named items', async () => {
    const { graph, dir } = temporaryGraph();
    const types = 'pub struct Value(pub u8); impl Value {} pub enum State { Ready } pub trait Read {}';
    writeFileSync(join(dir, 'lib.rt'), 'mod sub; mod other; ' + types);
    writeFileSync(join(dir, 'other.rt'), types);
    writeFileSync(join(dir, 'sub.rt'), `
      use crate::{Value, State, Read};
      fn make() -> Value { crate::Value(1) }
    `);
    await graph.indexAll();
    const file = (await graph.getNodesByKind('file')).find(n => n.filePath === 'sub.rt')!;
    const make = (await graph.getNodesByKind('function')).find(n => n.name === 'make')!;
    const rootId = async (kind: 'struct' | 'enum' | 'interface') =>
      (await graph.getNodesByKind(kind)).find(n => n.filePath === 'lib.rt')!.id;
    const value = await rootId('struct');
    const imports = (await graph.getOutgoingEdges(file.id)).filter(e => e.kind === 'imports');
    expect.soft(imports.map(e => e.target).sort()).toEqual([value, await rootId('enum'), await rootId('interface')].sort());
    const constructors = (await graph.getOutgoingEdges(make.id)).filter(e => e.kind === 'instantiates');
    expect(constructors.map(e => e.target)).toEqual([value]);
  });

  it('keeps qualified struct literals in the type namespace beside same-named functions', async () => {
    const { graph, dir } = temporaryGraph();
    const source = `
      mod math;
      use crate::math::Value as Imported;
      struct Value { value: u8 }
      fn build() {
        math::Value { x: 1 };
        math :: /* path */ Value::<u8> { x: 2 };
        Imported { x: 3 };
        Value { value: 4 };
      }
    `;
    parseClean(source);
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'math.rt'), 'pub struct Value<T> { pub x: T } pub fn Value() {}');
    await graph.indexAll();
    const build = (await graph.getNodesByKind('function')).find(n => n.name === 'build')!;
    const structs = await graph.getNodesByKind('struct');
    const remote = structs.find(n => n.filePath === 'math.rt')!.id;
    const local = structs.find(n => n.filePath === 'lib.rt')!.id;
    const sites = (await graph.getOutgoingEdges(build.id)).filter(e => e.kind === 'instantiates');
    expect(sites.map(e => [e.line, e.target]).sort()).toEqual([[6, remote], [7, remote], [8, remote], [9, local]]);
  });

  it('imports a module’s struct and constant without treating its impl as a constructor', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'math.rt'), 'impl Value {} pub struct Value(pub u8); pub const READ: fn() = f; fn f() {}');
    writeFileSync(join(dir, 'lib.rt'), 'mod math; use crate::math::{Value, READ}; fn run() { math::Value(1); READ(); }');
    await graph.indexAll();
    const file = (await graph.getNodesByKind('file')).find(n => n.filePath === 'lib.rt')!;
    const [value] = await graph.getNodesByKind('struct');
    const [read] = await graph.getNodesByKind('variable');
    const imports = (await graph.getOutgoingEdges(file.id)).filter(e => e.kind === 'imports');
    expect.soft(imports.map(e => e.target).sort()).toEqual([value!.id, read!.id].sort());
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect((await graph.getCallees(run.id)).map(c => [c.edge.kind, c.node.id])).toEqual([['instantiates', value!.id]]);
  });

  it('targets the root module declaration for a direct module import', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), 'mod sub; pub mod math;');
    writeFileSync(join(dir, 'math.rt'), 'pub fn get() {}');
    writeFileSync(join(dir, 'sub.rt'), 'use crate::math; fn run() { math::get(); }');
    await graph.indexAll();
    const source = (await graph.getNodesByKind('file')).find(n => n.filePath === 'sub.rt')!;
    const math = (await graph.getNodesByKind('module')).find(n => n.name === 'math')!;
    const imports = (await graph.getOutgoingEdges(source.id)).filter(e => e.kind === 'imports');
    expect(imports.map(e => e.target)).toEqual([math.id]);
  });

  it('imports root aliases and constants without calling through a function pointer', async () => {
    const { graph, dir } = temporaryGraph();
    const items = 'pub type Byte = u8; fn get() -> Byte { 1 } pub const READ: fn() -> Byte = get;';
    writeFileSync(join(dir, 'lib.rt'), 'mod sub; mod other; ' + items);
    writeFileSync(join(dir, 'other.rt'), items);
    writeFileSync(join(dir, 'sub.rt'), 'use crate::{Byte, READ}; fn load() -> Byte { READ() }');
    await graph.indexAll();
    const file = (await graph.getNodesByKind('file')).find(n => n.filePath === 'sub.rt')!;
    const imports = (await graph.getOutgoingEdges(file.id)).filter(e => e.kind === 'imports');
    const byte = (await graph.getNodesByKind('type_alias')).find(n => n.filePath === 'lib.rt')!;
    const read = (await graph.getNodesByKind('variable')).find(n => n.filePath === 'lib.rt')!;
    expect(imports.map(e => e.target).sort()).toEqual([byte.id, read.id].sort());
    const load = (await graph.getNodesByKind('function')).find(n => n.name === 'load')!;
    expect((await graph.getOutgoingEdges(load.id)).filter(e => e.kind === 'calls')).toEqual([]);
  });

  it('selects the associated function within its module for an imported type alias', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod cell; mod other;
      use crate::cell::Cell as Local;
      fn run() { Local::read(); }
    `);
    const item = 'pub struct Cell; impl Cell { pub fn read() {} }';
    writeFileSync(join(dir, 'cell.rt'), 'pub fn read() {} ' + item);
    writeFileSync(join(dir, 'other.rt'), item);
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    const calls = (await graph.getCallees(run.id)).filter(c => c.edge.kind === 'calls');
    expect(calls.map(c => [c.node.filePath, c.node.qualifiedName])).toEqual([['cell.rt', 'Cell::read']]);
  });

  it('looks up an associated function through explicit generic arguments on its owner', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod cell; mod other; use crate::cell::Cell as Local;
      fn run() { Local::<u8>::read(); crate::cell::Cell::<Vec<u8>>::make::<bool>(); }
    `);
    const item = 'pub struct Cell<T>(T); impl<T> Cell<T> { pub fn read() {} pub fn make<U>() {} }';
    writeFileSync(join(dir, 'cell.rt'), item);
    writeFileSync(join(dir, 'other.rt'), item);
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    const calls = (await graph.getCallees(run.id)).filter(c => c.edge.kind === 'calls');
    expect(calls.map(c => [c.node.filePath, c.node.qualifiedName]).sort())
      .toEqual([['cell.rt', 'Cell::make'], ['cell.rt', 'Cell::read']]);
  });

  it.each(['self', 'crate'])('resolves %s paths to items and associated functions in the root file', async prefix => {
    const { graph, dir } = temporaryGraph();
    const items = 'pub fn helper() {} pub struct Cell; impl Cell { pub fn read() {} }';
    writeFileSync(join(dir, 'lib.rt'),
      `mod other; ${items} fn run() { ${prefix}::helper(); ${prefix}::Cell::read(); }`);
    writeFileSync(join(dir, 'other.rt'), items);
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    const calls = await graph.getCallees(run.id);
    expect(calls.map(c => [c.node.filePath, c.node.qualifiedName]).sort())
      .toEqual([['lib.rt', 'Cell::read'], ['lib.rt', 'helper']]);
  });

  it('keeps a bare path in a submodule separate from a root sibling', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), 'mod io; mod sub;');
    writeFileSync(join(dir, 'io.rt'), 'pub fn write() {}');
    writeFileSync(join(dir, 'sub.rt'), `
      mod io { pub fn write() {} }
      fn local() { io::write(); }
      fn root() { crate::io::write(); }
    `);
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const targets = async (name: string) => (await graph.getCallees(functions.find(n => n.name === name)!.id))
      .map(c => [c.node.filePath, c.node.qualifiedName]);
    expect(await targets('root')).toEqual([['io.rt', 'write']]);
    expect(await targets('local')).toEqual([['sub.rt', 'io::write']]);
  });

  it('keeps a declared inline module ahead of a stray file and ignores unimported root paths', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod sub;
      mod other;
      mod io { pub fn write() {} }
      fn local() { io::write(); }
      fn here() { self::io::write(); }
    `);
    writeFileSync(join(dir, 'io.rt'), 'pub fn write() {}');
    writeFileSync(join(dir, 'other.rt'), 'pub fn read() {}');
    writeFileSync(join(dir, 'sub.rt'), 'fn missing() { other::read(); } fn root() { crate::io::write(); }');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const targets = async (name: string) => (await graph.getCallees(functions.find(n => n.name === name)!.id))
      .map(c => [c.node.filePath, c.node.qualifiedName]);
    expect.soft(await targets('missing')).toEqual([]);
    expect(await targets('local')).toEqual([['lib.rt', 'io::write']]);
    expect.soft(await targets('here')).toEqual([['lib.rt', 'io::write']]);
    expect(await targets('root')).toEqual([['lib.rt', 'io::write']]);
  });

  it('does not resolve self inside an inline module to a file-level namesake', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'),
      'fn helper() {} mod inner { use self::helper as h; fn helper() {} fn run() { self::helper(); h(); } }');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect((await graph.getCallees(run.id)).map(c => c.node.qualifiedName)).not.toContain('helper');
  });

  it('keeps inline super paths and aliases from binding to a parent directory', async () => {
    const { graph, dir } = temporaryGraph();
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'other.rt'), 'pub fn helper() {}');
    writeFileSync(join(dir, 'sub', 'leaf.rt'),
      'fn outer() { super::other::helper(); } ' +
      'mod inner { use super::other::helper as h; fn run() { super::other::helper(); h(); } }');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const outer = functions.find(n => n.name === 'outer')!;
    const run = functions.find(n => n.name === 'run')!;
    expect((await graph.getCallees(outer.id)).map(c => c.node.filePath)).toEqual(['sub/other.rt']);
    expect((await graph.getCallees(run.id)).map(c => c.node.filePath)).toEqual([]);
    expect((await graph.getNodesByKind('import')).map(n => n.name)).toEqual(['h']);
    const helper = functions.find(n => n.name === 'helper')!;
    expect((await graph.getIncomingEdges(helper.id)).filter(e => e.kind === 'imports')).toEqual([]);
  });

  it('does not treat inline relative wildcard imports as paths from the file', () => {
    const result = extractFromSource('lib.rt', `
      use super::other::public::*;
      mod inner { use super::other::private::*; use self::local::*; }
    `);
    expect(result.nodes.filter(n => n.kind === 'import')).toHaveLength(3);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'imports')
      .map(r => r.referenceName)).toEqual(['super::other::public']);
  });

  it('resolves an aliased supertrait without binding an unrelated name', async () => {
    const { graph, dir } = temporaryGraph();
    const source = 'mod io; use crate::io::Read as IoRead; trait Sub: IoRead<u8> {}';
    expect(parseClean(source).descendantsOfType('trait_bounds')).toHaveLength(1);
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'io.rt'), 'pub trait Read<T> {}');
    writeFileSync(join(dir, 'other.rt'), 'pub trait IoRead<T> {}');
    await graph.indexAll();
    const traits = await graph.getNodesByKind('interface');
    const sub = traits.find(n => n.name === 'Sub')!;
    const read = traits.find(n => n.filePath === 'io.rt')!;
    const bases = (await graph.getOutgoingEdges(sub.id)).filter(e => e.kind === 'extends');
    expect(bases.map(e => e.target)).toEqual([read.id]);
  });

  it('binds Self to the enclosing impl when another type has the same method', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'cell.rt'), 'struct Cell; impl Cell { fn a() { Self::b(); } fn b() {} }');
    writeFileSync(join(dir, 'other.rt'), 'struct Other; impl Other { fn b() {} }');
    await graph.indexAll();
    const a = (await graph.getNodesByKind('method')).find(n => n.qualifiedName === 'Cell::a')!;
    const calls = await graph.getCallees(a.id);
    expect(calls.map(c => [c.node.filePath, c.node.qualifiedName])).toEqual([['cell.rt', 'Cell::b']]);
  });

  it('leaves Self unresolved when multiple implementations define the method', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'cell.rt'), `
      trait Other { fn b(); }
      struct Cell;
      impl Cell { fn a() { Self::b(); } fn b() {} }
      impl Other for Cell { fn b() {} }
    `);
    await graph.indexAll();
    const methods = await graph.getNodesByKind('method');
    expect(methods.filter(n => n.qualifiedName === 'Cell::b')).toHaveLength(2);
    const a = methods.find(n => n.qualifiedName === 'Cell::a')!;
    expect(await graph.getCallees(a.id)).toEqual([]);
  });

  it.each([1, 2])('does not guess between two crate roots with %i definitions of helper', async count => {
    const { graph, dir } = temporaryGraph();
    const root = 'mod sub; mod cell; ';
    writeFileSync(join(dir, 'lib.rt'), root + 'pub fn helper() {}');
    writeFileSync(join(dir, 'main.rt'), root + (count === 2 ? 'pub fn helper() {}' : ''));
    writeFileSync(join(dir, 'sub.rt'), 'use crate::cell::Cell; fn run() { crate::helper(); Cell::read(); }');
    writeFileSync(join(dir, 'cell.rt'), `
      pub struct Cell;
      impl A for Cell { fn read() {} }
      impl B for Cell { fn read() {} }
    `);
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect((await graph.getCallees(run.id)).filter(c => c.edge.kind === 'calls')).toEqual([]);
  });

  it('uses explicit and renamed bindings when other files define the same function', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod math;
      mod aaa;
      use crate::math::solve;
      use crate::math::sum as add;
      fn run() { solve(); add(); }
    `);
    writeFileSync(join(dir, 'math.rt'), 'pub fn solve() {} pub fn sum() {}');
    writeFileSync(join(dir, 'aaa.rt'), 'pub fn solve() {} pub fn add() {}');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    const callees = await graph.getCallees(run.id);
    expect(callees.map(c => [c.node.filePath, c.node.name]).sort()).toEqual([
      ['math.rt', 'solve'], ['math.rt', 'sum'],
    ]);
  });

  it.each(['root', 'nested'])('calls a local function alongside an imported braced struct in %s', async scope => {
    const { graph, dir } = temporaryGraph();
    const body = `
      use crate::remote::Value;
      fn run() { Value(); Value::make(); }
      fn Value() {}
    `;
    const source = 'mod remote; ' + (scope === 'root' ? body : `mod nested { ${body} }`);
    parseClean(source);
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'remote.rt'), 'pub struct Value { pub x: u8 } impl Value { pub fn make() {} }');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    const calls = await graph.getCallees(run.id);
    expect(calls.map(c => [c.node.filePath, c.node.name]).sort()).toEqual([
      ['lib.rt', 'Value'], ['remote.rt', 'make'],
    ]);
  });

  it('does not call a braced struct imported inside a function', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod math;
      fn Value() {}
      fn run() { use crate::math::Value; Value(); }
    `);
    writeFileSync(join(dir, 'math.rt'), 'pub struct Value { pub x: u8 }');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    const edges = await graph.getOutgoingEdges(run.id);
    expect(edges.filter(e => e.kind === 'instantiates')).toEqual([]);
  });

  it('implements a local trait alongside an imported function alias', async () => {
    const { graph, dir } = temporaryGraph();
    const source = `
      mod remote; use crate::remote::read as Read;
      trait Read {} struct Cell; impl Read for Cell {}
      fn run() { Read(); }
    `;
    parseClean(source);
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'remote.rt'), 'pub fn read() {}');
    await graph.indexAll();
    const [impl] = await graph.getNodesByKind('class');
    const [trait] = await graph.getNodesByKind('interface');
    const edges = (await graph.getOutgoingEdges(impl.id)).filter(e => e.kind === 'implements');
    expect(edges.map(e => e.target)).toEqual([trait.id]);
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect((await graph.getCallees(run.id)).map(c => c.node.name)).toEqual(['read']);
  });

  it('keeps imported value calls visible behind a block-local braced struct only', async () => {
    const { graph, dir } = temporaryGraph();
    const source = `
      mod remote;
      use crate::remote::Foo;
      fn braced() { struct Foo { x: u8 } Foo(); }
      fn tuple() { struct Foo(u8); Foo(1); }
      fn unit() { struct Foo; Foo(); }
    `;
    const types = parseClean(source).descendantsOfType('struct_item');
    expect(types.map(t => t.childForFieldName('body')?.type))
      .toEqual(['field_declaration_list', 'ordered_field_declaration_list', undefined]);
    writeFileSync(join(dir, 'lib.rt'), source);
    writeFileSync(join(dir, 'remote.rt'), 'pub fn Foo() {}');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const target = functions.find(n => n.name === 'Foo')!;
    const edges = (await graph.getIncomingEdges(target.id)).filter(e => e.kind === 'calls');
    const braced = functions.find(n => n.name === 'braced')!;
    expect(edges.map(e => e.source)).toEqual([braced.id]);
  });

  it('does not resolve a block-local constructor or trait to a file import', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod remote; use crate::remote::{Value, Read};
      fn run() {
        struct Value(u8); trait Read {} impl Read for Value {}
        Value(1); Value::make();
      }
      fn other() { Value(1); }
    `);
    writeFileSync(join(dir, 'remote.rt'), 'pub struct Value(u8); pub trait Read {} impl Value { pub fn make() {} }');
    await graph.indexAll();
    const fns = await graph.getNodesByKind('function');
    const run = fns.find(n => n.name === 'run')!;
    const other = fns.find(n => n.name === 'other')!;
    const impl = (await graph.getNodesByKind('class')).find(n => n.filePath === 'lib.rt')!;
    expect((await graph.getCallees(run.id)).map(c => c.node.filePath)).not.toContain('remote.rt');
    expect((await graph.getCallees(other.id)).map(c => c.node.filePath)).toEqual(['remote.rt']);
    expect((await graph.getOutgoingEdges(impl.id)).filter(e => e.kind === 'implements')).toEqual([]);
  });

  it('lets a function-local use shadow a file binding without affecting siblings', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod math;
      mod aaa;
      use crate::aaa::solve;
      fn run() { use crate::math::solve; solve(); }
      fn other() { solve(); }
    `);
    for (const file of ['math.rt', 'aaa.rt']) writeFileSync(join(dir, file), 'pub fn solve() {}');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    for (const [name, file] of [['run', 'math.rt'], ['other', 'aaa.rt']]) {
      const caller = functions.find(n => n.name === name)!;
      expect((await graph.getCallees(caller.id)).map(c => c.node.filePath)).toEqual([file]);
    }
    const file = join(dir, 'lib.rt');
    writeFileSync(file, readFileSync(file, 'utf8').replace('use crate::math::solve;', ''));
    await graph.sync();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    expect((await graph.getCallees(run.id)).map(c => c.node.filePath)).toEqual(['aaa.rt']);
  });

  it('binds same-line closures and local functions to their own declarations', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), [
      'fn a() { let cb = || {}; cb(); } fn b() { let cb = || {}; cb(); }',
      'fn c() { local(); fn local() {} } fn d() { local(); fn local() {} }',
    ].join('\n'));
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    for (const name of ['a', 'b', 'c', 'd']) {
      const caller = functions.find(n => n.name === name)!;
      const target = name + (name === 'a' || name === 'b' ? '::cb' : '::local');
      expect((await graph.getCallees(caller.id)).map(c => c.node.qualifiedName)).toEqual([target]);
    }
  });

  it('does not rewrite local functions or a later closure binding to an imported function', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod remote;
      use crate::remote::{solve, next};
      fn run() { solve(); fn solve() {} }
      fn run_closure() { let next = |x| x; next(1); }
      fn run_mut() { let mut next = || {}; next(); }
      fn run_before() { next(0); let next = |x| x; }
      fn run_late() { let cb = |x| x; cb(1); use crate::remote::next as cb; }
    `);
    writeFileSync(join(dir, 'remote.rt'), 'pub fn solve() {} pub fn next(x: u8) {}');
    await graph.indexAll();
    const functions = await graph.getNodesByKind('function');
    const callees = async (name: string) => {
      const caller = functions.find(n => n.name === name)!;
      return (await graph.getCallees(caller.id)).map(c => [c.node.filePath, c.node.qualifiedName]);
    };
    expect(await callees('run')).toEqual([['lib.rt', 'run::solve']]);
    expect(await callees('run_closure')).toEqual([['lib.rt', 'run_closure::next']]);
    expect(await callees('run_mut')).toEqual([['lib.rt', 'run_mut::next']]);
    expect(await callees('run_before')).toEqual([['remote.rt', 'next']]);
    // getCallees also traverses imports. Only the local closure is called.
    const late = functions.find(n => n.name === 'run_late')!;
    expect((await graph.getCallees(late.id)).map(c => [c.edge.kind, c.node.qualifiedName]).sort())
      .toEqual([['calls', 'run_late::cb'], ['imports', 'next']]);
  });

  it('never links a call through a parameter to the shadowed imported function', async () => {
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod remote;
      use crate::remote::solve;
      fn apply(solve: fn()) { solve(); }
      fn run() { solve(); }
    `);
    writeFileSync(join(dir, 'remote.rt'), 'pub fn solve() {}');
    await graph.indexAll();
    const nodes = await graph.getNodesByKind('function');
    const callees = async (name: string) =>
      (await graph.getCallees(nodes.find(n => n.name === name)!.id)).map(c => c.node.filePath);
    expect(await callees('apply')).toEqual([]);
    expect(await callees('run')).toEqual(['remote.rt']);
  });

  it('keeps a hidden outer variable from turning into a call to a same-named item', async () => {
    // Rattle's local_items/errors/bodies.stderr diagnoses OuterVariable here.
    // A new use inside the nested item can explicitly bind the function again.
    const { graph, dir } = temporaryGraph();
    writeFileSync(join(dir, 'lib.rt'), `
      mod remote;
      use crate::remote::{solve, other, local};
      fn count() -> u8 { 1 }
      fn hides(count: u8) {
        fn hidden() -> u8 { count() }
        fn explicit() -> u8 { use crate::count; count() }
      }
      fn outer(solve: fn()) {
        let other = solve;
        let callback = || {};
        fn local() {}
        fn inner() { solve(); other(); local(); callback(); }
        let capture = || { solve(); other(); callback(); };
      }
    `);
    writeFileSync(join(dir, 'remote.rt'), 'pub fn solve() {} pub fn other() {} pub fn local() {}');
    await graph.indexAll();
    const nodes = await graph.getNodesByKind('function');
    const calls = async (name: string) => {
      const caller = nodes.find(n => n.name === name)!;
      return (await graph.getCallees(caller.id)).filter(c => c.edge.kind === 'calls')
        .map(c => [c.node.name, c.node.filePath]).sort();
    };
    expect(await calls('hidden')).toEqual([]);
    expect(await calls('explicit')).toEqual([['count', 'lib.rt']]);
    expect(await calls('inner')).toEqual([['local', 'lib.rt']]);
    expect(await calls('capture')).toEqual([['callback', 'lib.rt']]);
  });

  it('limits pattern and item shadowing to the scope in which a value is bound', () => {
    const source = `use crate::remote::solve;
      fn tuple() { let (solve, _) = pair; solve(); }
      fn fields() { let Config { solve } = options; solve(); }
      fn alias() { let Config { solve: other } = options; solve(); }
      fn loops() { for solve in fs { solve(); } solve(); }
      fn choices() { if let Some(solve) = opt { solve(); } else { solve(); } }
      fn arms() { match opt { Some(solve) if solve() => solve(), _ => solve() } }
      fn constant() { const solve: fn() = f; solve(); }
      fn stored() { static solve: fn() = f; solve(); }
      fn closure() { let cb = |solve| solve(); solve(); }
      fn local() { let solve = solve(); solve(); }
      fn nested((solve, _): (fn(), u8)) { solve(); }
    `;
    parseClean(source);
    const result = extractFromSource('patterns.rt', source);
    const calls = result.unresolvedReferences.filter(r => r.referenceKind === 'calls');
    expect(calls.map(r => r.line)).toEqual([4, 5, 6, 7, 10, 11]);
    expect(calls.every(r => r.referenceName === 'crate::remote::solve')).toBe(true);
  });

  it('shadows imports only after a let-chain binding, including later conditions', () => {
    const source = `
      use crate::remote::solve;
      fn choices() {
        if let Some(solve) = solve() && ready && solve() { solve(); }
        else { solve(); }
        while ready && let Some(solve) = item && ready && solve() { solve(); }
        solve();
      }
    `;
    expect(parseClean(source).descendantsOfType('let_chain')).toHaveLength(2);
    const result = extractFromSource('conditions.rt', source);
    const calls = result.unresolvedReferences.filter(r => r.referenceKind === 'calls');
    expect(calls.map(r => [r.line, r.referenceName])).toEqual([
      [4, 'crate::remote::solve'], [5, 'crate::remote::solve'], [7, 'crate::remote::solve'],
    ]);
  });

  it('keeps an inline closure parameter local to the callback', () => {
    const result = extractFromSource('callback.rt', `
      use crate::remote::solve;
      fn run() {
        apply(|solve| solve());
        solve();
      }
    `);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => [r.referenceName, r.line])).toEqual([['apply', 4], ['crate::remote::solve', 5]]);
  });

  it('restores an outer use after leaving a block containing an alias', () => {
    const result = extractFromSource('lib.rt', `
      use crate::outer::solve;
      fn run() {
        solve();
        { use crate::inner::add as solve; solve(); }
        solve();
      }
    `);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['crate::outer::solve', 'crate::inner::add', 'crate::outer::solve']);
  });

  it('avoids guessing a callable when two same-scope imports disagree', () => {
    const result = extractFromSource('unfinished.rt', `
      use crate::left::solve;
      use crate::right::solve;
      fn run() { solve(); }
    `);
    expect(result.nodes.filter(n => n.kind === 'import')).toHaveLength(2);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')).toEqual([]);
  });

  it('does not fall back to an outer import while conflicting block imports are in scope', () => {
    const result = extractFromSource('editing.rt', `
      use crate::outer::solve;
      fn run() {
        { use crate::left::solve; use crate::right::solve; solve(); }
        solve();
      }
    `);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => [r.line, r.referenceName])).toEqual([[5, 'crate::outer::solve']]);
  });

  it('keeps same-line trait and implementation methods distinct', () => {
    const result = extractFromSource('inline.rt',
      'trait Read { fn read(&self); } impl Read for Cell { fn read(&self) {} }');
    const methods = result.nodes.filter(n => n.kind === 'method');
    expect(methods.map(n => n.qualifiedName)).toEqual(['Read::read', 'Cell::read']);
    expect(methods[0]!.id).not.toEqual(methods[1]!.id);
  });

  it('preserves trait impl and method IDs across generic argument spacing changes', () => {
    const ids = (args: string) =>
      extractFromSource('cell.rt', `impl Read<${args}> for Cell<${args}> { fn read() {} }`).nodes
        .filter(n => n.kind === 'class' || n.kind === 'method').map(n => n.id);
    expect(ids('u8')).toHaveLength(2);
    expect(ids(' u8 ')).toEqual(ids('u8'));
    expect(ids('u16')).not.toEqual(ids('u8'));
  });

  it('keeps the impl ID when a leading ghost declaration is renamed', () => {
    const id = (name: string) => {
      const source = `impl Cell { ghost ${name}: { Prop }; fn read() {} }`;
      parseClean(source);
      return extractFromSource('cell.rt', source).nodes.find(n => n.kind === 'class')!.id;
    };
    expect(id('lemma')).toEqual(id('renamed'));
  });

  it('keeps an inherent impl ID across a whitespace-only indentation change', () => {
    const impl = 'impl Cell { fn read() {} }';
    const classId = (source: string) => extractFromSource('cell.rt', source).nodes.find(n => n.kind === 'class')!.id;
    expect(classId('    ' + impl)).toBe(classId(impl));
  });

  it('keeps two empty inherent impls on one line distinct', () => {
    const result = extractFromSource('cell.rt', 'struct Cell; impl Cell {} impl Cell {}');
    const impls = result.nodes.filter(n => n.kind === 'class' && n.name === 'Cell');
    expect(impls).toHaveLength(2);
    expect(impls[0]!.id).not.toBe(impls[1]!.id);
  });

  it('retains distinct IDs for same-line inherent impls across a body edit', async () => {
    const { graph, dir } = temporaryGraph();
    const file = join(dir, 'cell.rt');
    const source = 'impl Cell { fn a() {} } impl Cell { fn b() {} }';
    writeFileSync(file, source);
    await graph.indexAll();
    const ids = async () => (await graph.getNodesByKind('class')).map(n => n.id).sort();
    const before = await ids();
    expect(new Set(before).size).toBe(2);
    writeFileSync(file, source.replace('b() {}', 'b() { work(); }'));
    await graph.sync();
    expect(await ids()).toEqual(before);
  });

  it.each([
    ['trait', 'impl A for Cell { fn read() {} } ', 'impl B for Cell { fn read() {} }'],
    ['inherent', 'impl Cell { fn a() {} } ', 'impl Cell { fn b() {} }'],
    ['specialized', 'impl Cell<u8> { fn get() {} } ', 'impl Cell<u16> { fn get() {} }'],
  ])('preserves the second same-line %s impl and its method when deletion shifts their columns', async (_, before, after) => {
    const { graph, dir } = temporaryGraph();
    const file = join(dir, 'cell.rt');
    writeFileSync(file, before + after);
    await graph.indexAll();
    const getIds = async () => {
      const ids = [];
      for (const kind of ['class', 'method'] as const) {
        const nodes = await graph.getNodesByKind(kind);
        ids.push(nodes.sort((a, b) => a.startColumn - b.startColumn).map(n => n.id));
      }
      return ids;
    };
    const initial = await getIds();
    expect(initial.map(ids => new Set(ids).size)).toEqual([2, 2]);
    writeFileSync(file, after);
    await graph.sync();
    expect(await getIds()).toEqual(initial.map(ids => [ids[1]]));
  });

  it('keeps a call to an impl method when an earlier namesake leaves the line', async () => {
    const { graph, dir } = temporaryGraph();
    const target = join(dir, 'cell.rt');
    const impl = 'impl Cell { fn read() {} }';
    writeFileSync(target, 'trait Other { fn read(); } ' + impl);
    writeFileSync(join(dir, 'lib.rt'), 'mod cell; fn run() { Cell::read(); }');
    await graph.indexAll();
    const run = (await graph.getNodesByKind('function')).find(n => n.name === 'run')!;
    const methods = await graph.getNodesByKind('method');
    const read = methods.find(n => n.qualifiedName === 'Cell::read')!;
    const calls = async () => (await graph.getCallees(run.id)).map(c => c.node.id);
    expect(await calls()).toEqual([read.id]);
    writeFileSync(target, impl);
    await graph.sync();
    expect(await calls()).toEqual([read.id]);
  });

  it('binds grouped imports declared after use without leaking them to sibling modules', () => {
    const result = extractFromSource('lib.rt', `
      mod left {
        fn run() { solve(); add(); }
        use crate::math::{solve, sum as add};
      }
      mod right { fn run() { solve(); } }
    `);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => r.referenceName)).toEqual(['crate::math::solve', 'crate::math::sum', 'solve']);
  });
});
