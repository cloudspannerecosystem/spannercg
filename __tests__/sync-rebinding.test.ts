/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Re-binding invalidation (the Spring multi-snapshot oracle finding, #26).
 *
 * A name-matched edge records a WINNER chosen against the candidate set that
 * existed when its file was last resolved. When a later sync introduces a
 * new candidate for that name, a fresh index re-judges the reference — so
 * sync must too, or unchanged files keep stale winners forever (measured:
 * 21 `decorates` edges on the ambiguous name `Controller`, byte-stable
 * across five chained hops of real Spring history).
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import type { QueryBuilder } from '../src/db/queries';
import type { ExtractionOrchestrator } from '../src/extraction';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function dump(cg: CodeGraph): { nodes: string[]; edges: string[] } {
  const q = (cg as unknown as { queries: QueryBuilder }).queries;
  const raw = (q as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
  return {
    nodes: (raw.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r)),
    edges: (raw.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind, e.line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, e.kind, e.line").all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r)),
  };
}

describe('sync re-binding invalidation', () => {
  it('an unchanged file re-judges its guess when a new candidate appears (oracle)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-rebind-'));
    // z_lib.ts defines helper(); caller.ts calls it WITHOUT an import (a
    // name-matched guess). Later, a0_lib.ts appears with its own helper() —
    // deterministic candidate order (file_path) makes IT the fresh winner.
    fs.writeFileSync(path.join(dir, 'z_lib.ts'), 'export function helper(): number { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'caller.ts'), 'export function run(): void {\n  helper();\n}\n');
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({});
    const before = dump(cg).edges.filter((e) => e.includes('caller.ts:run') && e.includes('calls'));
    expect(before.some((e) => e.includes('z_lib.ts:helper'))).toBe(true);

    fs.writeFileSync(path.join(dir, 'a0_lib.ts'), 'export function helper(): number { return 2; }\n');
    const r = await cg.sync();
    expect(r.filesAdded).toBe(1);
    const synced = dump(cg);

    // Golden oracle: fresh index of the same tree.
    const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-rebind-ref-'));
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.ts')) fs.copyFileSync(path.join(dir, f), path.join(ref, f));
    }
    const cgRef = await CodeGraph.init(ref, { index: false });
    cleanups.push(() => { cgRef.destroy(); fs.rmSync(ref, { recursive: true, force: true }); });
    await cgRef.indexAll({});
    const fresh = dump(cgRef);

    expect(synced.nodes).toEqual(fresh.nodes);
    expect(synced.edges).toEqual(fresh.edges);

    // And the dirty-set recorded caller.ts for the push.
    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const dirty = JSON.parse((q as unknown as { getMetadata(k: string): string | null }).getMetadata('push_dirty_files') ?? '[]') as string[];
    expect(dirty).toContain('caller.ts');
  });

  it('population gate: a comment-only touch skips re-binding entirely', async () => {
    // Stronger than reconciliation: if the touched file's name population
    // is unchanged (same kinds, same qualified names), no name-matched
    // winner anywhere can change — the entire re-binding pass is skipped.
    // (Measured pre-gate at IntelliJ tier-2000: 12-19 min of re-binding
    // with 99.7%+ reconciling identical.)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-rebind-gate-'));
    fs.writeFileSync(path.join(dir, 'z_lib.ts'), 'export function helper(): number { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'caller.ts'), 'export function run(): void {\n  helper();\n}\n');
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({});

    fs.appendFileSync(path.join(dir, 'z_lib.ts'), '// touched\n');
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'z_lib.ts'), later, later);
    process.env.SPANNERCG_TIMING = '1'; // the re-binding gate line is instrumentation now
    const logSpy = vi.spyOn(console, 'log');
    const r = await cg.sync();
    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    logSpy.mockRestore();
    expect(r.filesModified).toBe(1);

    expect(logged).toMatch(/re-binding: no name populations changed — skipped/);
    delete process.env.SPANNERCG_TIMING;
    expect(logged).not.toMatch(/re-binding: [1-9]/);

    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const dirty = JSON.parse((q as unknown as { getMetadata(k: string): string | null }).getMetadata('push_dirty_files') ?? '[]') as string[];
    expect(dirty).not.toContain('caller.ts');
    const edges = dump(cg).edges.filter((e) => e.includes('caller.ts:run') && e.includes('calls'));
    expect(edges.some((e) => e.includes('z_lib.ts:helper'))).toBe(true);
  });

  it('reconciliation: a population change whose winner survives is not re-pushed', async () => {
    // zz_lib's helper is a LOSING candidate; changing its KIND changes the
    // population (gate fires, edge re-judged) but the winner is unchanged —
    // the identity round-trips and reconciliation keeps caller.ts out of
    // the push dirty-set.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-rebind-recon-'));
    fs.writeFileSync(path.join(dir, 'a_lib.ts'), 'export function helper(): number { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'zz_lib.ts'), 'export function helper(): number { return 2; }\n');
    fs.writeFileSync(path.join(dir, 'caller.ts'), 'export function run(): void {\n  helper();\n}\n');
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({});
    const before = dump(cg).edges.filter((e) => e.includes('caller.ts:run') && e.includes('calls'));
    expect(before.some((e) => e.includes('a_lib.ts:helper'))).toBe(true); // a_ sorts first: the winner

    // Change the LOSER's kind (function → const): helper's population
    // changes, the gate fires, but the winner (a_lib's function) survives.
    // (A pure loser REMOVAL deliberately does not re-bind: removals never
    // enter the changed-files rebind block, and removing a non-winner
    // cannot change an argmax winner.)
    fs.writeFileSync(path.join(dir, 'zz_lib.ts'), 'export const helper = 2;\n');
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'zz_lib.ts'), later, later);
    process.env.SPANNERCG_TIMING = '1'; // the re-binding gate line is instrumentation now
    const logSpy = vi.spyOn(console, 'log');
    const r = await cg.sync();
    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    logSpy.mockRestore();
    expect(r.filesModified).toBe(1);

    // The gate fired (helper's population changed) AND the round-trip
    // reconciled identical.
    expect(logged).toMatch(/re-binding: [1-9]/);
    expect(logged).toMatch(/re-binding reconciliation: [1-9]/);

    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const dirty = JSON.parse((q as unknown as { getMetadata(k: string): string | null }).getMetadata('push_dirty_files') ?? '[]') as string[];
    expect(dirty).not.toContain('caller.ts');
    const after = dump(cg).edges.filter((e) => e.includes('caller.ts:run') && e.includes('calls'));
    expect(after.some((e) => e.includes('a_lib.ts:helper'))).toBe(true);
  });
});

