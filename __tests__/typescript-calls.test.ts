/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CodeGraph } from '../src';
import type { ReferenceResolver, TypeScriptOptions } from '../src/resolution';
import type { ResolutionContext } from '../src/resolution/types';
import { TypeScriptCalls } from '../src/resolution/typescript';
import type { DatabaseConnection } from '../src/db';

async function index(files: Record<string,string>, options: TypeScriptOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-typescript-'));
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content);
  const cg = CodeGraph.initSync(root);
  const { resolver, db } = cg as unknown as {resolver: ReferenceResolver; db: DatabaseConnection};
  try {
    expect((await cg.indexAll({typeScript: options})).success).toBe(true);
    return {
      calls: db.getDb().prepare(`SELECT e.line,t.file_path file,t.name, t.start_line start
        FROM edges e JOIN nodes t ON t.id=e.target WHERE e.kind='calls'
        AND json_extract(e.metadata,'$.resolvedBy')='typescript' ORDER BY e.line,e.col`).all(),
      unresolved: db.getDb().prepare("SELECT reference_name FROM unresolved_refs WHERE reference_kind='calls' ORDER BY line").all(),
      deps: resolver.typeScriptDependents(['b.ts']),
    };
  } finally {
    cg.destroy();
    fs.rmSync(root, {recursive:true,force:true});
  }
}

it('binds imported aliases, getter calls, overload implementations and shadowed same-name methods', async () => {
  const { calls, deps } = await index({
    'a.ts':'export class Session { close() {} }\n',
    'b.ts':'export class Session { get close() { return () => 1; } }\nexport function save(n: number): void;\nexport function save(n: any) {}\nexport const finish = () => 1;\n',
    'barrel.ts':"export { Session as New, save as write, finish } from './b';\n",
    'c.ts':"import { Session } from './a'; import { New, write, finish } from './barrel';\n" +
      "export function use(session: Session) {\n  session.close();\n  { const session = new New(); session.close(); }\n  write(1);\n  finish();\n}\n",
  });
  expect(calls).toEqual([
    {line:3,file:'a.ts',name:'close',start:1},
    {line:4,file:'b.ts',name:'close',start:1},
    {line:5,file:'b.ts',name:'save',start:3},
    {line:6,file:'b.ts',name:'finish',start:4},
  ]);
  expect(deps.sort()).toEqual(['barrel.ts','c.ts']);
}, 30000);

it('leaves unknown and nonindexed declarations unresolved without guessing the one available name', async () => {
  const files:Record<string,string> = {
    'c.ts':"import { Session } from './missing'; export function use(session: Session, other: any) { session.close(); other.close(); }\nexport function shadow(shadow: () => void) { shadow(); }",
    'a.ts':'export class Wrong { close() {} }',
  };
  const snapshot = {...files,'missing.ts':'export class Session { close() {} }'} as Record<string,string>;
  const {calls,unresolved}=await index(files, {source:{
    readFile:f=>snapshot[f], fileExists:f=>Object.hasOwn(snapshot,f),directoryExists:f=>!f,
  }});
  expect(calls).toEqual([]);
  expect(unresolved).toEqual([{reference_name:'session.close'},{reference_name:'other.close'},{reference_name:'shadow'}]);
}, 30000);

it('re-resolves an unchanged caller across a Git-only barrel switch and refuses a hidden target', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-typescript-git-'));
  const git = (...args:string[]) => execFileSync('git', ['-C',root,...args], {encoding:'utf8'}).trim();
  const write = (file:string, content:string) => fs.writeFileSync(path.join(root,file),content);
  git('init','-q');
  write('visible.ts','export class API { get close() { return () => 1; } }');
  write('hidden.ts','export class API { close() {} }');
  write('client.ts',"import { API } from './entry'; export function use(api: API) { api.close(); }");
  const revision = (target:string) => {
    write('entry.ts', "export { API } from './" + target + "';");
    git('add','--','visible.ts','hidden.ts','entry.ts','client.ts');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm',target);
    return {git:{revision:git('rev-parse','HEAD'),paths:['visible.ts','client.ts']},typeScript:{}};
  };
  const first=revision('hidden'),second=revision('visible'),third=revision('hidden');
  // Deliberately leave a conflicting working tree in place.
  write('visible.ts','throw new Error()');
  const graph=CodeGraph.initSync(root);
  const {db}=graph as unknown as {db:DatabaseConnection};
  const state=()=>db.getDb().prepare(`SELECT t.file_path file,t.name name
    FROM edges e JOIN nodes t ON t.id=e.target WHERE e.kind='calls'`).all();
  try {
    expect((await graph.indexAll(first)).success).toBe(true);
    expect(state()).toEqual([]);
    await graph.sync(second);
    expect(state()).toEqual([{file:'visible.ts',name:'close'}]);
    await graph.sync(third);
    expect(state()).toEqual([]);
    expect(db.getDb().prepare("SELECT file_path FROM unresolved_refs WHERE reference_name='api.close'").all())
      .toEqual([{file_path:'client.ts'}]);
  } finally {graph.close();fs.rmSync(root,{recursive:true,force:true});}
}, 60000);

