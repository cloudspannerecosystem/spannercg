/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { createHash } from 'node:crypto';
import type { functionFacts } from '../extraction/function-facts';
import { symbolIdentity } from '../extraction/extraction-version';
import { CodeGraphPackageVersion } from '../mcp/version';
import type { GitSource } from '../git-source';
import { isDeepStrictEqual } from 'node:util';
import type * as TS from 'typescript';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

type Compiler = typeof TS;
type Cut = {start: number; oldEnd: number; end: number; index: number; bodies: number};
type Snapshot = {calls: Map<string,string|null>; safe?: number[]};
type Stored = [string,[string,string|null][],number[]];
type Nodes = ReturnType<ResolutionContext['getNodesInFile']>;
export type FunctionCheckpoint = {
  disk: NonNullable<ReturnType<typeof functionFacts>>;
  source: GitSource;
  prior?: string;
  signature: string;
};

// Project the new program onto its parent using Git's complete delta. Include
// ordered compiler inputs (also external libs), options and pinned declarations.
function key(ts: Compiler, program: TS.Program, checkpoint: FunctionCheckpoint, prior: boolean) {
  const {source,signature} = checkpoint;
  const hash = createHash('sha256').update(JSON.stringify(['calls-v2',CodeGraphPackageVersion,
    symbolIdentity(),ts.version,signature,prior ? checkpoint.prior : source.sha,program.getCompilerOptions()]));
  const dirty = new Set(prior ? source.changed : []);
  for (const file of program.getSourceFiles()) {
    const path = file.fileName.startsWith(source.root+'/') ? file.fileName.slice(source.root.length+1) : '';
    const text = dirty.has(path) ? source.previousFile(path) : file.text;
    hash.update(JSON.stringify([file.fileName,file.impliedNodeFormat,text?.length])).update(text ?? '');
  }
  return 'calls:'+hash.digest('hex');
}

// A callback can select an assertion overload or infer never without an
// explicit throw. Both signatures must be known free of these flow effects.
function safe(ts: Compiler, program: TS.Program, stmt: TS.Statement) {
  if (ts.isFunctionDeclaration(stmt)) return true;
  if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) return false;
  const checker = program.getTypeChecker();
  const sig = checker.getResolvedSignature(stmt.expression);
  return !!sig && !checker.getTypePredicateOfSignature(sig) &&
    !(checker.getReturnTypeOfSignature(sig).flags & ts.TypeFlags.Never);
}

