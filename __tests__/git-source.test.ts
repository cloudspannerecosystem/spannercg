/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { GitSource } from '../src/git-source';
import { pushFileContents } from '../src/db/spanner-push';

it('indexes and publishes pinned bytes, ignores symlinks, resumes and fences failed revisions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-object-'));
  const git = (...args: string[]) => execFileSync('git', ['-C',root,'-c','user.name=test','-c','user.email=t@example.org',...args], {encoding:'utf8'}).trim();
  const file = 'two words.ts', first = 'export function one() {}\n';
  const write = (p: string,s: string) => writeFileSync(join(root,p),s);
  const commit = () => {
    git('add','--all'); git('commit','-qm','test'); return git('rev-parse','HEAD');
  };
  let cg: CodeGraph | undefined;
  try {
    git('init','-q');
    write(file, first);
    write('ignored.ts','export const hidden = 1');
    symlinkSync(file,join(root,'link.ts'));
    write('spannercg.json', '{"exclude":["ignored.ts"]}');
    const a = commit();
    write(file,'export function two() {}');
    const b = commit();
    write(file,'x'.repeat(1024*1024+1));
    const oversized = commit();
    write(file,'export function decoy() {}');
    write('spannercg.json','{"exclude":["*.ts"]}');
    cg = CodeGraph.initSync(root);
    const options = (revision: string) => ({git:{revision}});
    expect((await cg.indexAll(options(a))).success).toBe(true);
    const files = await cg.getFiles();
    expect(files.map(f=>f.path)).toEqual([file]);
    expect(files[0]!.contentHash).toBe(createHash('sha256').update(first).digest('hex'));
    const gitSource = new GitSource(root,{revision:a});
    const sink = {putFileContents:async (rows:unknown[])=>expect(rows).toEqual([
      {path:file,content:first,contentHash:files[0]!.contentHash},
    ])};
    await pushFileContents(sink as Parameters<typeof pushFileContents>[0],root,[file],new Map([[file,files[0]!]]),
      {storeSource:true,git:gitSource});
    await cg.sync(options(b));
    expect(cg.gitStats).toMatchObject({treeEntries:0,changedEntries:1,blobs:1});
    expect(await cg.getNodesByName('two')).toHaveLength(1);
    expect(await cg.getNodesByName('decoy')).toHaveLength(0);
    await cg.sync(options(b));
    expect(cg.gitStats).toMatchObject({treeEntries:0,changedEntries:0,blobs:0});
    cg.close();
    cg = await CodeGraph.open(root);
    await expect(cg.pushToSpanner()).rejects.toThrow('Unsealed');
    await cg.sync(options(a));
    expect(await cg.getNodesByName('one')).toHaveLength(1);
    await expect(cg.sync({git:{revision:b,paths:[]}})).rejects.toMatchObject({code:'SPANNERCG_REBUILD_REQUIRED'});
    await expect(cg.sync(options('--version'))).rejects.toThrow();
    await expect(cg.pushToSpanner()).rejects.toThrow('Unsealed');
    await expect(cg.sync(options(b))).rejects.toMatchObject({code:'SPANNERCG_REBUILD_REQUIRED'});
    cg.clear();
    expect((await cg.indexAll(options(b))).success).toBe(true);
    await expect(cg.sync(options(oversized))).rejects.toMatchObject({code:'SPANNERCG_REBUILD_REQUIRED'});
    await expect(cg.pushToSpanner()).rejects.toThrow('Unsealed');
    cg.clear();
    expect((await cg.indexAll(options(oversized))).filesSkipped).toBe(1);
    expect(await cg.getFiles()).toEqual([]);
    cg.clear();
    expect((await cg.indexAll({git:{revision:b,paths:[]}})).success).toBe(true);
    expect((await cg.sync({git:{revision:b,paths:[]}})).filesChecked).toBe(0);
    // A second writer can seal different inputs under exactly the same SHA.
    const other = await CodeGraph.open(root);
    try {
      other.clear();
      expect((await other.indexAll(options(b))).success).toBe(true);
      await expect(cg.pushToSpanner()).rejects.toThrow('Unsealed');
    } finally { other.close(); }
  } finally { cg?.close(); rmSync(root,{recursive:true,force:true}); }
}, 60000);
