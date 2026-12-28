/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { getDatabasePath } from '../src/db';
import { planTests, readEvidence } from '../src/verification/test-plan';
import type { ConsumerCheck } from '../src/verification/typescript';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-plan-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const consumer: ConsumerCheck = {
  project: 'checkout', status: 'regression', imports: ['cart.ts', 'tax.ts'],
  diagnostics: [{ file: 'tax.ts', line: 1, column: 2, code: 2554, message: 'Missing argument' }],
};

it('adds coverage and history without requiring or creating an index', async () => {
  const plan = await planTests(root, consumer, [
    { test: 'cart.test.ts', covers: ['cart.ts'] },
    { test: 'z.test.ts', covers: ['tax.ts'], failed: true },
    { test: 'b.test.ts', covers: ['tax.ts'] },
    { test: 'a.test.ts', covers: ['tax.ts'] },
    { test: 'z.test.ts', covers: ['tax.ts'] },
    { test: 'retry.test.ts', covers: [], failed: true },
    { test: 'other.test.ts', covers: ['other.ts'] },
  ]);
  expect(plan.graph).toBe('missing');
  expect(plan.fullCI).toBe(true);
  expect(plan.tests.map(t => t.file)).toEqual(['z.test.ts', 'a.test.ts', 'b.test.ts', 'cart.test.ts', 'retry.test.ts']);
  expect(plan.tests[0]!.reasons).toEqual(['covers-diagnostic', 'covers-import', 'previous-failure']);
  expect(fs.readdirSync(root)).toEqual([]);
});

it('orders graph matches before unrelated failures and flags edits without dropping matches', async () => {
  for (const name of ['cart', 'tax']) {
    fs.writeFileSync(path.join(root, name + '.ts'), `export function ${name}(){ return 1; }`);
    fs.writeFileSync(path.join(root, name + '.test.ts'), `import { ${name} } from './${name}'; ${name}();`);
  }
  const cg = CodeGraph.initSync(root);
  try { await cg.indexAll(); } finally { cg.close(); }
  const bytes = fs.readFileSync(getDatabasePath(root));
  const evidence = [{ test: 'retry.test.ts', covers: [], failed: true }];
  const plan = await planTests(root, consumer, evidence);
  expect(plan.graph).toBe('available');
  expect(plan.tests).toEqual([
    { file: 'tax.test.ts', reasons: ['depends-on-diagnostic', 'depends-on-import'] },
    { file: 'cart.test.ts', reasons: ['depends-on-import'] },
    { file: 'retry.test.ts', reasons: ['previous-failure'] },
  ]);
  fs.writeFileSync(path.join(root, 'tax.ts'), 'export function tax(){ return 2; }');
  expect(await planTests(root, consumer, evidence)).toEqual({ ...plan, graph: 'stale' });
  expect(fs.readFileSync(getDatabasePath(root)).equals(bytes)).toBe(true);
});

it('keeps an unreadable index separate from an empty result', async () => {
  const db = getDatabasePath(root);
  fs.mkdirSync(path.dirname(db));
  fs.writeFileSync(db, 'broken index');
  const plan = await planTests(root, { ...consumer, status: 'unknown' }, [{ test: 'x', covers: ['tax.ts'] }]);
  expect(plan.graph).toBe('unavailable');
  expect(plan.tests).toEqual([{ file: 'x', reasons: ['covers-import'] }]);
});

it('rejects malformed coverage and paths outside the project', () => {
  const file = path.join(root, 'evidence.json');
  for (const row of [{ test: 'x', covers: false }, { test: '../outside', covers: [] },
    { test: 'x', covers: ['/secret'] }, { test: 'x', covers: [], failed: 'false' }]) {
    fs.writeFileSync(file, JSON.stringify({ app: [row] }));
    expect(() => readEvidence(file)).toThrow('Invalid test evidence');
  }
});

it('runs the built command from failed upgrade through repair, including an uncheckable consumer', async () => {
  const app = path.join(root, 'app');
  const candidate = path.join(root, 'candidate');
  const installed = path.join(app, 'node_modules/sdk');
  fs.mkdirSync(installed, { recursive: true });
  fs.mkdirSync(candidate);
  for (const [dir, version] of [[installed, '1.0.0'], [candidate, '2.0.0']] as const) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sdk', version }));
  }
  fs.writeFileSync(path.join(installed, 'index.d.ts'), 'export function send(id: string, count?: number): void;');
  fs.writeFileSync(path.join(candidate, 'index.d.ts'), 'export function send(id: string, count: number): void;');
  fs.writeFileSync(path.join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { types: [], lib: ['es5'] } }));
  const caller = path.join(app, 'cart.ts');
  const before = "import { send } from 'sdk'; export function cart(){send('id');}";
  fs.writeFileSync(caller, before);
  fs.writeFileSync(path.join(app, 'cart.test.ts'), "import { cart } from './cart'; cart();");
  fs.writeFileSync(path.join(root, 'ci.json'), JSON.stringify({ app: [{ test: 'cart.test.ts', covers: ['cart.ts'] }] }));
  const cg = CodeGraph.initSync(app);
  try { await cg.indexAll(); } finally { cg.close(); }
  function verify(...projects: string[]) {
    const args = [path.resolve(__dirname, '../dist/bin/codegraph.js'), 'verify-change', 'candidate',
      ...projects, '--json', '--evidence', 'ci.json'];
    const proc = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    const report = JSON.parse(proc.stdout);
    return { exit: proc.status, checks: report.consumers ?? report };
  }
  expect(verify('unavailable', 'app')).toMatchObject({
    exit: 1,
    checks: [{ status: 'unknown' }, {
      status: 'regression', diagnostics: [{ code: 2554, file: 'cart.ts' }],
      plan: { fullCI: true, graph: 'available', tests: [{ file: 'cart.test.ts', reasons:
        ['covers-diagnostic', 'depends-on-diagnostic', 'covers-import', 'depends-on-import'] }] },
    }],
  });
  expect(verify('app', '--group-diagnostics')).toMatchObject({
    exit: 1, checks: [{ status: 'regression', diagnosticGroups: [{ code: 2554 }], plan: { fullCI: true } }],
  });
  expect(verify('unavailable', 'app', '--also', installed)).toMatchObject({
    exit: 1,
    checks: [
      { consumers: [{ status: 'unknown' }, { status: 'regression', plan: { fullCI: true } }] },
      { consumers: [{ status: 'unknown' }, { status: 'clean', plan: { fullCI: true } }] },
    ],
  });
  fs.writeFileSync(caller, before.replace("'id'", "'id', 1"));
  expect(verify('app')).toMatchObject({ exit: 0, checks: [{ status: 'clean', plan: { graph: 'stale' } }] });
  expect(verify('unavailable').exit).toBe(2);
}, 20000);
