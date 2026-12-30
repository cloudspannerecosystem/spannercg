/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TypeScriptCalls } from '../src/resolution/typescript';
import type { ResolutionContext } from '../src/resolution/types';

beforeEach(() => {
  vi.stubEnv('SPANNERCG_TS_REUSE','1');
  vi.stubEnv('SPANNERCG_FUNCTIONS','1');
});
afterEach(() => vi.unstubAllEnvs());

const header = 'export {};\ndeclare function run(cb: () => void): void;\n';
const target = 'function hit() {}\n';
const kept = 'function unchanged(){ hit(); miss(); hit(); }\n';
const edit = 'run(() => { hit(); });\n';
const inserted = 'run(() => {\n  miss(); hit();\n});\n';
const base = header + edit + target + kept;
const next = header + inserted + target + kept;

// Real compiler with a deterministic graph. Results include current sites
// and misses. The same helper without a predecessor is the clean control.
function compile(text:string, previous?: TypeScriptCalls, id='hit', changed=['app.ts'], skipLast=false) {
  const files: Record<string,string> = {'app.ts':text,'tsconfig.json':'{"compilerOptions":{"noLib":true}}'};
  const context = {
    getProjectRoot: () => '/virtual', getAllFiles: () => ['app.ts'],
    getNodesInFile: () => text.split('\n').flatMap((line,i) =>
      /^function /.test(line) ? [{id:line.startsWith('function hit')?id:'unchanged',kind:'function',
        name:line.split(' ')[1].split('(')[0],startLine:i+1,startColumn:0,endLine:i+1}] : []),
  } as unknown as ResolutionContext;
  const view = new TypeScriptCalls(context,{source:{
    readFile:f=>files[f], fileExists:f=>Object.hasOwn(files,f), directoryExists:d=>!d,
  }},[],previous,changed);
  const refs = text.split('\n').flatMap((line,i) => [...line.matchAll(/(?<!function )\b(hit|miss)\(/g)].map(m =>
    ({line:i+1,column:m.index!,filePath:'app.ts',language:'typescript',fromNodeId:'caller',
      referenceKind:'calls',referenceName:m[1]!} as const)));
  if (skipLast) refs.pop();
  const answers = refs.map(r => {
    const v = view.call(r);
    if (v) expect(v.original).toBe(r);
    return [r.line,r.column,r.referenceName,v?.targetNodeId??null];
  });
  return {view,answers};
}

it('reuses outcomes through insertion and deletion with current caller sites', () => {
  const a=compile(base), b=compile(next,a.view), c=compile(base,b.view);
  expect(b.answers).toEqual(compile(next).answers);
  expect(c.answers).toEqual(a.answers);
  for (const state of [b,c]) expect(state.view.stats).toMatchObject({
    skippedCalls:3, skippedBodies:2, skippedMisses:1,
  });
});

it('reuses siblings of a private function with explicit void return', () => {
  const prefix=header + target + kept;
  const a=compile(prefix+'function edited(): void { hit(); }');
  const b=compile(prefix+'function edited(): void { miss(); }',a.view);
  expect(b.view.stats.skippedCalls).toBe(3);
  expect(b.answers.at(-1)?.at(-1)).toBe(null);
});

it('resumes a full search if the previous map stops mid-body', () => {
  const b=compile(next,compile(base,undefined,'hit',['app.ts'],true).view);
  expect(b.answers).toEqual(compile(next).answers);
  expect(b.view.stats.skippedCalls).toBe(2);
  expect(b.view.stats.skippedBodies).toBe(0);
});

it('validates declaration IDs and the full Git delta before trusting a cached target', () => {
  const a=compile(base);
  const b=compile(next,a.view,'replacement');
  expect(b.answers).toEqual(compile(next,undefined,'replacement').answers);
  expect(b.view.stats.skippedCalls).toBe(0);
  expect(compile(next,a.view,'hit',['app.ts','hidden.ts']).view.stats.skippedCalls).toBe(0);
});

it.each([
  next.replace('miss(); hit();','x = hit();'),
  next.replace('miss(); hit();','return hit();'),
  next.replace('miss(); hit();','import("./late");'),
  next.replace('miss(); hit();','/*\u2028*/ hit();'),
  next.replace('function unchanged()', 'function unchanged(hit: () => void)'),
  next.replace('run(() =>', 'run(async () =>'),
  next.replace('miss(); hit();','hit(;'),
])('falls back for a change with wider scope or uncertain sites, case %#', text => {
  const b=compile(text,compile(base).view);
  expect(b.view.stats.skippedCalls).toBe(0);
  expect(b.answers).toEqual(compile(text).answers);
});

it('rechecks statements after an assertion function', () => {
  const changedHeader = 'export {};\nlet x: unknown;\ndeclare function run(x: unknown, cb:()=>void): asserts x is string;\n';
  const rewrite = (s:string) => s.replace(header,changedHeader).replace('run(()','run(x, ()');
  const b=compile(rewrite(next),compile(rewrite(base)).view);
  expect(b.view.stats.skippedCalls).toBe(0);
});
