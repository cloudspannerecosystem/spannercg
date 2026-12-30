/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { hashContent } from '../extraction';
import { getParser } from '../extraction/grammars';
import type { GitSource } from '../git-source';
import type { FileRecord, Language } from '../types';
import { loadGoModule } from './go-module';
import { extractImportMappings, extractReExports, resolveImportPath } from './import-resolver';
import { loadProjectAliases } from './path-aliases';
import type { ResolutionContext } from './types';
import { loadWorkspacePackages } from './workspace-packages';

const surfaceTable = `CREATE TABLE IF NOT EXISTS resolution_surfaces (
  path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, signature TEXT NOT NULL
) WITHOUT ROWID`;

function rebuild(reason: string): never {
  throw Object.assign(new Error(reason + '. Rebuild the index.'), { code: 'SPANNERCG_REBUILD_REQUIRED' });
}

/** Replay the resolver's search order. Misses before a hit matter too: a new
 * foo.ts can shadow foo/index.ts without changing the text of any importer. */
export function recordDependencies(db: SqliteDatabase, root: string, paths?: readonly string[],
  source?: GitSource, compilerImports?: Iterable<[string, string]>): void {
  const queries = new QueryBuilder(db);
  const touched = paths && new Set(paths);
  if (touched?.size === 0) return;
  const aliases = loadProjectAliases(root, source);
  const packages = loadWorkspacePackages(root, source);
  const go = loadGoModule(root, source)?.modulePath;
  db.transaction(() => {
    if (!touched) db.exec(`
      CREATE TABLE IF NOT EXISTS resolution_probes (
        owner TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(owner,target)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS resolution_target ON resolution_probes(target);
      DELETE FROM resolution_probes;
      ${surfaceTable};
      DELETE FROM resolution_surfaces;
    `);
    const remove = db.prepare('DELETE FROM resolution_probes WHERE owner=?');
    const add = db.prepare('INSERT OR IGNORE INTO resolution_probes VALUES (?,?)');
    const files = (touched ? Array.from(touched, p => queries.getFileByPath(p)) : queries.getAllFiles())
      .filter((f): f is FileRecord => !!f && ['typescript','tsx','javascript','jsx','arkts','vue','svelte','astro','python','go'].includes(f.language));
    if (touched) for (const p of touched) remove.run(p);
    for (const [i, file] of files.entries()) {
      if (source && i % 32 === 0) source.preload(files.slice(i, i + 32).map(f => f.path));
      const { path: owner, language } = file;
      const text = source ? source.readFile(owner) : fs.readFileSync(path.join(root, owner), 'utf8');
      if (text === undefined) rebuild('Missing source for ' + owner);
      const imports = extractImportMappings(owner, text, language);
      const specs = new Set([...imports, ...extractReExports(text, language)].map(m => m.source));
      if (language === 'python') for (const m of imports) {
        if (m.exportedName !== '*') specs.add(m.source + (m.source.endsWith('.') ? '' : '.') + m.exportedName);
      }
      const probes = new Set<string>();
      const context = {
        getProjectRoot: () => root,
        getProjectAliases: () => aliases,
        getWorkspacePackages: () => packages,
        fileExists(candidate: string) {
          probes.add(candidate);
          return source ? source.fileExists(candidate) : fs.existsSync(path.join(root, candidate));
        },
      } as ResolutionContext;
      for (const spec of specs) {
        if (language === 'go') {
          if (go && spec.startsWith(go + '/')) probes.add('go:' + spec.slice(go.length + 1));
        } else if (language === 'python' && !spec.startsWith('.')) {
          probes.add('py:' + spec.replaceAll('.', '/'));
        } else resolveImportPath(spec, owner, language, context);
      }
      for (const target of probes) add.run(owner, target);
    }
    // A new importer can introduce a previously unseen chain of declarations
    // outside the indexed subset. Keep those links without publishing files.
    if (compilerImports) for (const [owner, target] of compilerImports) {
      if (touched && !touched.has(owner)) {
        if (!source || source.fileExists(owner)) continue;
        remove.run(owner);
        touched.add(owner);
      }
      add.run(owner, target);
    }
  })();
}

