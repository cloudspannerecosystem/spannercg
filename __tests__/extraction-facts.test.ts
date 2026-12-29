/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ExtractionFacts } from '../src/extraction/facts';
import type { ExtractionOrchestrator } from '../src/extraction';
import type { ExtractionResult } from '../src/types';

const fresh = (): ExtractionResult => ({ nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 1 });
afterEach(() => { vi.unstubAllEnvs(); });

it('retains only parse facts across close, reopen and graph clear, then resolves against current code', async () => {
  vi.stubEnv('SPANNERCG_EXTRACTION_CACHE', '1');
  const dir = mkdtempSync(join(tmpdir(), 'cg-facts-'));
  const write = (file: string, text: string) => writeFileSync(join(dir, file), text);
  write('lib.ts', 'export function work() { return 1 }');
  write('app.ts', "import {work} from './lib'; export function invoke() { return work() }");
  let graph = await CodeGraph.init(dir, { index: false });
  const stats = () => (graph as unknown as { orchestrator: ExtractionOrchestrator }).orchestrator.cacheStats;
  const calls = async () => (await graph.getOutgoingEdges((await graph.getNodesByName('invoke'))[0]!.id))
    .filter(e => e.kind === 'calls');
  try {
    expect((await graph.indexAll()).success).toBe(true);
    expect(stats().misses).toBe(2);
    expect(await calls()).toHaveLength(1);
    graph.close();
    write('lib.ts', 'export function renamed() { return 2 }');
    graph = await CodeGraph.open(dir);
    graph.clear();
    expect((await graph.indexAll()).success).toBe(true);
    expect(stats()).toEqual({ hits: 1, diskHits: 1, memoryHits: 0, misses: 1 });
    expect(await calls()).toHaveLength(0);
    graph.clear();
    expect((await graph.indexAll()).success).toBe(true);
    expect(stats().memoryHits).toBe(2);
  } finally { graph.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('isolates identity, detaches caller mutations and replaces a corrupted row', async () => {
  const { db } = createDatabase(':memory:');
  try {
    const parse = vi.fn(fresh);
    const lookup = (file = 'a.ts', hash = 'h', frameworks: string[] = []) =>
      new ExtractionFacts(db).parse(file, hash, 'typescript', frameworks, parse);
    (await lookup()).errors.push({ message: 'mutation', severity: 'error' });
    expect((await lookup()).errors).toEqual([]);
    expect(parse).toHaveBeenCalledTimes(1);
    db.exec(`UPDATE extraction_facts SET payload='{}'`);
    await lookup(); await lookup();
    expect(parse).toHaveBeenCalledTimes(2);
    await lookup('b.ts'); await lookup('a.ts', 'other'); await lookup('a.ts', 'h', ['next']);
    vi.stubEnv('SPANNERCG_VALUE_REFS', '0');
    await lookup();
    expect(parse).toHaveBeenCalledTimes(6);
  } finally { db.close(); }
});

it('bounds persistent storage and never caches failed or oversized parses', async () => {
  const { db } = createDatabase(':memory:');
  try {
    const facts = new ExtractionFacts(db);
    const result = fresh();
    result.errors.push({ message: 'failure', severity: 'error' });
    await facts.parse('bad', 'h', 'typescript', [], () => result);
    const large = { ...fresh(), edges: [{ source: 'x', target: 'y'.repeat(132000), kind: 'calls' as const }] };
    await facts.parse('large', 'h', 'typescript', [], () => large);
    const size = () => db.prepare('SELECT count(*) n FROM extraction_facts').get().n;
    expect(size()).toBe(0);
    for (let i = 0; i < 513; i++) await facts.parse('a', String(i), 'typescript', [], fresh);
    expect(size()).toBe(512);
    const reopened = new ExtractionFacts(db);
    await reopened.parse('a', '512', 'typescript', [], fresh);
    await reopened.parse('a', '0', 'typescript', [], fresh);
    expect(reopened.stats).toMatchObject({ diskHits: 1, misses: 1 });
  } finally { db.close(); }
});
