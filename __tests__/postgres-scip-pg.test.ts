/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * SCIP over PostgreSQL: the writer loop (index+push, mutate, sync --scip + push -> a
 * reader sees exactly one fresh scip edge), push fingerprints (an artifact-only
 * refresh re-pushes exactly the covered file), and the run-level SCIP guard
 * against the remote graph. Port of scip-sync-omni and the fingerprint case of
 * stateless-writer-omni.
 */

import { beforeAll, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { pushGraphToSpanner } from '../src/db/spanner-push';
import { assertScipRunPolicy, isScipGuardError } from '../src/db/scip-guard';
import type { QueryBuilder } from '../src/db/queries';
import { describePg, openTestGraph, requirePg } from './helpers/pg-test-env';

beforeAll(async () => {
  await requirePg();
  await initGrammars();
  await loadAllGrammars();
});

// ---- minimal proto3 writer (same as scip-sync.test.ts) ---------------------
function varint(n: number): number[] {
  const out: number[] = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}
function field(num: number, wt: number): number[] { return varint((num << 3) | wt); }
function lenDelim(num: number, payload: number[]): number[] { return [...field(num, 2), ...varint(payload.length), ...payload]; }
function str(num: number, s: string): number[] { return lenDelim(num, [...Buffer.from(s, 'utf8')]); }
function vint(num: number, n: number): number[] { return [...field(num, 0), ...varint(n)]; }
function occ(line: number, symbol: string, roles = 0): number[] {
  return lenDelim(2, [...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
}
function doc(rel: string, parts: number[][]): number[] { return lenDelim(2, [...str(1, rel), ...parts.flat()]); }

const SYM = { greet: 'scip-x npm t 1 `a.ts`/greet().', hello: 'scip-x npm t 1 `b.ts`/hello().' };
const A_TS = "export function greet(): string {\n  return 'hi';\n}\n";
const B_TS = "import { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n";

describePg('SCIP on PostgreSQL', () => {
  it('writer loop: index+push, mutate, sync --scip + push — a reader sees exactly one fresh scip edge', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-scipsync-'));
    const { store, cleanup } = await openTestGraph();
    const writeScip = (helloLine: number, callLine: number) => {
      fs.writeFileSync(path.join(dir, 'index.scip'), Buffer.from([
        ...doc('a.ts', [occ(0, SYM.greet, 1)]),
        ...doc('b.ts', [occ(helloLine, SYM.hello, 1), occ(callLine, SYM.greet)]),
      ]));
      return path.join(dir, 'index.scip');
    };
    fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_TS);
    const cg = await CodeGraph.init(dir, { index: false });
    try {
      await cg.indexAll({ scipIndexPath: writeScip(1, 2) });
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });

      fs.writeFileSync(path.join(dir, 'b.ts'), "// v2\n" + B_TS);
      const later = new Date(Date.now() + 2000);
      fs.utimesSync(path.join(dir, 'b.ts'), later, later);
      const synced = await cg.sync({ scipIndexPath: writeScip(2, 3) });
      expect(synced.filesModified).toBe(1);
      await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });

      const greet = (await store.getNodesByName('greet')).find((n) => n.filePath === 'a.ts');
      expect(greet).toBeTruthy();
      const incoming = (await store.getIncomingEdges(greet!.id)).filter((e) => e.kind === 'calls');
      expect(incoming).toHaveLength(1);              // no stale twin
      expect(incoming[0]!.provenance).toBe('scip');
      expect(incoming[0]!.line).toBe(4);             // the SHIFTED call site
    } finally {
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
      await cleanup();
    }
  }, 120_000);

  it('push fingerprints: no-op when unchanged; an artifact-only refresh re-pushes exactly the covered file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-fp-'));
    const { store, cleanup } = await openTestGraph();
    const writeScip = (withExtraARef: boolean) => {
      fs.writeFileSync(path.join(dir, 'index.scip'), Buffer.from([
        ...doc('a.ts', [occ(0, SYM.greet, 1), ...(withExtraARef ? [occ(2, SYM.greet)] : [])]),
        ...doc('b.ts', [occ(1, SYM.hello, 1), occ(2, SYM.greet)]),
      ]));
      return path.join(dir, 'index.scip');
    };
    fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_TS);
    const cg = await CodeGraph.init(dir, { index: false });
    try {
      await cg.indexAll({ scipIndexPath: writeScip(false) });
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      expect((await pushGraphToSpanner({ raw, queries, store, projectRoot: dir })).filesPushed).toBe(2);
      const second = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });
      expect(second.filesPushed).toBe(0);
      expect(second.unchanged).toBe(2);
      // a.ts's document gains an occurrence; source bytes untouched
      await cg.sync({ scipIndexPath: writeScip(true) });
      const third = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });
      expect(third.filesPushed).toBe(1);
      expect(third.unchanged).toBe(1);
    } finally {
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
      await cleanup();
    }
  }, 120_000);

  it('the run-level SCIP guard sees compiler-verified coverage in the PostgreSQL graph', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-guard-'));
    const { store, cleanup } = await openTestGraph();
    fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_TS);
    fs.writeFileSync(path.join(dir, 'index.scip'), Buffer.from([
      ...doc('a.ts', [occ(0, SYM.greet, 1)]), ...doc('b.ts', [occ(1, SYM.hello, 1), occ(2, SYM.greet)]),
    ]));
    const cg = await CodeGraph.init(dir, { index: false });
    try {
      // a graph with no SCIP coverage never blocks a plain run
      await expect(assertScipRunPolicy(store, { scipSupplied: false })).resolves.toBeUndefined();
      await cg.indexAll({ scipIndexPath: path.join(dir, 'index.scip') });
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      await pushGraphToSpanner({ raw, queries, store, projectRoot: dir });
      expect(await store.scipCoverageExists()).toBe(true);
      // now a run without --scip is refused, unless acknowledged or it supplies one
      await expect(assertScipRunPolicy(store, { scipSupplied: false })).rejects.toSatisfy((e: unknown) => isScipGuardError(e));
      await expect(assertScipRunPolicy(store, { scipSupplied: false, acknowledged: true })).resolves.toBeUndefined();
      await expect(assertScipRunPolicy(store, { scipSupplied: true })).resolves.toBeUndefined();
    } finally {
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
      await cleanup();
    }
  }, 120_000);
});
