/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Local edits to a SCIP-indexed graph (#51). A plain `sync` — no corpus, which
 * is the normal local loop and what the `serve --mcp` watcher runs — used to
 * drop EVERY compiler-verified edge into the edited file, so `callers` went
 * empty for a method that still had callers. The snapshot now carries those
 * edges across the re-index wherever the callee's (kind, name) is unambiguous,
 * and still refuses to bind them where it would have to pick an overload.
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

// ---- minimal proto3 writer (mirrors scip-sync.test.ts) --------------------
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
function document(relativePath: string, parts: number[][]): number[] {
  return lenDelim(2, [...str(1, relativePath), ...parts.flat()]);
}
function index(docs: number[][]): Buffer { return Buffer.from(docs.flat()); }

type EdgeRow = { src: string; srcName: string; tgt: string; tgtQname: string; kind: string; prov: string };

function dumpEdges(cg: CodeGraph): EdgeRow[] {
  const q = (cg as unknown as { queries: QueryBuilder }).queries;
  const raw = (q as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
  return raw
    .prepare(`SELECT s.file_path || ':' || s.name AS src, s.name AS srcName,
                     t.file_path || ':' || t.name AS tgt, t.qualified_name AS tgtQname,
                     e.kind, COALESCE(e.provenance,'') AS prov
              FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target`)
    .all() as EdgeRow[];
}

/** Touch `file` into the future so the stat pre-filter sees the edit. */
function touchAhead(dir: string, file: string): void {
  const later = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(dir, file), later, later);
}

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function project(files: Record<string, string>, docs: number[][]): Promise<{ dir: string; cg: CodeGraph }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-local-edit-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  const scip = path.join(dir, 'index.scip');
  fs.writeFileSync(scip, index(docs));
  const cg = await CodeGraph.init(dir, { index: false });
  cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
  await cg.indexAll({ scipIndexPath: scip });
  return { dir, cg };
}

describe('plain sync of a SCIP-indexed file (#51)', () => {
  const SYM = {
    greet: 'scip-x npm t 1 `a.ts`/greet().',
    hello: 'scip-x npm t 1 `b.ts`/hello().',
    alphaSave: 'scip-x npm t 1 `a.ts`/Alpha#save().',
    betaSave: 'scip-x npm t 1 `a.ts`/Beta#save().',
  };

  it('keeps the compiler-verified caller of an unambiguous callee', async () => {
    const { dir, cg } = await project(
      {
        'a.ts': `export function greet(): string {\n  return 'hi';\n}\n`,
        'b.ts': `import { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n`,
      },
      [
        document('a.ts', [occurrence(0, SYM.greet, 1)]),
        document('b.ts', [occurrence(1, SYM.hello, 1), occurrence(2, SYM.greet)]),
      ]
    );

    const call = (): EdgeRow | undefined =>
      dumpEdges(cg).find((e) => e.src === 'b.ts:hello' && e.tgt === 'a.ts:greet' && e.kind === 'calls');
    expect(call()?.prov).toBe('scip');

    // A comment-only edit of the CALLEE file, then a plain sync — no corpus.
    fs.appendFileSync(path.join(dir, 'a.ts'), '// a comment\n');
    touchAhead(dir, 'a.ts');
    await cg.sync({});

    const after = call();
    expect(after, 'the caller must survive an edit to the callee').toBeTruthy();
    expect(after!.prov, 'and stay a compiler fact, not a re-guess').toBe('scip');

    // The public read path agrees: `callers` still answers.
    const greetNode = (await cg.getNodesByName('greet')).find((n) => n.filePath === 'a.ts' && n.kind === 'function');
    expect(greetNode).toBeTruthy();
    const callers = await cg.getCallers(greetNode!.id);
    expect(callers.map((c) => c.node.name)).toContain('hello');
  });

  it('refuses to bind when the callee file has two same-named methods', async () => {
    // The okhttp overload hazard the original exclusion was written for: two
    // `save` methods in one file, so (kind, name) cannot pick the right one.
    const { dir, cg } = await project(
      {
        'a.ts': `export class Alpha {\n  save(name: string) { return name; }\n}\nexport class Beta {\n  save(name: string) { return name; }\n}\n`,
        'b.ts': `import { Alpha } from './a';\nexport function hello(a: Alpha): string {\n  return a.save('x');\n}\n`,
      },
      [
        document('a.ts', [occurrence(1, SYM.alphaSave, 1), occurrence(4, SYM.betaSave, 1)]),
        document('b.ts', [occurrence(1, SYM.hello, 1), occurrence(2, SYM.alphaSave)]),
      ]
    );

    const scipCallsIntoA = (): EdgeRow[] =>
      dumpEdges(cg).filter((e) => e.src === 'b.ts:hello' && e.kind === 'calls' && e.prov === 'scip');
    expect(scipCallsIntoA().map((e) => e.tgtQname)).toEqual(['Alpha::save']);

    fs.appendFileSync(path.join(dir, 'a.ts'), '// a comment\n');
    touchAhead(dir, 'a.ts');
    await cg.sync({});

    // Dropped, not guessed: never resurrected onto Beta::save, and never
    // carrying compiler provenance for a coin flip.
    expect(scipCallsIntoA()).toEqual([]);
    expect(dumpEdges(cg).some((e) => e.tgtQname === 'Beta::save' && e.prov === 'scip')).toBe(false);
  });

  it('refuses to bind when the edit itself adds a same-named method', async () => {
    // Unambiguous before the edit (so the snapshot takes the edge) and
    // ambiguous after it — the new-side half of the guard.
    const { dir, cg } = await project(
      {
        'a.ts': `export class Alpha {\n  save(name: string) { return name; }\n}\n`,
        'b.ts': `import { Alpha } from './a';\nexport function hello(a: Alpha): string {\n  return a.save('x');\n}\n`,
      },
      [
        document('a.ts', [occurrence(1, SYM.alphaSave, 1)]),
        document('b.ts', [occurrence(1, SYM.hello, 1), occurrence(2, SYM.alphaSave)]),
      ]
    );
    expect(dumpEdges(cg).some((e) => e.tgtQname === 'Alpha::save' && e.prov === 'scip')).toBe(true);

    fs.writeFileSync(
      path.join(dir, 'a.ts'),
      `export class Alpha {\n  save(name: string) { return name; }\n}\nexport class Beta {\n  save(name: string) { return name; }\n}\n`
    );
    touchAhead(dir, 'a.ts');
    await cg.sync({});

    expect(dumpEdges(cg).some((e) => e.kind === 'calls' && e.prov === 'scip' && e.src === 'b.ts:hello')).toBe(false);
  });
});
