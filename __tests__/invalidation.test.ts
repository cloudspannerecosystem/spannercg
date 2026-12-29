/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { hashContent } from '../src/extraction';
import { loadGrammarsForLanguages } from '../src/extraction/grammars';
import type { GitSource } from '../src/git-source';
import { affectedFiles, recordDependencies } from '../src/resolution/invalidation';

const root = '/no-checkout';
let db: SqliteDatabase;
beforeAll(() => loadGrammarsForLanguages(['typescript']));
beforeEach(() => {
  db = createDatabase(':memory:').db;
  db.exec(readFileSync('src/db/schema.sql', 'utf8'));
});
afterEach(() => db.close());

function fixture(files: Record<string, string>, pairs?: Array<[string,string]>) {
  const old = { ...files };
  const previousFile = vi.fn((p: string) => old[p]);
  const source = {
    readFile: (p: string) => files[p], previousFile,
    fileExists: (p: string) => Object.hasOwn(files, p), list: () => [], preload: () => {},
  } as unknown as GitSource;
  for (const p of Object.keys(files).filter(p => /\.(ts|py|go)$/.test(p))) {
    db.prepare("INSERT INTO files(path,content_hash,language,size,modified_at,indexed_at) VALUES(?,'h',?,1,1,1)")
      .run(p, p.endsWith('.go') ? 'go' : p.endsWith('.py') ? 'python' : 'typescript');
  }
  recordDependencies(db, root, undefined, source, pairs);
  return { source, previousFile, callers: (...paths: string[]) => affectedFiles(db, root, paths, source) };
}

it('tracks old and new exports, aliases, cycles and exact negative lookups', () => {
  const files = {
    'tsconfig.json': '{"compilerOptions":{"paths":{"@lib/*":["src/*"]}}}',
    'src/api/index.ts': 'export const run = 1',
    'bridge.ts': 'export * from "@lib/api"; export * from "./cycle"',
    'cycle.ts': 'export * from "./bridge"',
    'user.ts': 'import {run} from "./bridge"',
    'unrelated.ts': 'import {run} from "./other/api"',
  };
  const { callers, source } = fixture(files);
  const users = ['bridge.ts','cycle.ts','user.ts'];
  files['src/api/index.ts'] = 'export const renamed = 2';
  expect(callers('src/api/index.ts')).toEqual(users);
  expect(callers('src/api.ts')).toEqual(users);
  expect(callers('src/api/index.ts','cycle.ts')).toEqual(['bridge.ts','user.ts']);
  files['bridge.ts'] = 'export * from "./moved"';
  recordDependencies(db,root,['bridge.ts'],source);
  expect(callers('src/api/index.ts')).toEqual([]);
  expect(callers('moved.ts')).toEqual(users);
  db.exec("DELETE FROM files WHERE path='bridge.ts'");
  recordDependencies(db,root,['bridge.ts'],source);
  expect(callers('moved.ts')).toEqual([]);
});

it('skips only verified typed body edits and reads prior blobs only for dependents', () => {
  const files = {
    'api.ts': 'export function f(): number { return 1 }',
    'user.ts': 'import {f} from "./api"',
    'other.ts': 'export const noUsers = 0',
  };
  const { source, previousFile, callers } = fixture(files);
  files['api.ts'] = 'export function f(): number { return 22 }';
  expect(callers('api.ts','other.ts')).toEqual([]);
  expect(previousFile.mock.calls).toEqual([['api.ts']]);
  // A typed body edit contributes no dependency seeds. The compiler still
  // checks ambient inputs because an import can introduce an augmentation.
  const compiler = vi.fn((seeds: string[]) => seeds.length ? ['user.ts'] : []);
  expect(affectedFiles(db, root, ['api.ts'], source, compiler)).toEqual([]);
  expect(compiler.mock.calls).toEqual([[[]]]);
  expect(affectedFiles(db, root, ['api.ts'], source, () => ['user.ts'])).toEqual(['user.ts']);
  files['api.ts'] = 'export function f() { return "new type" }';
  expect(callers('api.ts')).toEqual(['user.ts']);
  files['api.ts'] = 'export function f(): number { return ';
  expect(callers('api.ts')).toEqual(['user.ts']);
});

it('unions prior graph edges, removed compiler targets and current compiler importers', () => {
  const files: Record<string,string> = {'a.ts':'','b.ts':'','c.ts':'','gone.ts':''};
  const { source } = fixture(files, [['b.ts','gone.ts']]);
  delete files['gone.ts'];
  db.exec(`INSERT INTO nodes(id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
    VALUES('a','function','a','a','a.ts','typescript',1,1,0,1,1), ('b','function','b','b','gone.ts','typescript',1,1,0,1,1);
    INSERT INTO edges(source,target,kind) VALUES('a','b','calls');`);
  expect(affectedFiles(db,root,['gone.ts'],source,() => ['c.ts'])).toEqual(['a.ts','b.ts','c.ts']);
});

it('fails closed on missing dependency state or unreadable tracked sources', () => {
  expect(() => affectedFiles(db,root,['x.ts'])).toThrow(/Missing dependency/);
  const files: Record<string,string> = {'a.ts':'export * from "./lost"'};
  const { callers, source } = fixture(files);
  delete files['a.ts'];
  expect(() => recordDependencies(db,root,['a.ts'],source)).toThrow(/Missing source/);
  expect(callers('lost.ts')).toEqual(['a.ts']);
});

it('matches missing Python package suffixes and Go module directories exactly', () => {
  const { callers } = fixture({
    'go.mod': 'module demo',
    'client.go': 'package main\nimport "demo/pkg"\nfunc main(){ pkg.Call() }',
    'use.py': 'from pkg import new',
    'pkg/client.py': 'from . import new',
  });
  expect(callers('pkg/new.go')).toEqual(['client.go']);
  expect(callers('sub/pkg/new.go')).toEqual([]);
  expect(callers('pkg/new.py')).toEqual(['pkg/client.py','use.py']);
  expect(callers('src/pkg/new/__init__.py')).toEqual(['use.py']);
  expect(callers('other/new.py')).toEqual([]);
});

it('tracks newly reached declaration chains without returning unindexed owners', () => {
  const { source, callers } = fixture({'a.ts':''});
  recordDependencies(db, root, ['a.ts'], source, [['a.ts','hidden.d.ts'],['hidden.d.ts','upstream.d.ts']]);
  expect(callers('upstream.d.ts')).toEqual(['a.ts']);
});

it('reuses only the signature corresponding to the sealed provider bytes', () => {
  const files = {'api.ts':'export function f(): number { return 1 }', 'c.ts':'import {f} from "./api"'};
  const { callers, previousFile } = fixture(files);
  files['api.ts'] = 'export function f(): number { return 2 }';
  expect(callers('api.ts')).toEqual([]);
  db.prepare("UPDATE files SET content_hash=? WHERE path='api.ts'").run(hashContent(files['api.ts']));
  files['api.ts'] = 'export function f(): number { return 3 }';
  expect(callers('api.ts')).toEqual([]);
  expect(previousFile).toHaveBeenCalledOnce();
  // A skipped seal leaves a mismatched memo. Read the real old input.
  files['api.ts'] = 'export function f() { return "a" }';
  expect(callers('api.ts')).toEqual(['c.ts']);
  expect(previousFile).toHaveBeenCalledTimes(2);
});
