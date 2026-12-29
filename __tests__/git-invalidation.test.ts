/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TypeScriptCalls } from '../src/resolution/typescript';
import { CodeGraph, getDatabasePath, loadGrammarsForLanguages } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';

function fixture(root: string, revisions: Record<string, string>[]) {
  execFileSync('git', ['init', '--bare', '-q', root]);
  const input = revisions.map((files, i) => [
    `commit refs/heads/v${i}`, `mark :${i+1}`, `committer Test <test@example.com> ${1700000000+i} +0000`,
    'data 1', 'v', ...(i ? [`from :${i}`] : []), 'deleteall',
    ...Object.entries(files).flatMap(([p, s]) => [`M 100644 inline ${p}`, `data ${Buffer.byteLength(s)}`, s]),
    '',
  ].join('\n')).join('\n');
  execFileSync('git', ['fast-import', '--quiet'], {cwd: root, input});
}

// Preserve duplicate rows and all payload fields except timestamps and
// auto-increment IDs. A graph with the same counts can have the wrong target.
function rows(root: string) {
  const { db } = createDatabase(getDatabasePath(root), {readOnly: true});
  try {
    const all = (table: string, omit: string) => db.prepare('SELECT * FROM '+table).all().map(row => {
      delete row[omit];
      return JSON.stringify(row);
    }).sort();
    return {
      files: all('files','indexed_at'), nodes: all('nodes','updated_at'),
      edges: all('edges','id'), refs: all('unresolved_refs','id'),
      calls: db.prepare(`SELECT dst.file_path AS file, dst.name FROM edges e
        JOIN nodes src ON src.id=e.source JOIN nodes dst ON dst.id=e.target
        WHERE src.name='invoke' AND e.kind='calls'`).all(),
    };
  } finally { db.close(); }
}

it.each([false,true])('matches clean indexes across edits, retargeting, removal and moves (compiler %s)', async compiler => {
  await loadGrammarsForLanguages(['typescript']);
  const base = {
    'tsconfig.json': '{"compilerOptions":{"noLib":true,"module":"NodeNext","target":"ES2022"}}',
    'a.ts': 'export function first(): number { return 1; }',
    'api.ts': 'export {first as service} from "./a";',
    'use.ts': 'import {service} from "./api"; export function invoke() { return service(); }',
    'other.ts': 'export const stable = 1;',
  };
  const edit = { ...base, 'a.ts': 'export function first(): number { return 22; }' };
  const missing = { ...edit, 'api.ts': 'export {second as service} from "./b";' };
  const switched = { ...missing, 'b.ts': 'export function second(): number { return 2; }' };
  const moved = { ...edit, 'next.ts': 'export function renamed(): number { return 3; }',
    'api.ts': 'export {renamed as service} from "./next";' };
  const history = [base, edit, switched, missing, switched, moved];
  const targets = ['a.ts','a.ts','b.ts',undefined,'b.ts','next.ts'];
  const dir = mkdtempSync(join(tmpdir(), 'git-invalidation-'));
  const warm = join(dir, 'warm'), clean = join(dir, 'clean');
  let graph: CodeGraph | undefined;
  try {
    fixture(warm, history);
    fixture(clean, history);
    graph = await CodeGraph.init(warm, { index: false });
    for (let i=0; i<history.length; i++) {
      const options = { git: {revision: 'v'+i}, typeScript: compiler ? {} : undefined };
      if (!i) {
        expect((await graph.indexAll(options)).success).toBe(true);
        const { db } = createDatabase(getDatabasePath(warm));
        try {
          db.exec(`CREATE TRIGGER preserve_caller BEFORE DELETE ON nodes WHEN OLD.file_path='use.ts'
            BEGIN SELECT RAISE(ABORT, 'Unchanged caller was rewritten'); END;`);
        } finally { db.close(); }
      } else {
        const result = await graph.sync(options);
        if (i === 1) expect(result.changedFilePaths).toEqual(['a.ts']);
        expect(result.changedFilePaths).not.toContain('other.ts');
      }
      const oracle = i ? await CodeGraph.recreate(clean) : await CodeGraph.init(clean, {index: false});
      try {
        expect((await oracle.indexAll(options)).success).toBe(true);
        const actual = rows(warm);
        expect(actual, 'revision '+i).toEqual(rows(clean));
        expect(actual.calls.map(c => c.file), 'target at '+i).toEqual(targets[i] ? [targets[i]] : []);
      } finally { oracle.close(); }
    }
  } finally {
    graph?.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 60000);

it('reuses sealed calls and misses across reopen, then invalidates inference and global augmentation', async () => {
  await loadGrammarsForLanguages(['typescript']);
  const base = {
    'tsconfig.json': '{"compilerOptions":{"noLib":true,"module":"NodeNext","strict":true}}',
    '.gitignore': 'ignored.ts\n',
    'lib.ts': 'export class Device { id: number; constructor() { this.id = 1; } }',
    'types.ts': 'export class A { save() {} }\nexport class B { save() {} }',
    'client.ts': 'import "./lib"; import {A} from "./types"; export function invoke(x:A,y:any){ x.save(); y.missing(); }',
  };
  const privateEdit = { ...base,
    'lib.ts': 'export class Device { id: number; constructor() {\n this.id = 2;\n } }',
    'extra.ts': 'export function missing() {}',
    'ignored.ts': 'declare global { var ignored: string; } export {};',
  };
  const infer = { ...privateEdit,
    'lib.ts': 'import {A,B} from "./types"; export class Device { value; constructor() { this.value = new A(); } }',
    'client.ts': 'import {Device} from "./lib"; export function invoke(x:Device){ x.value.save(); service.save(); }',
  };
  const switched = { ...infer, 'lib.ts': infer['lib.ts'].replace('new A()', 'new B()') };
  const augmented = { ...switched, 'global.ts': 'import {A} from "./types"; declare global { var service: A; }' };
  const history = [base, privateEdit, infer, switched, augmented, switched];
  const dir = mkdtempSync(join(tmpdir(), 'git-ts-cache-')), warm = join(dir, 'warm'), clean = join(dir, 'clean');
  const lookup = vi.spyOn(TypeScriptCalls.prototype, 'resolve');
  try {
    fixture(warm, history);
    fixture(clean, history);
    for (let i=0; i<history.length; i++) {
      const options = {git:{revision:'v'+i},typeScript:{}};
      const cg = i ? await CodeGraph.open(warm) : await CodeGraph.init(warm, {index:false});
      try {
        lookup.mockClear();
        if (!i) expect((await cg.indexAll(options)).success).toBe(true);
        else await cg.sync(options);
        const calls = lookup.mock.calls.filter(([ref]) => ref.filePath === 'client.ts');
        if (i === 1) expect(calls).toHaveLength(0);
        else expect(calls.length).toBeGreaterThan(0);
      } finally { cg.close(); }
      const oracle = i ? await CodeGraph.recreate(clean) : await CodeGraph.init(clean, {index:false});
      try {
        expect((await oracle.indexAll(options)).success).toBe(true);
        const actual = rows(warm);
        expect(actual, 'revision '+i).toEqual(rows(clean));
        expect(actual.calls, 'targets at '+i).toHaveLength(i === 4 ? 2 : 1);
      } finally { oracle.close(); }
    }
  } finally {
    lookup.mockRestore();
    rmSync(dir, {recursive:true,force:true});
  }
}, 60000);
