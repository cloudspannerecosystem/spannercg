/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { FunctionReuse, type FunctionCheckpoint } from './function-reuse';
import type * as TS from 'typescript';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

export interface TypeScriptOptions {
  /** Project-relative tsconfig and additional package export conditions. */
  config?: string;
  conditions?: readonly string[];
  /** Pinned external typings at virtual project-relative node_modules paths. */
  declarations?: ReadonlyMap<string,string>;
  /** Snapshot-relative reads. When supplied, never mix in the local checkout. */
  source?: {
    readFile(file: string): string | undefined;
    fileExists(file: string): boolean;
    directoryExists(dir: string): boolean;
    preload?(paths: readonly string[]): void;
  };
}

type Lexical = { declaration: TS.Identifier; answer?: string | null; inherited?: boolean };
type Bindings = Map<string, Map<string, string>>;

/** One semantic view per snapshot. Only explicit callers require TypeScript. */
export class TypeScriptCalls {
  private readonly ts: typeof TS = require('typescript');
  private readonly root: string;
  private readonly program: TS.Program;
  private readonly imports = new Map<string, Set<string>>();
  private readonly sites = new WeakMap<TS.SourceFile, Map<number, TS.CallExpression[]>>();
  private readonly partial = new WeakSet<TS.SourceFile>();
  private readonly symbols = new WeakMap<TS.SourceFile, Map<string, { start: number; id: string }[]>>();

  private readonly reuse: boolean;
  private readonly lexical = new WeakMap<TS.SourceFile, Map<string, Lexical>>();
  private readonly answers = new WeakMap<TS.Symbol, string | null>();
  // Only strings escape this program. No earlier checker, coordinates or misses.
  private readonly bindings: Bindings = new Map();
  private readonly prior?: Bindings;
  readonly functions?: FunctionReuse;
  readonly stats = { skippedBodies: 0, skippedCalls: 0, skippedMisses: 0, checks: 0, inherited: 0, lexical: 0, symbol: 0 };

