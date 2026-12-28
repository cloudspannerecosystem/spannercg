/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';

describe('spannercg_explore focused lookups', () => {
  let root: string;
  let cg: CodeGraph;
  let handler: ToolHandler;
  const explore = async (query: string, focus = true) => {
    const res = await handler.execute('spannercg_explore', focus ? { query, focus } : { query });
    expect(res.isError).toBeFalsy();
    return res.content[0].text;
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-focus-'));
    fs.writeFileSync(path.join(root, 'flow.ts'), [
      'export function publish() { return build(); }',
      'export function build() { return send(); }',
      'export function send() { return 1; }',
      'export class Retry { #delay() { return 42; } }',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'large.ts'),
      "export function largeBody() { return '" + 'a'.repeat(15000) + "'; }");
    fs.writeFileSync(path.join(root, 'other.ts'), 'export function send() { return 2; }');
    fs.writeFileSync(path.join(root, 'flow.test.ts'),
      "import {build} from './flow';\nexport function checkBuild() { return build(); }");
    cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
    handler = new ToolHandler(cg);
  });

  afterEach(() => {
    cg.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps the exact body, call trail and test pointers, omitting neighboring bodies', async () => {
    const text = await explore('build');
    expect(text).toContain('2\texport function build() { return send(); }');
    expect(text).toContain('publish (flow.ts:1)');
    expect(text).toContain('tests: `flow.test.ts`');
    expect(text).not.toContain('export function publish');
    expect(text).not.toContain('spannercg_node');
  });

  it('preserves the # in private method names', async () => {
    expect(await explore('#delay')).toContain('**#delay** (method)');
  });

  it.each(['send', 'publish build', 'Retry', 'unknownName', 'largeBody', 'build/2'])('keeps normal exploration for %s', async query => {
    expect(await explore(query)).toEqual(await explore(query, false));
  });

  it('uses a diagnostic location only when exactly one indexed definition contains it', async () => {
    const lookup = async (at: string) =>
      (await handler.execute('spannercg_explore', { query: 'send', at })).content[0].text;
    expect(await lookup('flow.ts:3')).toContain('**Location:** flow.ts:3');
    expect(await lookup('other.ts:1')).toContain('**Location:** other.ts:1');
    const broad = await explore('send', false);
    for (const at of ['flow.ts:2', 'flow.ts:0', 'flow.ts', '../flow.ts:3', 'ther.ts:1']) {
      expect(await lookup(at)).toEqual(broad);
    }
  });

  it('leaves drift handling to normal exploration', async () => {
    const file = path.join(root, 'flow.ts');
    fs.writeFileSync(file, '\n\n' + fs.readFileSync(file, 'utf8'));
    expect(await explore('build')).toEqual(await explore('build', false));
  });

  const request = (query: string, evidence: string, focus = false) =>
    handler.execute('spannercg_explore', { query, evidence, focus });

  it.each([false, true])('retrieves a complete block only from the current result (focus=%s)', async focus => {
    const listed = (await request('build', 'list', focus)).content[0].text;
    const id = listed.match(/\[source ([\w-]{22})\]/)?.[1];
    expect(id).toBeDefined();
    const expanded = (await request('build', id!, focus)).content[0].text;
    expect(expanded).toContain('flow.ts');
    expect(expanded).toContain('export function build()');
    expect(listed).toContain(expanded.slice(expanded.indexOf('\n') + 1));
    expect((await request('build', '../../flow.ts', focus)).isError).toBe(true);
    fs.appendFileSync(path.join(root, 'flow.ts'), '\n// shifted checkout');
    expect((await request('build', id!, focus)).isError).toBe(true);
  });

  it.each([false, true])('only omits source explicitly retained by this caller (focus=%s)', async focus => {
    const listed = (await request('build', 'list', focus)).content[0].text;
    const id = listed.match(/\[source ([\w-]{22})\]/)![1]!;
    const args = { query: 'build', retained: [id], focus };
    const result = (await handler.execute('spannercg_explore', args)).content[0].text;
    expect(result).toContain('[retained ' + id + ']');
    expect(result).not.toContain('export function build()');
    expect((await request('build', id, focus)).content[0].text).toContain('export function build()');
    expect(await explore('build', focus)).toContain('export function build()');
    fs.writeFileSync(path.join(root, 'flow.ts'), 'export function build() { return 23; }');
    await cg.indexAll();
    const changed = (await handler.execute('spannercg_explore', args)).content[0].text;
    expect(changed).toContain('return 23');
    expect(changed).not.toContain('[retained ');
  });

  it('rejects malformed and excessive retained ID lists', async () => {
    for (const retained of ['not a list', ['bogus'], Array(65).fill('A'.repeat(22))]) {
      expect((await handler.execute('spannercg_explore', { query: 'build', retained })).isError).toBe(true);
    }
  });

  it('never labels a partial block cut by the response limit', async () => {
    fs.writeFileSync(path.join(root, 'huge.ts'),
      'export function enormous() {\n' + '  console.log(1234567890);\n'.repeat(1200) + '}');
    await cg.indexAll();
    const text = (await request('enormous', 'list')).content[0].text;
    expect(text).toContain('truncated to budget');
    expect(text.length).toBeLessThanOrEqual(25000);
    expect(text).not.toContain('[source ');
  });
});