it('uses pinned ambient assertions to narrow a Git call and invalidates changed declaration bytes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-typescript-types-'));
  const git = (...args:string[]) => execFileSync('git', ['-C',root,...args], {encoding:'utf8'}).trim();
  git('init','-q');
  fs.writeFileSync(path.join(root,'tsconfig.json'), '{"compilerOptions":{"strict":true,"types":["node"]}}');
  fs.writeFileSync(path.join(root,'client.ts'), `
    import { ok } from 'node:assert/strict';
    export class API { kind = 'good' as const; close() {} }
    export class Other { kind = 'other' as const; close() {} }
    export function use(api: API | Other) {
      ok(api.kind === 'good');
      api.close();
    }
  `);
  git('add','--','tsconfig.json','client.ts');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','client');
  const key = 'node_modules/@types/node/index.d.ts';
  const declarations = new Map([
    ['node_modules/@types/node/package.json', '{"name":"@types/node","types":"index.d.ts"}'],
    [key, "declare module 'node:assert/strict' { export function ok(value: unknown): asserts value; }"],
  ]);
  const options = {git:{revision:git('rev-parse','HEAD')},typeScript:{declarations}};
  const graph = CodeGraph.initSync(root);
  const {db} = graph as unknown as {db:DatabaseConnection};
  try {
    expect((await graph.indexAll(options)).success).toBe(true);
    expect(db.getDb().prepare(`SELECT t.file_path file,t.qualified_name target
      FROM edges e JOIN nodes t ON t.id=e.target WHERE e.kind='calls'
      AND json_extract(e.metadata,'$.refName')='api.close'
      AND json_extract(e.metadata,'$.resolvedBy')='typescript'`).all())
      .toEqual([{file:'client.ts',target:'API::close'}]);
    declarations.set(key, "declare module 'node:assert/strict' { export function ok(value: unknown): void; }");
    await expect(graph.sync(options)).rejects.toMatchObject({code:'SPANNERCG_REBUILD_REQUIRED'});
  } finally {graph.close();fs.rmSync(root,{recursive:true,force:true});}
}, 30000);

it('reuses Git syntax and rechecks the import graph when a hidden candidate shadows an index', () => {
  const files: Record<string,string> = {
    'tsconfig.json': '{"compilerOptions":{"noLib":true,"module":"NodeNext"}}',
    'client.ts': 'import { call } from "./impl"; call()',
    'impl/index.ts': 'export function call() {}',
  };
  const reads: string[] = [];
  const context = {
    getProjectRoot: () => '/virtual', getAllFiles: () => ['client.ts'],
  } as ResolutionContext;
  const source = {
    readFile(f: string) { reads.push(f); return files[f]; },
    fileExists: (f: string) => Object.hasOwn(files, f),
    directoryExists: (d: string) => !d || d === 'impl',
  };
  const first = new TypeScriptCalls(context, {source});
  expect(first.dependents(['impl/index.ts'])).toEqual(['client.ts']);
  reads.length = 0;
  files['impl.ts'] = 'export function call() {}';
  const second = new TypeScriptCalls(context, {source}, [], first, ['impl.ts']);
  expect(reads).not.toContain('client.ts');
  expect(second.dependents(['impl/index.ts'])).toEqual([]);
  expect(second.dependents(['impl.ts'])).toEqual(['client.ts']);
  delete files['impl.ts'];
  const third = new TypeScriptCalls(context, {source}, [], second, ['impl.ts']);
  expect([...third.importPairs()]).toEqual([['client.ts', 'impl/index.ts']]);
});
