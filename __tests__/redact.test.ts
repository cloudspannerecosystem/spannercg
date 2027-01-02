/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/** Opt-in secret redaction: `"redactSecrets": true` in spannercg.json. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { redactSecrets } from '../src/redact';
import { pushFileContents } from '../src/db/spanner-push';
import type { SpannerStore } from '../src/db/spanner-store';

const SECRET = 'made-up-Secret-123';

describe('redactSecrets', () => {
  const cases: Array<[string, string]> = [
    ['constant', `const apiKey = "${SECRET}";`],
    ['object key', `{ "client_secret": "${SECRET}" }`],
    ['typed field', `private string DbPassword = @"${SECRET}";`],
    ['python', `DB_PASSWORD = '${SECRET}'`],
    ['environment fallback', `const t = process.env.API_TOKEN || "${SECRET}";`],
    ['connection string', `var c = "Server=db;User Id=app;Password=${SECRET};Encrypt=true";`],
    ['URL', `const u = "postgres://app:${SECRET}@db/app";`],
    ['default argument', `function f(password = '${SECRET}') {}`],
    ['XML attribute', `<add key="ApiKey" value="${SECRET}" />`],
    ['yaml', `password: ${SECRET}`],
    ['properties', `db.password=${SECRET}`],
    ['private key', `-----BEGIN RSA PRIVATE KEY-----\n${SECRET}\n-----END RSA PRIVATE KEY-----`],
  ];
  it.each(cases)('blanks a %s and keeps every position', (name, text) => {
    const file = name === 'yaml' ? 'a.yml' : name === 'properties' ? 'a.properties' : 'a.ts';
    const out = redactSecrets(text, file);
    expect(out).not.toContain(SECRET);
    expect(out.length).toBe(text.length);
    expect(out.split('\n').length).toBe(text.split('\n').length);
  });
  it('blanks well-known key formats wherever they appear', () => {
    for (const key of ['ghp_' + 'a1B2'.repeat(9), 'AKIA' + 'ABCD1234EFGH5678', 'sk-' + 'a1B2c3D4'.repeat(4), 'x1Y8Q~' + 'a1B2'.repeat(8)])
      expect(redactSecrets(`// see ${key} here`, 'a.ts')).not.toContain(key);
  });
  it('leaves ordinary code alone', () => {
    const code = [
      'const password = readPassword();', 'if (token === other.token) return;', 'const tokenize = "split words";',
      'type Secret = { name: string };', 'log("password is required");', 'const url = "https://example.com/a:b@c";', 'const password = "";',
    ].join('\n');
    expect(redactSecrets(code, 'a.ts')).toBe(code);
  });
  it('stays fast on hostile input', () => {
    const started = Date.now();
    for (const s of ['password'.repeat(50_000), 'a://'.repeat(50_000), '"'.repeat(200_000), 'password="' + '\\'.repeat(200_000), ' '.repeat(200_000), '-----BEGIN PRIVATE KEY-----'.repeat(5_000)])
      redactSecrets(s, 'a.yml');
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('"redactSecrets" in spannercg.json', () => {
  let root: string;
  beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'redact-'))); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const write = (rel: string, text: string) => fs.writeFileSync(path.join(root, rel), text);

  /** Everything a reader could receive: SQLite's bytes, tool answers and the body stored in Spanner. */
  async function everything(): Promise<{ text: string; resync: number }> {
    write('a.ts', `export const apiKey = "${SECRET}";\nexport function connect() { return apiKey; }\n`);
    const cg = await CodeGraph.init(root);
    try {
      await cg.indexAll();
      write('b.ts', `/** password: "${SECRET}" */\nexport function other(password = "${SECRET}") { return password; }\n`);
      await cg.sync();
      const tools = new ToolHandler(cg);
      let text = '';
      for (const [tool, args] of [
        ['spannercg_explore', { query: 'apiKey connect other' }],
        ['spannercg_node', { symbol: 'apiKey', includeCode: true }],
        ['spannercg_node', { file: 'a.ts', includeCode: true }],
        ['spannercg_search', { query: 'apiKey' }],
      ] as const) text += JSON.stringify(await tools.execute(tool, args as Record<string, unknown>));
      const files = await cg.getFiles();
      const putFileContents = vi.fn(async (_entries: Array<{ path: string; content: string }>) => {});
      await pushFileContents({ putFileContents } as unknown as SpannerStore, root, files.map((f) => f.path),
        new Map(files.map((f) => [f.path, f])), { storeSource: true });
      const stored = putFileContents.mock.calls[0]![0];
      expect(stored.map((e) => e.path).sort()).toEqual(['a.ts', 'b.ts']);
      text += JSON.stringify(stored);
      const dir = path.join(root, '.spannercg');
      for (const f of fs.readdirSync(dir)) if (f.startsWith('spannercg.db')) text += fs.readFileSync(path.join(dir, f), 'latin1');
      const again = await cg.sync();
      return { text, resync: again.filesAdded + again.filesModified };
    } finally { cg.close(); }
  }

  it('keeps a planted secret out of the index, answers and stored source', async () => {
    write('spannercg.json', '{ "redactSecrets": true }');
    const { text, resync } = await everything();
    expect(text).toContain('connect');
    expect(text).not.toContain(SECRET);
    expect(resync).toBe(0);
  });

  it.each(['{}', '{ "redactSecrets": false }', '{ "redactSecrets": "yes" }'])('quotes source verbatim with %s', async (config) => {
    write('spannercg.json', config);
    expect((await everything()).text).toContain(SECRET);
  });
});
