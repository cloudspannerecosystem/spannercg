/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { expect, it, vi } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { functionFacts } from '../src/extraction/function-facts';
import type { GitSource } from '../src/git-source';
import { TypeScriptCalls } from '../src/resolution/typescript';
import type { ResolutionContext } from '../src/resolution/types';

it.each(['warm','restart'])('rechecks imported targets and misses across %s reuse', mode => {
  const {db} = createDatabase(':memory:');
  vi.stubEnv('SPANNERCG_FUNCTIONS','1');
  vi.stubEnv('SPANNERCG_TS_REUSE','1');
  vi.stubEnv('SPANNERCG_PERSIST_FUNCTIONS','1');
  const disk = functionFacts(db)!;
  const before = 'import {hit} from "./lib";\ndeclare function run(cb:()=>void):void;\n' +
    'run(() => { hit(); });\nfunction kept(){ hit(); }\n';
  const after = before.replace(' hit(); });',' hit(); hit(); });');
  function compile(app: string, id: string | null, prior?: TypeScriptCalls) {
    const files: Record<string,string> = {'app.ts':app,'lib.ts':'export function hit() {}',
      'tsconfig.json':'{"compilerOptions":{"noLib":true}}'};
    const context = {
      getProjectRoot: () => '/v', getAllFiles: () => ['app.ts','lib.ts'],
      getNodesInFile: (f:string) => f === 'lib.ts'
        ? (id ? [{id,kind:'function',name:'hit',startLine:1,startColumn:0,endLine:1}] : [])
        : [{id:'kept',kind:'function',name:'kept',startLine:4,startColumn:0,endLine:4}],
    } as unknown as ResolutionContext;
    const source = {root:'/v',sha:prior?'b':'a',previousFile:()=>before,changed:prior?['app.ts']:[]} as unknown as GitSource;
    const view = new TypeScriptCalls(context,{source:{
      readFile:f=>files[f],fileExists:f=>Object.hasOwn(files,f),directoryExists:d=>!d,
    }},[],mode==='warm'?prior:undefined,source.changed,{source,prior:prior?'a':undefined,disk,signature:'test'});
    const result = view.call({line:4,column:17,filePath:'app.ts',fromNodeId:'kept',language:'typescript',
      referenceKind:'calls',referenceName:'hit'});
    expect(result?.targetNodeId ?? null).toBe(id);
    if (!prior) view.saveFunctions();
    return view;
  }
  try {
    for (const old of ['original',null]) {
      const previous = compile(before,old);
      expect(compile(after,old,previous).stats.skippedCalls).toBe(1);
      expect(compile(after,'new',previous).stats.skippedCalls).toBe(0);
    }
  } finally { db.close(); vi.unstubAllEnvs(); }
});
