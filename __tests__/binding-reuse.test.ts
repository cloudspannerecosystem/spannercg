/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { TypeScriptCalls } from '../src/resolution/typescript';
import type { ResolutionContext } from '../src/resolution/types';

afterEach(() => vi.unstubAllEnvs());

// Use the real compiler with a small virtual graph. Mark the calls under test,
// including two on one line. Graph IDs can change independently of source text.
function compile(text: string, previous?: TypeScriptCalls, id = 'local', extra: Record<string,string> = {}) {
  const path = 'client.ts';
  const files: Record<string,string> = {
    'tsconfig.json': '{"compilerOptions":{"noLib":true,"module":"NodeNext"}}',
    [path]: text, ...extra,
  };
  const source = {
    fileExists: (p:string) => Object.hasOwn(files,p),
    readFile: (p:string) => files[p],
    directoryExists: (p:string) => !p,
  };
  const context = {
    getProjectRoot: () => '/virtual',
    getAllFiles: () => [path,...Object.keys(extra)],
    getNodesInFile: (p:string) => (files[p] ?? '').split('\n').flatMap((line,i) =>
      /^(export )?function f\(/.test(line) ? [{id:p === path ? id : p,kind:'function',name:'f',startLine:i+1,startColumn:0}] : []),
  } as unknown as ResolutionContext;
  const view = new TypeScriptCalls(context,{source},[],previous,Object.keys(files));
  const answers = text.split('\n').flatMap((line,i) => [...line.matchAll(/\/\*call\*\/f\(/g)].map(m => {
    const column = m.index + '/*call*/'.length;
    const ref = {filePath:path, line:i+1, column, language:'typescript', fromNodeId:'caller',
      referenceKind:'calls', referenceName:'f'} as const;
    const resolved = view.resolve(ref);
    if (resolved) expect(resolved.original).toBe(ref);
    return resolved?.targetNodeId ?? null;
  }));
  return {view, answers};
}

const calls = '/*call*/f(); /*call*/f();';
const simple = 'export {};\nfunction f() {}\n' + calls;
it('reuses a unique module function after relocation and rejects a changed target ID', () => {
  vi.stubEnv('SPANNERCG_TS_REUSE','1');
  const first = compile(simple);
  expect(first.view.stats).toMatchObject({inherited:0,checks:1,lexical:1});
  const moved = compile('\n\n'+simple,first.view);
  expect(moved.answers).toEqual(['local','local']);
  expect(moved.view.stats).toMatchObject({inherited:2,checks:0});
  const changed = compile(simple,moved.view,'new');
  expect(changed.answers).toEqual(['new','new']);
  expect(changed.view.stats).toMatchObject({inherited:0,checks:1});
});

it.each([
  'function nested(f: () => void) { /*call*/f(); }',
  'enum E { "f" = 0, other = /*call*/f() }',
  'namespace N { export const f = () => 1; /*call*/f(); }',
  'function broken( {',
  'with ({}) { /*call*/f(); }',
])('falls back to the compiler for %s', edit => {
  vi.stubEnv('SPANNERCG_TS_REUSE','1');
  const next = compile(simple+'\n'+edit,compile(simple).view);
  expect(next.view.stats.inherited).toBe(0);
  vi.stubEnv('SPANNERCG_TS_REUSE','0');
  expect(next.answers).toEqual(compile(simple+'\n'+edit).answers);
});

it('never carries an import hit or miss across a shadowing module change', () => {
  vi.stubEnv('SPANNERCG_TS_REUSE','1');
  const client = "import { f } from './entry';\n"+calls;
  const files = {'lib.ts':'export function f() {}','entry.ts':'export {};'};
  const missing = compile(client,undefined,'local',files);
  expect(missing.answers).toEqual([null,null]);
  files['entry.ts'] = "export { f } from './lib';";
  const found = compile(client,missing.view,'local',files);
  expect(found.answers).toEqual(['lib.ts','lib.ts']);
  files['entry.ts']='export {};';
  expect(compile(client,found.view,'local',files).answers).toEqual([null,null]);
});
