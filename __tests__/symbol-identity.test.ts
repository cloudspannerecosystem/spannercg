/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CodeGraph, loadGrammarsForLanguages } from '../src';
import { extractFromSource, generateNodeId } from '../src/extraction/tree-sitter';

afterEach(() => { vi.unstubAllEnvs(); });

it('keeps declaration identity across line shifts, body edits and overload reordering', async () => {
  vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
  await loadGrammarsForLanguages(['java']);
  const first = 'int find(String x) {return 0;}';
  const second = 'int find(int x) {return x;}';
  const parse = (s: string, file = 'A.java') => {
    const g = extractFromSource(file, s);
    expect(g.errors).toEqual([]);
    const ids = new Set(g.nodes.map(n => n.id));
    expect(ids.size).toBe(g.nodes.length);
    expect(g.edges.every(e => ids.has(e.source) && ids.has(e.target))).toBe(true);
    expect(g.unresolvedReferences.every(r => ids.has(r.fromNodeId))).toBe(true);
    return g.nodes.filter(n => n.kind === 'method').map(n => [n.qualifiedName, n.signature, n.id]).sort();
  };
  const source = 'class A {' + first + second + '} class B {' + second + '}';
  const ids = parse(source);
  expect(ids).toHaveLength(3);
  expect(parse('// header\nclass A {' + second + first.replace('0','1') + '} class B {' + second + '}')).toEqual(ids);
  expect(parse(source, 'dir/A.java')).not.toEqual(ids);
  expect(parse('class A {' + first + first + '}')).toHaveLength(2);
});

it('rejects mixed schemes on sync, partial writes and publication and isolates cached extractions', async () => {
  vi.stubEnv('SPANNERCG_STABLE_IDS', '0');
  vi.stubEnv('SPANNERCG_EXTRACTION_CACHE', '1');
  const dir = mkdtempSync(join(tmpdir(), 'identity-'));
  const graph = await CodeGraph.init(dir, { index: false });
  try {
    const source = 'export function work() {return 42;}';
    writeFileSync(join(dir, 'api.ts'), source);
    const id = async () => (await graph.getNodesByName('work'))[0]!.id;
    const legacy = generateNodeId('api.ts', 'function', 'work', 1);
    await graph.indexAll();
    expect(await id()).toBe(legacy);
    vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
    const rebuild = { code: 'SPANNERCG_REBUILD_REQUIRED' };
    await expect(graph.sync()).rejects.toMatchObject(rebuild);
    await expect(graph.indexFiles(['api.ts'])).rejects.toMatchObject(rebuild);
    await expect(graph.indexAll()).rejects.toMatchObject(rebuild);
    graph.clear();
    await graph.indexAll();
    const stable = await id();
    expect(stable).not.toBe(legacy);
    writeFileSync(join(dir, 'api.ts'), '// header\n' + source);
    await graph.sync({ paths: ['api.ts'] });
    expect(await id()).toBe(stable);
    expect((await graph.getNodesByName('work'))[0]!.startLine).toBe(2);
    vi.stubEnv('SPANNERCG_STABLE_IDS', '0');
    await expect(graph.pushToSpanner()).rejects.toMatchObject(rebuild);
    await expect(graph.sync()).rejects.toMatchObject(rebuild);
  } finally { graph.close(); rmSync(dir, {recursive: true, force: true}); }
}, 30_000);
