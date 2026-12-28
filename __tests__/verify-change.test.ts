/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sys } from 'typescript';
import { groupDiagnostics, verifyChange, verifyChanges } from '../src/verification/typescript';

let root: string;
let app: string;
let candidate: string;
let installed: string;
const pkg = '@test/sdk';
const api = 'export declare function release(id: string): void;';
const usage = "import { release } from '@test/sdk'; release('id');";

function put(dir: string, file: string, contents: string | object) {
  const p = join(dir, file);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof contents === 'string' ? contents : JSON.stringify(contents));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'upgrade-'));
  app = join(root, 'app');
  candidate = join(root, 'candidate');
  installed = join(app, 'node_modules', pkg);
  put(app, 'tsconfig.json', { compilerOptions: { strict: true, types: [], lib: ['es5'], skipLibCheck: true } });
  put(app, 'use.ts', usage);
  put(installed, 'package.json', { name: pkg, version: '1.0.0' });
  put(installed, 'index.d.ts', api);
  put(candidate, 'package.json', { name: pkg, version: '2.0.0', types: './dist/api.d.ts' });
  put(candidate, 'dist/api.d.ts', api);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function check() {
  return verifyChange(candidate, [app]).consumers[0]!;
}

it('follows the proposed entry point and reports the consumer call without modifying the installation', () => {
  put(candidate, 'dist/api.d.ts', api.replace('id: string', 'id: string, reason: string'));
  const report = verifyChange(candidate, [join(root, 'missing'), app]);
  expect(report.consumers[0]?.status).toBe('unknown');
  expect(report.consumers[1]).toMatchObject({
    installed: '1.0.0', status: 'regression', imports: ['use.ts'],
    diagnostics: [{ file: 'use.ts', line: 1, code: 2554 }],
  });
  expect(readFileSync(join(installed, 'index.d.ts'), 'utf8')).toBe(api);
  put(candidate, 'dist/api.d.ts', api);
  expect(check().status).toBe('clean');
});

it('does not leak deleted subpaths or silently lose side-effect imports', () => {
  put(installed, 'sub.d.ts', api);
  put(app, 'use.ts', usage.replace('@test/sdk', '@test/sdk/sub'));
  expect(check()).toMatchObject({ status: 'regression', diagnostics: [{ code: 2307 }] });
  put(app, 'use.ts', usage + " import '@test/sdk/sub';");
  expect(check().status).toBe('unknown');
  put(app, 'use.ts', usage);
  put(candidate, 'dist/api.d.ts', "export { release } from './missing';");
  expect(check().status).toBe('unknown');
});

it('preserves nested dependencies while replacing the installed package', () => {
  put(installed, 'node_modules/dep/index.d.ts', api);
  put(installed, 'index.d.ts', "export { release } from 'dep';");
  put(candidate, 'dist/api.d.ts', "export { release } from 'dep';");
  expect(check().status).toBe('clean');
});

it('keeps baseline errors, inactive checks and a shadowing alias out of clean results', () => {
  put(app, 'use.ts', usage + ' const invalid: number = "broken";');
  expect(check()).toMatchObject({ status: 'unknown', reason: 'Baseline failed', diagnostics: [{ code: 2322 }] });
  put(app, 'use.ts', '// @ts-nocheck\n' + usage);
  expect(check().status).toBe('unknown');
  put(app, 'use.ts', usage);
  put(app, 'alias.ts', api);
  put(app, 'tsconfig.json', { compilerOptions: { paths: { [pkg]: ['./alias.ts'] }, types: [], lib: ['es5'] } });
  expect(check().status).toBe('unknown');
  put(app, 'tsconfig.json', { compilerOptions: { noCheck: true } });
  expect(check().status).toBe('unknown');
});

