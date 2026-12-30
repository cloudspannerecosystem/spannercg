/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createDirectory } from '../src/directory';
import { ExtractionOrchestrator } from '../src/extraction';
import type { ParseTask } from '../src/extraction/parse-pool';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { GitSource } from '../src/git-source';

const runs = vi.hoisted(() => ({done: [] as string[], closed: 0, fail: false}));
vi.mock('fs', async importOriginal => {
  const fs = await importOriginal<typeof import('fs')>();
  return {...fs, existsSync: (p: string) => String(p).endsWith('parse-worker.js') || fs.existsSync(p)};
});
vi.mock('../src/extraction/parse-pool', async importOriginal => ({
  ...await importOriginal<typeof import('../src/extraction/parse-pool')>(),
  ParseWorkerPool: class {
    async requestParse({filePath, content, language, frameworkNames}: ParseTask) {
      if (filePath === 'a.ts') await new Promise(resolve => setTimeout(resolve, 20));
      runs.done.push(filePath);
      if (runs.fail && filePath === 'b.ts') throw Error('worker stopped');
      return extractFromSource(filePath, content, language, frameworkNames);
    }
    destroy() { runs.closed++; }
  },
}));

it.each([false, true])('commits in Git order and drains pending parses on failure=%s', async fail => {
  vi.stubEnv('SPANNERCG_PARALLEL','1');
  vi.stubEnv('SPANNERCG_PARSE_WORKERS','2');
  Object.assign(runs, {done: [], closed: 0, fail});
  const root = mkdtempSync(join(tmpdir(),'cg-parallel-'));
  const git = (...args:string[]) => execFileSync('git',['-C',root,'-c','user.name=t','-c','user.email=t@example.org',...args]);
  const files = ['a.ts','b.ts','c.ts'];
  let db: DatabaseConnection | undefined;
  try {
    git('init','-q');
    for (const f of files) writeFileSync(join(root,f),'export function same() {}');
    git('add',...files);
    git('commit','-qm','fixture');
    createDirectory(root);
    db = DatabaseConnection.initialize(getDatabasePath(root));
    const orch = new ExtractionOrchestrator(root,new QueryBuilder(db.getDb()));
    orch.git = new GitSource(root,{revision:'HEAD'});
    const sync = orch.sync(undefined,files);
    if (fail) await expect(sync).rejects.toThrow('worker stopped');
    else expect((await sync).filesAdded).toBe(3);
    expect(runs.done.at(-1)).toBe('a.ts');
    expect(runs.closed).toBe(1);
    const ordered = db.getDb().prepare('SELECT file_path FROM nodes GROUP BY file_path ORDER BY min(rowid)').all();
    expect(ordered.map(r=>r.file_path)).toEqual(fail ? ['a.ts'] : files);
  } finally { db?.close(); rmSync(root,{recursive:true,force:true}); vi.unstubAllEnvs(); }
});
