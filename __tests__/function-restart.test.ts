/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodeGraph, getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { functionFacts } from '../src/extraction/function-facts';

beforeEach(() => {
  for (const flag of ['STABLE_IDS','FUNCTIONS','TS_REUSE','PERSIST_FUNCTIONS']) vi.stubEnv('SPANNERCG_'+flag,'1');
});
afterEach(() => vi.unstubAllEnvs());

const before = 'export {};\ndeclare function run(cb: () => void): void;\nrun(() => { hit(); });\n' +
  'function hit() {}\nfunction kept() { hit(); missing(); hit(); }\n';
const after = before.replace(' hit(); });','\n  hit(); newCall();\n});');

it.each(['valid','corrupt','hidden','disabled','direct','repair'])('checks persisted compiler outcomes on reopen (%s)', async mode => {
  const root = mkdtempSync(join(tmpdir(),'git-ts-reopen-'));
  let graph: CodeGraph | undefined;
  try {
    const splice = mode === 'direct' || mode === 'repair';
    vi.stubEnv('SPANNERCG_DIRECT_CALLS',splice ? '1' : '0');
    execFileSync('git',['init','-q','--bare',root]);
    const commits = [before,after].map((src,i) => {
      const files = {'tsconfig.json':'{"compilerOptions":{"noLib":true}}', 'app.ts':src,
        'hidden.ts':i && mode === 'hidden' ? 'export {};' : ''};
      return [`commit refs/heads/v${i}`,`mark :${i+1}`,`committer Test <test@example.com> ${1700000000+i} +0000`,
        'data 1','v',...(i?['from :1']:[]),'deleteall',
        ...Object.entries(files).flatMap(([p,s]) => [`M 100644 inline ${p}`,`data ${Buffer.byteLength(s)}`,s]),''].join('\n');
    });
    execFileSync('git',['fast-import','--quiet'],{cwd:root,input:commits.join('\n')});
    const opts = (revision:string) => ({git:{revision,paths:['app.ts']},typeScript:{}});
    graph = await CodeGraph.init(root,{index:false});
    expect((await graph.indexAll(opts('v0'))).success).toBe(true);
    graph.close();
    graph = undefined;
    if (mode === 'repair') {
      const {db} = createDatabase(getDatabasePath(root));
      try { db.exec("UPDATE unresolved_refs SET col=999 WHERE reference_name='missing'"); } finally { db.close(); }
    }
    if (mode === 'corrupt') {
      const {db} = createDatabase(getDatabasePath(root));
      try { db.exec("UPDATE function_facts SET data=X'00'"); } finally { db.close(); }
    }
    if (mode === 'disabled') vi.stubEnv('SPANNERCG_PERSIST_FUNCTIONS','0');
    graph = await CodeGraph.open(root);
    expect((await graph.sync(opts('v1'))).changedFilePaths).toContain('app.ts');
    const stats = (graph as any).resolver.tsCalls.stats;
    if (splice) {
      const raw=(graph as any).db.getDb();
      expect(raw.prepare('SELECT content_hash FROM files WHERE path=?').get('app.ts').content_hash)
        .toBe(createHash('sha256').update(after).digest('hex'));
      expect(raw.prepare("SELECT line,col FROM unresolved_refs WHERE reference_name='missing'").all())
        .toEqual([{line:7,col:after.split('\n')[6]!.indexOf('missing')}]);
      expect((graph as any).orchestrator.retainedMisses).toBe(mode==='direct'?1:0);
    }
    expect(stats.skippedCalls).toBe(mode === 'valid' || splice ? 3 : 0);
    expect(stats.skippedMisses).toBe(mode === 'valid' || splice ? 1 : 0);
    const kept = (await graph.getNodesByName('kept'))[0]!;
    const edges = (await graph.getOutgoingEdges(kept.id)).filter(e => e.kind === 'calls');
    expect(edges.map(e => e.line)).toEqual([7,7]);
    expect(edges.every(e => e.target === edges[0]!.target)).toBe(true);
  } finally { graph?.close(); rmSync(root,{recursive:true,force:true}); }
},30000);

it('bounds compressed checkpoints, validates their content and treats missing rows as misses', () => {
  const {db} = createDatabase(':memory:');
  try {
    const cache = functionFacts(db)!;
    for (let i=0;i<12;i++) cache.write(String(i),'row'+i);
    expect(cache.read('2')).toBeUndefined();
    expect(cache.read('3')).toBe('row3');
    db.exec("UPDATE function_facts SET key='other' WHERE key='3'");
    expect(cache.read('other')).toBeUndefined();
    cache.write('large','a'.repeat((8<<20)+1));
    expect(cache.read('large')).toBeUndefined();
  } finally { db.close(); }
});