// Only mask bodies with an explicit result type. Inferred return values can
// change the target of a call in another file. Keep declaration lines (IDs).
function surface(language: Language, text: string, detachedModule?: string): string | undefined {
  const tree = getParser(language)?.parse(text);
  if (!tree) return;
  try {
    if (tree.rootNode.hasError) return;
    // With no incoming graph edge, line shifts cannot change an existing
    // target ID. Require both identical isolated declarations and identical
    // source outside typed bodies (including alias and import bindings).
    let declarations: string | undefined;
    if (detachedModule) {
      const ts: typeof import('typescript') = require('typescript');
      // TypeScript before 5.5 has no isolated declaration emitter.
      if (!ts.transpileDeclaration) return;
      try {
        const emitted = ts.transpileDeclaration(text, {fileName: detachedModule});
        if (emitted.diagnostics?.length || !emitted.outputText) return;
        declarations = emitted.outputText;
      } catch { return; }
    }
    let start = 0, result = '';
    for (const fn of tree.rootNode.descendantsOfType(['function_declaration','method_definition','method_declaration'])) {
      if (fn.startIndex < start) continue;
      // Never mask an inner function in an inferred result or a namespace.
      const owner = fn.parent?.type === 'class_body' ? fn.parent.parent : fn;
      const outer = owner?.parent;
      if (language !== 'go' && outer?.type !== 'program' &&
          !(outer?.type === 'export_statement' && outer.parent?.type === 'program')) continue;
      // An untyped field can acquire its type from a constructor assignment.
      const ctor = declarations && fn.parent?.type === 'class_body' &&
        fn.childForFieldName('name')?.text === 'constructor' &&
        !fn.parent.namedChildren.some(n => n?.type === 'public_field_definition' &&
          !n.childForFieldName('type') && !n.childForFieldName('value'));
      if (!ctor && language !== 'go' && !fn.childForFieldName('return_type')) continue;
      const body = fn.childForFieldName('body');
      if (!body) continue;
      result += text.slice(start, body.startIndex) +
        (declarations ? '{}' : '\n'.repeat(body.endPosition.row - body.startPosition.row));
      start = body.endIndex;
    }
    return hashContent(JSON.stringify([language, declarations, result + text.slice(start)]));
  } finally { tree.delete(); }
}

/** Before deleting old nodes, combine incoming graph edges, previous module
 * probes and the new compiler graph. Follow module chains through barrels. */
export function affectedFiles(db: SqliteDatabase, _root: string, changed: readonly string[],
  source?: GitSource, currentDependents?: (paths: string[]) => string[]): string[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resolution_probes'").get())
    rebuild('Missing dependency index');
  if (!changed.length) return [];
  // Older indexes have only the probe table. Learn signatures on demand.
  db.exec(surfaceTable);
  const read = db.prepare('SELECT signature FROM resolution_surfaces WHERE path=? AND content_hash=?');
  const write = db.prepare('INSERT OR REPLACE INTO resolution_surfaces VALUES (?,?,?)');
  const forget = db.prepare('DELETE FROM resolution_surfaces WHERE path=?');
  const queries = new QueryBuilder(db);
  const reverse = db.prepare('SELECT owner FROM resolution_probes WHERE target=?');
  const importers = (p: string) => {
    const rows = reverse.all(p);
    if (p.endsWith('.go')) rows.push(...reverse.all('go:' + path.posix.dirname(p)));
    // Python's absolute module resolver suffix-matches package roots.
    if (p.endsWith('.py')) {
      const parts = p.replace(/(?:\/__init__)?\.py$/, '').split('/');
      while (parts.length) {
        rows.push(...reverse.all('py:' + parts.join('/')));
        parts.shift();
      }
    }
    return rows.map(r => r.owner as string);
  };
  const affected = new Set<string>();
  const seeds: string[] = [];
  for (const p of changed) {
    if (source && !source.fileExists(p) && queries.getFileByPath(p)) forget.run(p);
    const direct = queries.getDependentFilePaths(p);
    const callers = [...direct, ...importers(p)];
    if (!callers.length) {
      if (currentDependents) seeds.push(p);
      continue;
    }
    const file = queries.getFileByPath(p);
    if (source && file && ['typescript','tsx','go'].includes(file.language) && source.fileExists(p)) {
      // Learn signatures only for providers with consumers. Key against
      // the sealed file hash so failed or skipped edits cannot bless stale facts.
      const detached = currentDependents && !direct.length && file.language !== 'go' ? p : undefined;
      const cached = read.get(p, file.contentHash);
      const before = cached ? undefined : source.previousFile(p);
      const old = cached?.signature ?? (before === undefined ? undefined : surface(file.language, before, detached));
      const after = source.readFile(p);
      if (after !== undefined) {
        const next = surface(file.language, after, detached);
        if (next !== undefined) {
          write.run(p, hashContent(after), next);
          if (old === next) continue;
        }
      }
    }
    seeds.push(p);
    for (const caller of callers) affected.add(caller);
  }
  if (currentDependents) for (const p of currentDependents(seeds)) affected.add(p);
  for (const p of affected) for (const caller of importers(p)) affected.add(caller);
  for (const p of changed) affected.delete(p);
  return [...affected].filter(p => queries.getFileByPath(p)).sort();
}