// A module-private function with a fixed void return, or a callback in a
// discarded call. Recheck the entire enclosing statement, since
// overloads, inference and local control flow can affect sibling calls in it.
function cut(ts: Compiler, before: TS.SourceFile, after: TS.SourceFile): Cut | undefined {
  if (!ts.isExternalModule(before) || !ts.isExternalModule(after) || before.isDeclarationFile ||
      before.statements.length !== after.statements.length ||
      /\r(?!\n)|[\u2028\u2029]/.test(before.text) || /\r(?!\n)|[\u2028\u2029]/.test(after.text)) return;
  const body = (s: TS.Statement) => {
    if (ts.isFunctionDeclaration(s) && !s.modifiers?.length && !s.asteriskToken &&
        s.type?.kind === ts.SyntaxKind.VoidKeyword) return s.body;
    if (!ts.isExpressionStatement(s) || !ts.isCallExpression(s.expression) ||
        !ts.isIdentifier(s.expression.expression)) return;
    const last = s.expression.arguments.at(-1);
    return last && ts.isArrowFunction(last) && ts.isBlock(last.body) ? last.body : undefined;
  };
  let changed: Cut | undefined, bodies = 0;
  for (let i=0; i<before.statements.length; i++) {
    const a = before.statements[i]!, b = after.statements[i]!;
    if (a.kind !== b.kind || ts.isModuleDeclaration(b) || ts.isExportAssignment(b) ||
        (ts.canHaveModifiers(b) && ts.getModifiers(b)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))) return;
    if (a.getFullText(before) === b.getFullText(after)) {
      if (body(b) || (ts.isFunctionDeclaration(b) && b.body)) bodies++;
      continue;
    }
    const x = body(a), y = body(b);
    if (changed || !x || !y || before.text.slice(0,x.getStart(before)) !== after.text.slice(0,y.getStart(after)) ||
        before.text.slice(x.end) !== after.text.slice(y.end)) return;
    const line = (s: TS.SourceFile, pos: number) => s.getLineAndCharacterOfPosition(pos).line + 1;
    const ownLines = (s: TS.SourceFile, st: TS.Statement) =>
      !s.text.slice(s.getLineStarts()[line(s,st.getStart(s))-1], st.getStart(s)).trim() &&
      !s.text.slice(st.end).split('\n',1)[0]!.trim();
    if (!ownLines(before,a) || !ownLines(after,b)) return;
    // A closure writing captured state can change narrowing in another
    // closure. Dynamic loading can bring new ambient declarations into scope.
    const escapes = (n: TS.Node): boolean =>
      ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
      ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n) &&
        (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) ||
      ts.isDeleteExpression(n) || ts.isWithStatement(n) || ts.isModuleDeclaration(n) ||
      ts.isForInStatement(n) || ts.isForOfStatement(n) || n.kind === ts.SyntaxKind.ImportKeyword ||
      ts.isIdentifier(n) && (n.text === 'eval' || n.text === 'require') ||
      !!ts.forEachChild(n,escapes);
    // Changing a callback return can select an assertion overload on
    // the outer call, narrowing variables in a later closure.
    const changesResult = (n: TS.Node): boolean => !ts.isFunctionLike(n) &&
      (ts.isReturnStatement(n) || ts.isThrowStatement(n) || !!ts.forEachChild(n,changesResult));
    if (escapes(x) || escapes(y) || changesResult(x) || changesResult(y)) return;
    changed = {start: line(after,b.getStart(after)), oldEnd: line(before,a.end), end: line(after,b.end), index: i, bodies: 0};
  }
  return changed && bodies ? {...changed, bodies} : undefined;
}

