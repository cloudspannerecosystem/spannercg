/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { RepoRouter } from '../src/mcp/repo-router';

const repo = 'acme/sdk';
const query = 'createInvoice';
const name = 'spannercg_explore';
const section = '**Cross-repository consumers**\n\nacme/shop at checkout.ts:23';
const dir = mkdtempSync(join(tmpdir(), 'cg-consumers-'));
let cg: CodeGraph;

beforeAll(async () => {
  writeFileSync(join(dir, 'sdk.ts'),
    'export function createInvoice() { return calculateTax(); }\n' +
    'export function calculateTax() { return 42; }\n');
  cg = CodeGraph.initSync(dir, { config: { include: ['**/*.ts'], exclude: [] } });
  await cg.indexAll();
});

afterAll(() => {
  cg?.destroy();
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const handler = new ToolHandler(null);
  const router = new RepoRouter({ backend: 'cloud', instance: 'test', database: 'registry' });
  const resolve = vi.fn(async () => ({
    ok: true as const,
    repo: { repoId: repo, graphDatabase: 'sdk', headSha: null, languages: null, updatedAt: '2026-01-01' },
  }));
  const consumers = vi.fn(async () => section);
  handler.setRepoRouter(Object.assign(router, { resolve, open: async () => cg, consumers }));
  return { handler, resolve, consumers };
}

describe('optional consumer lookups in explore', () => {
  it('keeps default output identical and only adds the option to explore', async () => {
    const { handler, consumers } = setup();
    const tools = await handler.getTools();
    expect(tools.filter(t => t.inputSchema.properties.includeConsumers).map(t => t.name)).toEqual([name]);
    const result = await handler.execute(name, { repo, query });
    expect(result.content[0].text).toContain('return calculateTax()');
    expect(await handler.execute(name, { repo, query, includeConsumers: false })).toEqual(result);
    expect(consumers).not.toHaveBeenCalled();
  });

  it.each([
    { includeConsumers: true }, { repo: ' ', includeConsumers: true },
    { repo: 42, includeConsumers: true }, { repo, includeConsumers: 'true' },
    { repo, includeConsumers: 1 }, { repo, includeConsumers: null },
  ])('rejects invalid options before resolving a repo: %j', async args => {
    const { handler, resolve } = setup();
    const result = await handler.execute(name, { query, ...args });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('includeConsumers');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('sends definition identities from the selected graph, never traversal neighbors', async () => {
    const { handler, consumers } = setup();
    const entry = (await cg.getNodesByName(query))[0]!;
    const neighbor = (await cg.getNodesByName('calculateTax'))[0]!;
    vi.spyOn(cg, 'findRelevantContext').mockResolvedValueOnce({
      roots: [entry.id, entry.id], nodes: new Map([[entry.id, entry], [neighbor.id, neighbor]]), edges: [],
    });
    const result = await handler.execute(name, { repo, query, includeConsumers: true });
    expect(consumers).toHaveBeenCalledTimes(1);
    expect(consumers).toHaveBeenCalledWith(cg, [{ id: entry.id, name: query, filePath: 'sdk.ts', startLine: 1 }]);
    expect(result.content[0].text).toContain(section);
    expect(result.content[0].text).toContain('return calculateTax()');
  });

  it('reports when there are no roots instead of implying zero consumers', async () => {
    const { handler, consumers } = setup();
    vi.spyOn(cg, 'findRelevantContext').mockResolvedValueOnce({ roots: [], nodes: new Map(), edges: [] });
    const result = await handler.execute(name, { repo, query, includeConsumers: true });
    expect(result.content[0].text).toContain('No entry symbols to check');
    expect(consumers).not.toHaveBeenCalled();
  });

  it('keeps source and marks a registry failure as unavailable without leaking raw errors', async () => {
    const { handler, consumers } = setup();
    consumers.mockRejectedValueOnce(new Error('internal details'));
    const result = await handler.execute(name, { repo, query, includeConsumers: true });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('Consumer lookup unavailable');
    expect(result.content[0].text).toContain('return calculateTax()');
    expect(result.content[0].text).not.toContain('internal details');
  });
});
