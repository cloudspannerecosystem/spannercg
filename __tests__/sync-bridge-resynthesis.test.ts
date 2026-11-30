/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Sync-scoped interface-impl bridge re-synthesis (the Spring week-sync gap).
 *
 * A full index runs the callback-synthesis passes after resolution; sync
 * historically ran NONE of them, so families touched by changed files
 * drifted from the full-index oracle three ways:
 *   1. a NEW implementation class got no bridges from unchanged supertypes;
 *   2. a changed SUPERTYPE file lost every outgoing bridge (source nodes
 *      died with the re-index; the #899 snapshot only covers INCOMING edges);
 *   3. a class that DROPPED an `implements` kept stale resurrected bridges.
 *
 * Each case asserts the specific bridge AND the golden oracle: the synced
 * graph must equal a from-scratch index of the same tree (determinism #1015
 * makes the oracle exact).
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import type { QueryBuilder } from '../src/db/queries';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const IFOO_V1 = `public interface IFoo {
    String run();
    void stop();
}
`;
// v2: leading comment shifts every symbol down — the file re-indexes, its
// method nodes get new ids, and every outgoing bridge dies with them.
const IFOO_V2 = `// contract doc
public interface IFoo {
    String run();
    void stop();
}
`;
const A_JAVA = `public class A implements IFoo {
    public String run() { return "a"; }
    public void stop() { }
}
`;
const B_IMPL = `public class B implements IFoo {
    public String run() { return "b"; }
    public void stop() { }
}
`;
// v2: B drops the `implements` — its bridges must go stale-free.
const B_PLAIN = `public class B {
    public String run() { return "b"; }
    public void stop() { }
}
`;

type EdgeRow = { src: string; tgt: string; kind: string; line: number; prov: string };

function dumpGraph(cg: CodeGraph): { nodes: string[]; edges: string[] } {
  const q = (cg as unknown as { queries: QueryBuilder }).queries;
  const raw = (q as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
  const nodes = (raw.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>)
    .map((r) => JSON.stringify(r));
  const edges = (raw.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind, e.line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, e.kind, e.line").all() as Array<Record<string, unknown>>)
    .map((r) => JSON.stringify(r));
  return { nodes, edges };
}

function bridges(cg: CodeGraph): EdgeRow[] {
  return dumpGraph(cg)
    .edges.map((e) => JSON.parse(e) as EdgeRow)
    .filter((e) => e.kind === 'calls' && e.prov === 'heuristic' && e.src.startsWith('IFoo.java:'));
}

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

/** Write `files` into a fresh dir and fully index it. */
async function indexed(files: Record<string, string>): Promise<{ dir: string; cg: CodeGraph }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-bridge-sync-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  const cg = await CodeGraph.init(dir, { index: false });
  cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
  await cg.indexAll();
  return { dir, cg };
}

/** Golden oracle: the live graph must equal a from-scratch index of `dir`'s current tree. */
async function expectOracleEqual(dir: string, cg: CodeGraph): Promise<void> {
  const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-bridge-sync-ref-'));
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.java')) fs.copyFileSync(path.join(dir, f), path.join(ref, f));
  }
  const cgRef = await CodeGraph.init(ref, { index: false });
  cleanups.push(() => { cgRef.destroy(); fs.rmSync(ref, { recursive: true, force: true }); });
  await cgRef.indexAll();
  const fresh = dumpGraph(cgRef);
  const synced = dumpGraph(cg);
  expect(synced.nodes).toEqual(fresh.nodes);
  expect(synced.edges).toEqual(fresh.edges);
}

function touch(dir: string, ...names: string[]): void {
  const later = new Date(Date.now() + 2000);
  for (const n of names) fs.utimesSync(path.join(dir, n), later, later);
}

describe('sync bridge re-synthesis', () => {
  it('bridges a NEW implementation added by sync (case 1)', async () => {
    const { dir, cg } = await indexed({ 'IFoo.java': IFOO_V1, 'A.java': A_JAVA });
    // Full index built the A bridges — the baseline the sync must extend.
    expect(bridges(cg).map((e) => e.tgt)).toEqual(
      expect.arrayContaining(['A.java:run', 'A.java:stop'])
    );

    fs.writeFileSync(path.join(dir, 'B.java'), B_IMPL);
    const r = await cg.sync();
    expect(r.filesAdded).toBe(1);

    expect(bridges(cg).map((e) => e.tgt)).toEqual(
      expect.arrayContaining(['B.java:run', 'B.java:stop'])
    );
    await expectOracleEqual(dir, cg);
  });

  it('restores bridges lost when the supertype file itself changes (case 2)', async () => {
    const { dir, cg } = await indexed({ 'IFoo.java': IFOO_V1, 'A.java': A_JAVA, 'B.java': B_IMPL });
    expect(bridges(cg)).toHaveLength(4); // run+stop × A+B

    fs.writeFileSync(path.join(dir, 'IFoo.java'), IFOO_V2);
    touch(dir, 'IFoo.java');
    const r = await cg.sync();
    expect(r.filesModified).toBe(1);

    // The re-indexed interface's method nodes are new ids — without the
    // re-synthesis every one of these bridges is silently gone.
    const after = bridges(cg);
    expect(after.map((e) => `${e.src}>${e.tgt}`).sort()).toEqual([
      'IFoo.java:run>A.java:run',
      'IFoo.java:run>B.java:run',
      'IFoo.java:stop>A.java:stop',
      'IFoo.java:stop>B.java:stop',
    ]);
    await expectOracleEqual(dir, cg);
  });

  it('removes stale bridges when a class drops its implements (case 3)', async () => {
    const { dir, cg } = await indexed({ 'IFoo.java': IFOO_V1, 'A.java': A_JAVA, 'B.java': B_IMPL });
    expect(bridges(cg).filter((e) => e.tgt.startsWith('B.java:'))).toHaveLength(2);

    fs.writeFileSync(path.join(dir, 'B.java'), B_PLAIN);
    touch(dir, 'B.java');
    const r = await cg.sync();
    expect(r.filesModified).toBe(1);

    // B's methods still exist under the same names, so the #899 reattach
    // would happily resurrect the old bridges — the reconcile must not.
    expect(bridges(cg).filter((e) => e.tgt.startsWith('B.java:'))).toHaveLength(0);
    expect(bridges(cg).filter((e) => e.tgt.startsWith('A.java:'))).toHaveLength(2);
    await expectOracleEqual(dir, cg);
  });
});