describe('opt-in incremental resolution and extraction cache', () => {
  async function fixture(files: Record<string, string>) {
    vi.stubEnv('SPANNERCG_INCREMENTAL_RESOLUTION', '1');
    vi.stubEnv('SPANNERCG_EXTRACTION_CACHE', '1');
    cleanups.push(() => vi.unstubAllEnvs());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scg-incremental-'));
    const write = (p: string, data: string) => fs.writeFileSync(path.join(dir, p), data);
    for (const [p, data] of Object.entries(files)) write(p, data);
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    expect((await cg.indexAll()).success).toBe(true);
    const { cacheStats } = (cg as unknown as { orchestrator: ExtractionOrchestrator }).orchestrator;
    return { cg, dir, write, cacheStats };
  }

  it('reuses an exact revert, isolates paths and rechecks export-only changes and removals', async () => {
    const body = 'function helper() { return 1; }\n';
    const { cg, dir, write, cacheStats } = await fixture({
      'a.ts': body, 'z.ts': 'export ' + body, 'caller.ts': 'export function run() { helper(); }\n',
    });
    const initial = dump(cg);
    const target = () => dump(cg).edges.find((e) => e.includes('caller.ts:run') && e.includes('calls'));
    expect(target()).toContain('z.ts:helper');
    write('a.ts', 'export ' + body);
    expect((await cg.sync()).changedNames).toContain('helper');
    expect(target()).toContain('a.ts:helper');
    expect(cacheStats.hits).toBe(0);
    write('a.ts', body);
    await cg.sync();
    expect(cacheStats.hits).toBe(1);
    expect(dump(cg)).toEqual(initial);
    fs.unlinkSync(path.join(dir, 'z.ts'));
    await cg.sync();
    expect(target()).toContain('a.ts:helper');
  });

  it('rejects config-only moves before modifying the graph and rebuilds from cached parses', async () => {
    const { cg, write, cacheStats } = await fixture({
      'a.ts': 'export function f() {}\n', 'z.ts': 'export function f() {}\n',
      'caller.ts': "import {f} from '@lib'; export function run() { f(); }\n",
      'tsconfig.json': '{"compilerOptions":{"paths":{"@lib":["./a"]}}}',
    });
    const before = dump(cg);
    write('tsconfig.json', '{"compilerOptions":{"paths":{"@lib":["./z"]}}}');
    await expect(cg.sync()).rejects.toMatchObject({ code: 'SPANNERCG_REBUILD_REQUIRED' });
    expect(dump(cg)).toEqual(before);
    cg.clear();
    await cg.indexAll();
    expect(cacheStats.hits).toBeGreaterThanOrEqual(3);
    expect(dump(cg).edges.some((e) => e.includes('caller.ts:run') && e.includes('z.ts:f'))).toBe(true);
    expect((await cg.sync()).filesModified).toBe(0);
  });

  it('recovers callers above the historical per-name retry ceiling', async () => {
    const { cg, dir } = await fixture({
      'caller.ts': 'export function run() {\n' + '  freshlyAdded();\n'.repeat(501) + '}\n',
    });
    fs.writeFileSync(path.join(dir, 'lib.ts'), 'export function freshlyAdded() {}\n');
    await cg.sync();
    expect(dump(cg).edges.filter((e) => e.includes('lib.ts:freshlyAdded') && e.includes('calls'))).toHaveLength(501);
  });

  it('preserves the receiver when several classes in a shifted file define size() (Guava 957506d)', async () => {
    const body = ['Table', 'Keys', 'Values'].map(name => `class ${name} { int size() { return 1; } }`).join('\n');
    const { cg, write } = await fixture({
      'Table.java': body,
      'Caller.java': 'class Caller { int run(Keys keys) { return keys.size(); } }\n',
    });
    const { db } = cg as unknown as { db: import('../src/db').DatabaseConnection };
    const target = () => db.getDb().prepare(`SELECT n.qualified_name, n.start_line FROM edges e
      JOIN nodes n ON e.target=n.id WHERE e.kind='calls'`).all();
    expect(target()).toEqual([{ qualified_name: 'Keys::size', start_line: 2 }]);
    write('Table.java', '// shifted\n' + body);
    await cg.sync();
    expect(target()).toEqual([{ qualified_name: 'Keys::size', start_line: 3 }]);
  });
});