  constructor(private readonly context: ResolutionContext, options: TypeScriptOptions, changed: readonly string[] = [],
    previous?: TypeScriptCalls, modified: readonly string[] = [], private checkpoint?: FunctionCheckpoint) {
    this.root = context.getProjectRoot();
    const { ts, root } = this;
    const { source, config, conditions } = options;
    this.reuse = !!source && process.env.SPANNERCG_TS_REUSE === '1';
    if (this.reuse) this.prior = previous?.bindings;
    // Explicit inputs only. Resolving an import must never consult a dirty
    // checkout or the compiler process's own ambient node_modules tree.
    const extra = new Map(options.declarations);
    if (!source && extra.size) throw Error('Pinned typings require a snapshot source');
    const dirs = new Set<string>();
    for (const file of extra.keys()) {
      if (!file.startsWith('node_modules/') || path.posix.normalize(file) !== file ||
          !/(?:\.d\.[cm]?ts|\/package\.json)$/.test(file)) throw Error('Invalid declaration path: '+file);
      for (let dir=path.posix.dirname(file); dir!=='.' && !dirs.has(dir); dir=path.posix.dirname(dir)) dirs.add(dir);
    }
    const lib = path.dirname(ts.getDefaultLibFilePath({}));
    const reads = {
      getCurrentDirectory: () => root,
      ...(source && {
        readFile: (f: string) => f.startsWith(lib + path.sep) ? ts.sys.readFile(f) : source.readFile(this.relative(f)) ?? extra.get(this.relative(f)),
        fileExists: (f: string) => f.startsWith(lib + path.sep) ? ts.sys.fileExists(f) : source.fileExists(this.relative(f)) || extra.has(this.relative(f)),
        directoryExists: (dir: string) => dir === lib || dir === root || source.directoryExists(this.relative(dir)) || dirs.has(this.relative(dir)),
        realpath: (f: string) => f, getDirectories: () => [], readDirectory: () => [],
      }),
    };
    const system = { ...ts.sys, ...reads };
    const roots = [...new Set([...context.getAllFiles(), ...changed])].sort()
      .filter(f => /\.[cm]?tsx?$/i.test(f)).map(f => path.resolve(root, f)).filter(system.fileExists);
    const dirty = new Set(modified);
    let old = previous?.program;
    source?.preload?.(roots.filter(f => !old?.getSourceFile(f) || dirty.has(this.relative(f))).map(f => this.relative(f)));
    const file = path.resolve(root, config ?? 'tsconfig.json');
    let settings: TS.CompilerOptions = { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022 };
    if (config || system.fileExists(file)) {
      const diagnostic = (d: TS.Diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); };
      const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, {
        ...system, readDirectory: () => roots, onUnRecoverableConfigFileDiagnostic: diagnostic,
      });
      if (parsed?.errors.length) diagnostic(parsed.errors[0]!);
      if (parsed) settings = parsed.options;
    }
    if (conditions) settings.customConditions = [...(settings.customConditions ?? []), ...conditions];
    const host = Object.assign(ts.createCompilerHost(settings, true), reads);
    if (old) {
      const parse = host.getSourceFile;
      host.getSourceFile = (file, target, error, fresh) => {
        const prior = !fresh && !dirty.has(this.relative(file)) && old?.getSourceFile(file);
        return prior && !('redirectInfo' in prior) ? prior : parse(file, target, error, fresh);
      };
      // A new path can shadow a previously resolved module. Re-probe imports
      // even on reused ASTs, keeping this revision's complete reverse graph.
      host.hasInvalidatedResolutions = () => true;
    }
    const cache = ts.createModuleResolutionCache(root, host.getCanonicalFileName, settings);
    host.resolveModuleNameLiterals = (names, fileName, redirect, opts, sf) => {
      const results = names.map(name => ts.resolveModuleName(name.text, fileName, opts, host, cache, redirect,
        ts.getModeForUsageLocation(sf, name, opts)));
      const targets: string[] = [];
      for (const {resolvedModule} of results) {
        if (!resolvedModule) continue;
        const target = this.relative(resolvedModule.resolvedFileName);
        if (target.startsWith('../') || path.isAbsolute(target)) continue;
        targets.push(target);
        if (!this.imports.has(target)) this.imports.set(target, new Set());
        this.imports.get(target)!.add(this.relative(fileName));
      }
      source?.preload?.(targets);
      return results;
    };
    this.program = ts.createProgram(roots, settings, host, old);
    if (source && process.env.SPANNERCG_FUNCTIONS === '1') {
      this.functions = new FunctionReuse(context,ts,this.program,old,previous?.functions,modified,f => path.resolve(root,f),checkpoint);
    }
    old = undefined; // the host must not retain the chain of earlier programs
  }

  saveFunctions() {
    if (this.checkpoint) this.functions?.save(this.ts,this.program,this.checkpoint);
  }

  private relative(file: string): string {
    return path.relative(this.root, file).split(path.sep).join('/');
  }

  *importPairs(): Iterable<[string,string]> {
    for (const [target, callers] of this.imports) for (const file of callers) yield [file, target];
  }

  private ambient?: string;

  // Scripts, ambient modules and augmentations affect callers without an
  // import edge. Include their transitive inputs, in compiler merge order.
  ambientKey(): string {
    if (this.ambient) return this.ambient;
    const {ts, program} = this;
    const files = program.getSourceFiles();
    const ambient = new Set<string>(), deps = new Map<string, string[]>();
    for (const [owner, target] of this.importPairs()) {
      if (!deps.has(owner)) deps.set(owner, []);
      deps.get(owner)!.push(target);
    }
    for (const file of files) {
      if (!ts.isExternalModule(file) || file.isDeclarationFile ||
          file.statements.some(s => ts.isModuleDeclaration(s) &&
            (ts.isStringLiteral(s.name) || s.flags & ts.NodeFlags.GlobalAugmentation))) {
        ambient.add(this.relative(file.fileName));
      }
    }
    for (const file of ambient) for (const dep of deps.get(file) ?? []) ambient.add(dep);
    const hash = createHash('sha256');
    for (const file of files) {
      const name = this.relative(file.fileName);
      if (ambient.has(name)) hash.update(JSON.stringify([name, file.text]));
    }
    return this.ambient = hash.digest('hex');
  }

  /** Follow actual module imports through barrels, including cycles. */
  dependents(changed: readonly string[]): string[] {
    const indexed = new Set(this.context.getAllFiles());
    for (const file of changed) indexed.delete(file);
    const seen = new Set(changed);
    for (const file of seen) for (const caller of this.imports.get(file) ?? []) seen.add(caller);
    return [...seen].filter(f => indexed.has(f));
  }

  call(ref: UnresolvedRef): ResolvedRef | null {
    return this.functions ? this.functions.lookup(ref,() => this.resolve(ref),this.stats) : this.resolve(ref);
  }

  resolve(ref: UnresolvedRef): ResolvedRef | null {
    const {ts, program} = this;
    const source = program.getSourceFile(path.resolve(this.root, ref.filePath));
    const start = source?.getLineStarts()[ref.line - 1];
    if (!source || start === undefined) return null;
    // Nested calls can start at the same offset, e.g. client.send().then().
    const statement = this.functions?.statement(ref.filePath);
    let calls = this.sites.get(source);
    if (statement === undefined && this.partial.delete(source)) calls = undefined;
    if (!calls) {
      const map = new Map<number, TS.CallExpression[]>();
      // An external module's own function wins over globals. Permit only
      // direct calls and the one declaration. ANY other occurrence (including
      // a shadow, overload or shorthand binding) rules that spelling out.
      const unique = new Map<string, Lexical>();
      if (statement === undefined && this.reuse && ts.isExternalModule(source) && !source.isDeclarationFile &&
          /\.[cm]?tsx?$/i.test(source.fileName) && !program.getSyntacticDiagnostics(source).length) {
        for (const stmt of source.statements) {
          if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body && !stmt.modifiers?.length)
            unique.set(stmt.name.text, { declaration: stmt.name });
          if (ts.isImportDeclaration(stmt)) {
            const names = stmt.importClause?.namedBindings;
            if (names && ts.isNamedImports(names)) for (const {name} of names.elements)
              unique.set(name.text, { declaration: name });
          }
        }
        unique.delete('arguments');
      }
      const visit = (node: TS.Node): void => {
        if (unique.size) {
          if (ts.isWithStatement(node) || ts.isModuleDeclaration(node) || ts.isEnumDeclaration(node)) unique.clear();
          if (ts.isIdentifier(node) && unique.has(node.text) && unique.get(node.text)!.declaration !== node &&
              !(ts.isCallExpression(node.parent) && node.parent.expression === node)) unique.delete(node.text);
        }
        if (ts.isCallExpression(node)) {
          const pos = node.getStart(source);
          if (!map.has(pos)) map.set(pos, []);
          map.get(pos)!.push(node);
        }
        ts.forEachChild(node, visit);
      };
      // A partial walk cannot prove uniqueness across the whole module.
      if (statement === undefined) visit(source);
      else {
        this.partial.add(source);
        visit(source.statements[statement]!);
      }
      this.sites.set(source, calls = map);
      if (unique.size) this.lexical.set(source, unique);
    }
    const matches = calls.get(start + ref.column)?.filter(c => {
      const name = c.expression;
      return ts.isPropertyAccessExpression(name) ? name.name.text === ref.referenceName.split('.').at(-1)
        : name.getText(source) === ref.referenceName;
    });
    if (matches?.length !== 1) return null;
    const expr = matches[0]!.expression;
    const entry = ts.isIdentifier(expr) ? this.lexical.get(source)?.get(expr.text) : undefined;
    if (entry && entry.answer === undefined) {
      const name = entry.declaration;
      // Validate a relocated definition against the CURRENT graph. Imports
      // always re-enter the checker once per program, even on a prior miss.
      if (ts.isFunctionDeclaration(name.parent)) {
        const prior = this.prior?.get(ref.filePath)?.get(name.text);
        if (prior && prior === this.target(name.parent)) {
          entry.answer = prior;
          entry.inherited = true;
        }
      }
      entry.answer ??= this.bind(expr);
      if (entry.answer && ts.isFunctionDeclaration(name.parent)) {
        if (!this.bindings.has(ref.filePath)) this.bindings.set(ref.filePath, new Map());
        this.bindings.get(ref.filePath)!.set(name.text, entry.answer);
      }
    } else if (entry && !entry.inherited) this.stats.lexical++;
    if (entry?.inherited) this.stats.inherited++;
    const targetNodeId = entry ? entry.answer : this.bind(expr);
    return targetNodeId ? {original:ref, targetNodeId, confidence:1, resolvedBy:'typescript'} : null;
  }

  private bind(expr: TS.Expression): string | null {
    const {ts} = this, checker = this.program.getTypeChecker();
    this.stats.checks++;
    const callee = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
    let symbol = checker.getSymbolAtLocation(callee);
    if (!symbol) return null;
    if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const cached = this.reuse ? this.answers.get(symbol) : undefined;
    if (cached !== undefined) { this.stats.symbol++; return cached; }
    // The signature of a callable getter describes its return type. The edge
    // belongs to the getter itself. For overloads bind the unique implementation.
    const defs = symbol.getDeclarations()?.filter(d => !ts.isSetAccessorDeclaration(d) &&
      (!(ts.isMethodDeclaration(d) || ts.isFunctionDeclaration(d)) || !!d.body));
    const target = defs?.length === 1 ? this.target(defs[0] as TS.NamedDeclaration) : null;
    if (this.reuse) this.answers.set(symbol, target);
    return target;
  }

  private target(declaration: TS.NamedDeclaration): string | null {
    const {ts} = this;
    const name = declaration.name;
    if (!name || !ts.isIdentifier(name)) return null;
    const file = name.getSourceFile(), relative = this.relative(file.fileName);
    // The extractor anchors const/object arrows at the initializer. Restrict
    // other starts to the declaration prefix so enclosing names cannot win.
    const init = ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)
      ? declaration.initializer : undefined;
    const arrow = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
    const from = (arrow ? init : declaration).getStart(file);
    const to = arrow ? from : name.getStart(file);
    let byName = this.symbols.get(file);
    if (!byName) {
      byName = new Map();
      const lines = file.getLineStarts();
      const nodes = this.context.getNodesInFile(relative);
      this.functions?.observe(relative,nodes);
      for (const n of nodes) {
        if (n.kind === 'file' || n.kind === 'import') continue;
        if (!byName.has(n.name)) byName.set(n.name, []);
        byName.get(n.name)!.push({ start: lines[n.startLine - 1]! + n.startColumn, id: n.id });
      }
      this.symbols.set(file, byName);
    }
    const targets = byName.get(name.text)?.filter(n => from <= n.start && n.start <= to);
    return targets?.length === 1 ? targets[0]!.id : null;
  }
}