it('rejects mismatched locks and invalid package names before checking source', () => {
  put(app, 'package-lock.json', { packages: { ['node_modules/' + pkg]: { version: '0.5.0' } } });
  expect(check()).toMatchObject({ status: 'unknown', reason: expect.stringContaining('package-lock') });
  put(candidate, 'package.json', { name: '../elsewhere', version: '2' });
  expect(check).toThrow('Invalid package');
});

it('uses package exports and the correct resolution mode for a scoped subpath', () => {
  const exports = { './api': { import: './api.d.mts', require: './api.d.cts' } };
  for (const dir of [installed, candidate]) {
    put(dir, 'package.json', { name: pkg, version: '1', exports });
    put(dir, 'api.d.mts', api);
    put(dir, 'api.d.cts', api);
  }
  put(app, 'tsconfig.json', { compilerOptions: { module: 'NodeNext', lib: ['es5'], types: [] } });
  put(app, 'use.ts', usage.replace(pkg, pkg + '/api'));
  put(candidate, 'api.d.mts', 'export {};');
  expect(check().status).toBe('clean');
  put(candidate, 'api.d.cts', 'export {};');
  expect(check()).toMatchObject({ status: 'regression', diagnostics: [{ code: 2305 }] });
});

it('shares one installed check without sharing resolution across same-version candidates', () => {
  const broken = join(root, 'broken');
  put(broken, 'package.json', { name: pkg, version: '2.0.0' });
  put(broken, 'index.d.ts', api.replace('string', 'number'));
  const dirs = [candidate, broken, candidate];
  const separate = dirs.map(dir => verifyChange(dir, [app]));
  const declaration = join(realpathSync(installed), 'index.d.ts');
  const reads = vi.spyOn(sys, 'readFile');
  try {
    const batch = verifyChanges(dirs, [app]);
    expect(batch).toEqual(separate);
    expect(batch.map(r => r.consumers[0]?.status)).toEqual(['clean', 'regression', 'clean']);
    expect(reads.mock.calls.filter(([file]) => join(file) === declaration)).toHaveLength(1);
  } finally {
    reads.mockRestore();
  }
  put(installed, 'index.d.ts', 'export {};');
  expect(verifyChanges(dirs, [app]).map(r => r.consumers[0]?.reason)).toEqual(Array(3).fill('Baseline failed'));
});

it('separates baselines by both project and package', () => {
  const other = join(root, 'other');
  const alt = join(root, 'alt');
  put(alt, 'package.json', { name: 'alt', version: '1' });
  put(alt, 'index.d.ts', api);
  put(other, 'tsconfig.json', { compilerOptions: { types: [], lib: ['es5'] } });
  put(other, 'use.ts', usage);
  for (const project of [app, other]) {
    put(project, 'node_modules/alt/package.json', { name: 'alt', version: '1' });
    put(project, 'node_modules/alt/index.d.ts', api);
  }
  put(other, 'node_modules/' + pkg + '/package.json', { name: pkg, version: '1' });
  put(other, 'node_modules/' + pkg + '/index.d.ts', 'export {};');
  const dirs = [candidate, alt, candidate];
  expect(verifyChanges(dirs, [app, other])).toEqual(dirs.map(d => verifyChange(d, [app, other])));
});

it('groups only identical messages and codes, keeping repeated and unlocated diagnostics in order', () => {
  const a = { code: 1, message: 'a', file: 'a.ts', line: 4, column: 2 };
  const b = { ...a, message: 'b', file: undefined, line: undefined, column: undefined };
  const input = [a, b, { ...a, code: 2 }, a, { ...a, line: 9 }];
  expect(JSON.parse(JSON.stringify(groupDiagnostics(input)))).toEqual([
    { code: 1, message: 'a', sites: [[0, 'a.ts', 4, 2], [3, 'a.ts', 4, 2], [4, 'a.ts', 9, 2]] },
    { code: 1, message: 'b', sites: [[1, null, null, null]] },
    { code: 2, message: 'a', sites: [[2, 'a.ts', 4, 2]] },
  ]);
  expect(groupDiagnostics([])).toEqual([]);
});
