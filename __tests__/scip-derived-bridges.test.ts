/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Task #16: dispatch bridges derive from compiler-verified `overrides` edges
 * when a (base, implementation) pair is scip-covered, instead of the
 * name-matched mesh. The measurable difference is OVERLOADS: an interface
 * with `list()` and `list(int)` gets exactly one bridge per verified pairing
 * (2 total), where name matching cross-links every same-name combination
 * (4 total). Pairs without verified facts keep the name mesh — pinned by the
 * no-artifact control — and the sync-scoped re-synthesis shares the same
 * core, pinned by the golden oracle.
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

// ---- proto3 writer (mirrors scip-sync.test.ts, plus SymbolInformation) -----
function varint(n: number): number[] {
  const out: number[] = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}
function field(num: number, wt: number): number[] { return varint((num << 3) | wt); }
function lenDelim(num: number, payload: number[] | Buffer): number[] {
  const bytes = Array.isArray(payload) ? payload : [...payload];
  return [...field(num, 2), ...varint(bytes.length), ...bytes];
}
function str(num: number, s: string): number[] { return lenDelim(num, Buffer.from(s, 'utf8')); }
function vint(num: number, n: number): number[] { return [...field(num, 0), ...varint(n)]; }
function occurrence(line: number, symbol: string, roles = 0): number[] {
  return lenDelim(2, [...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
}
/** SymbolInformation (Document.symbols, field 3) with is_implementation relationships. */
function symbolInfo(symbol: string, implOf: string[]): number[] {
  const rels = implOf.map((s) => lenDelim(4, [...str(1, s), ...vint(3, 1)]));
  return lenDelim(3, [...str(1, symbol), ...rels.flat()]);
}
function document(relativePath: string, parts: number[][]): number[] {
  return lenDelim(2, [...str(1, relativePath), ...parts.flat()]);
}

// ---- fixture ---------------------------------------------------------------
const SYM = {
  store: 'scip-java maven t 1 `Store`#',
  db: 'scip-java maven t 1 `DbStore`#',
  storeList0: 'scip-java maven t 1 `Store`#list().',
  storeList1: 'scip-java maven t 1 `Store`#list(+1).',
  dbList0: 'scip-java maven t 1 `DbStore`#list().',
  dbList1: 'scip-java maven t 1 `DbStore`#list(+1).',
};
const STORE_JAVA = `public interface Store {
    void list();
    void list(int page);
}
`;
const DB_JAVA = `public class DbStore implements Store {
    public void list() { }
    public void list(int page) { }
}
`;

function writeScip(dir: string): string {
  const docs = [
    document('Store.java', [
      occurrence(0, SYM.store, 1),
      occurrence(1, SYM.storeList0, 1),
      occurrence(2, SYM.storeList1, 1),
    ]),
    document('DbStore.java', [
      occurrence(0, SYM.db, 1),
      occurrence(0, SYM.store), // the `implements Store` clause reference
      occurrence(1, SYM.dbList0, 1),
      occurrence(2, SYM.dbList1, 1),
      symbolInfo(SYM.db, [SYM.store]), // type-level: DbStore is_implementation Store
      symbolInfo(SYM.dbList0, [SYM.storeList0]),
      symbolInfo(SYM.dbList1, [SYM.storeList1]),
    ]),
  ];
  const p = path.join(dir, 'index.scip');
  fs.writeFileSync(p, Buffer.from(docs.flat()));
  return p;
}

type Bridge = { src: string; tgt: string; derived: string | null };
function bridges(cg: CodeGraph): Bridge[] {
  const q = (cg as unknown as { queries: QueryBuilder }).queries;
  const raw = (q as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
  return (raw.prepare(`SELECT s.name || '@' || s.start_line AS src, t.name || '@' || t.start_line AS tgt,
      json_extract(e.metadata, '$.derivedFrom') AS derived
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.provenance = 'heuristic' AND json_extract(e.metadata, '$.synthesizedBy') = 'interface-impl'
    ORDER BY src, tgt`).all() as Bridge[]);
}

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function project(withScip: boolean): Promise<{ dir: string; cg: CodeGraph; scip?: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-derived-bridges-'));
  fs.writeFileSync(path.join(dir, 'Store.java'), STORE_JAVA);
  fs.writeFileSync(path.join(dir, 'DbStore.java'), DB_JAVA);
  const scip = withScip ? writeScip(dir) : undefined;
  const cg = await CodeGraph.init(dir, { index: false });
  cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
  await cg.indexAll(scip ? { scipIndexPath: scip } : {});
  return { dir, cg, scip };
}

describe('scip-derived dispatch bridges', () => {
  it('control: without an artifact, name matching cross-links overloads (the mesh)', async () => {
    const { cg } = await project(false);
    const b = bridges(cg);
    // 2 base overloads x 2 impl overloads = 4 name-matched bridges, none derived
    expect(b).toHaveLength(4);
    expect(b.every((x) => x.derived === null)).toBe(true);
  });

  it('with verified overrides, exactly the compiler pairings — no cross-overload links', async () => {
    const { cg } = await project(true);
    const b = bridges(cg);
    expect(b).toEqual([
      { src: 'list@2', tgt: 'list@2', derived: 'scip' },
      { src: 'list@3', tgt: 'list@3', derived: 'scip' },
    ]);
  });

  it('sync re-synthesis derives identically (golden oracle vs fresh index)', async () => {
    const { dir, cg, scip } = await project(true);
    // touch the impl (comment shifts nothing semantically; forces re-extraction)
    fs.writeFileSync(path.join(dir, 'DbStore.java'), '// touched\n' + DB_JAVA);
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'DbStore.java'), later, later);
    // regenerate artifact for the shifted lines
    const docs = [
      document('Store.java', [
        occurrence(0, SYM.store, 1),
        occurrence(1, SYM.storeList0, 1),
        occurrence(2, SYM.storeList1, 1),
      ]),
      document('DbStore.java', [
        occurrence(1, SYM.db, 1),
        occurrence(1, SYM.store),
        occurrence(2, SYM.dbList0, 1),
        occurrence(3, SYM.dbList1, 1),
        symbolInfo(SYM.db, [SYM.store]),
        symbolInfo(SYM.dbList0, [SYM.storeList0]),
        symbolInfo(SYM.dbList1, [SYM.storeList1]),
      ]),
    ];
    fs.writeFileSync(scip!, Buffer.from(docs.flat()));
    const r = await cg.sync({ scipIndexPath: scip });
    expect(r.filesModified).toBe(1);
    expect(bridges(cg)).toEqual([
      { src: 'list@2', tgt: 'list@3', derived: 'scip' },
      { src: 'list@3', tgt: 'list@4', derived: 'scip' },
    ]);
  });
});