function declarations(nodes: Nodes, edit?: Cut) {
  const entries = nodes.filter(n => n.kind !== 'file').map(n => [n.id,n.kind,n.name,
    edit && n.startLine > edit.end ? n.startLine - edit.end + edit.oldEnd : n.startLine,n.startColumn]);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

// Only call outcomes and the declaration map outlive a program. A partial
// cache is safe because every absent key goes through the ordinary checker.
export class FunctionReuse {
  readonly cuts = new Map<string,Cut>();
  private readonly records = new Map<string,Snapshot>();
  private readonly prior = new Map<string,Snapshot>();
  private readonly targets = new Map<string,string>();
  private required?: ReadonlyMap<string,string>;
  private count = 0;

  constructor(private context: ResolutionContext, ts: Compiler, current: TS.Program,
    old: TS.Program | undefined, previous: FunctionReuse | undefined, modified: readonly string[],
    absolute: (file: string) => string, checkpoint?: FunctionCheckpoint) {
    if (!modified.length) return;
    let records = previous?.records;
    if (old) {
      this.required = previous?.targets;
      if (!records || !isDeepStrictEqual(current.getCompilerOptions(),old.getCompilerOptions())) return;
      const files = current.getSourceFiles(), originals = old.getSourceFiles();
      if (files.length !== originals.length || files.some((f,i) => f.fileName !== originals[i]!.fileName)) return;
    } else {
      if (!checkpoint?.prior) return;
      try {
        const text = checkpoint.disk.read(key(ts,current,checkpoint,true));
        if (!text) return;
        const [stored,targets]: [Stored[],[string,string][]] = JSON.parse(text);
        this.required = new Map(targets);
        records = new Map(stored.map(([path,calls,safe]) => [path,{calls:new Map(calls),safe}]));
      } catch { return; }
    }
    for (const path of modified) {
      const file = absolute(path), b = current.getSourceFile(file);
      // The input inventory above already requires matching old and new paths.
      if (!b && !/\.(?:[cm]?[jt]sx?|jsonc?)$/i.test(path)) continue;
      const saved = records.get(path);
      if (!saved || !this.required?.has(path) || !b || !path.endsWith('.ts') || current.getSyntacticDiagnostics(b).length) return;
      const prior = old ? undefined : checkpoint?.source.previousFile(path);
      const a = old?.getSourceFile(file) ?? (prior && ts.createSourceFile(file,prior,b.languageVersion,true));
      if (!a || old?.getSyntacticDiagnostics(a).length) return;
      const edit = cut(ts,a,b);
      if (!edit || !(old ? safe(ts,old,a.statements[edit.index]!) : saved.safe?.includes(edit.index)) ||
          !safe(ts,current,b.statements[edit.index]!)) return;
      this.prior.set(path,saved);
      this.cuts.set(path,edit);
    }
    this.ready = this.cuts.size > 0;
  }
  ready = false;

  save(ts: Compiler, program: TS.Program, checkpoint: FunctionCheckpoint) {
    try {
      const stored: Stored[] = [];
      for (const [path,record] of this.records) {
        if (!path.endsWith('.ts') || !record.calls.size) continue;
        const source = program.getSourceFile(checkpoint.source.root+'/'+path);
        if (!source || program.getSyntacticDiagnostics(source).length || !ts.isExternalModule(source)) continue;
        const indices = this.ready && this.prior.get(path)?.safe ||
          source.statements.flatMap((stmt,i) => safe(ts,program,stmt) ? [i] : []);
        record.safe = indices;
        stored.push([path,[...record.calls],indices]);
      }
      if (stored.length) checkpoint.disk.write(key(ts,program,checkpoint,false),JSON.stringify([stored,[...this.targets]]));
    } catch { /* a failed checkpoint only costs a cold rebuild */ }
  }

  // Record the consulted graph even for a missing external target. A stable
  // source file can acquire a different graph ID or become newly indexable.
  observe(path: string, nodes: Nodes) {
    if (!this.targets.has(path)) this.targets.set(path,declarations(nodes));
  }

  // Construction precedes extraction. Compare only after the new graph exists.
  private verifyTargets() {
    for (const [path,expected] of this.required!) {
      const nodes = this.context.getNodesInFile(path), edit = this.cuts.get(path);
      if (declarations(nodes,edit) !== expected || edit && nodes.some(n => n.kind !== 'file' &&
          n.startLine >= edit.start && n.startLine <= edit.end &&
          !(n.startLine === edit.start && n.kind === 'function' && n.endLine === edit.end))) {
        this.prior.clear();
        this.targets.clear();
        return;
      }
      // Carry dependencies forward even if all their calls are skipped.
      this.targets.set(path,edit ? declarations(nodes) : expected);
    }
  }

  statement(path: string) {
    return this.ready && this.prior.has(path) ? this.cuts.get(path)?.index : undefined;
  }

  lookup(ref: UnresolvedRef, resolve: () => ResolvedRef | null,
    stats: {skippedBodies: number; skippedCalls: number; skippedMisses: number}): ResolvedRef | null {
    const {filePath: path, line, column, fromNodeId, referenceName} = ref;
    const edit = this.ready && this.cuts.get(path);
    let current = this.records.get(path);
    if (!current) {
      if (this.ready && this.required) {
        this.verifyTargets();
        this.required = undefined;
      }
      if (!this.targets.has(path)) this.observe(path,this.context.getNodesInFile(path));
      current = {calls:new Map()};
      this.records.set(path,current);
      if (edit && this.prior.has(path)) stats.skippedBodies += edit.bodies;
    }
    const key = (l: number) => JSON.stringify([l,column,fromNodeId,referenceName]);
    const prev = edit && this.prior.get(path);
    const cached = prev && (line < edit.start || line > edit.end)
      ? prev.calls.get(key(line < edit.start ? line : line - edit.end + edit.oldEnd)) : undefined;
    let result: ResolvedRef | null;
    if (cached === undefined) {
      if (prev && (line < edit.start || line > edit.end)) {
        // Incomplete parent cache. Restore full syntax indexing for this file.
        this.prior.delete(path);
        stats.skippedBodies -= edit.bodies;
      }
      result = resolve();
    } else {
      stats.skippedCalls++;
      if (cached === null) stats.skippedMisses++;
      result = cached ? {original:ref,targetNodeId:cached,confidence:1,resolvedBy:'typescript'} : null;
    }
    if (this.count++ < 100_000) current.calls.set(key(line),result?.targetNodeId ?? null);
    return result;
  }
}
