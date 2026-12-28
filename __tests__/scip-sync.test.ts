/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * sync --scip tests. The load-bearing check is the GOLDEN ORACLE: after any
 * mutation, `sync` with the (regenerated) scip corpus must produce a graph
 * EQUAL to a from-scratch index of the same tree with the same corpus —
 * nodes and edges byte-identical modulo timestamps. Determinism (#1015)
 * makes this oracle exact, so no hand-written expectations can drift.
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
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

// ---- minimal proto3 writer (mirrors scip-adapter.test.ts) ------------------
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

// ---- fixture ---------------------------------------------------------------
const SYM = {
  greet: 'scip-x npm t 1 `a.ts`/greet().',
  hello: 'scip-x npm t 1 `b.ts`/hello().',
  extra: 'scip-x npm t 1 `a.ts`/extra().',
};
const A_V1 = `export function greet(): string {\n  return 'hi';\n}\n`;
const B_V1 = `import { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n`;
// v2: b.ts gains a leading comment (all lines shift down 1) and a second call.
const A_V2 = `export function greet(): string {\n  return 'hi';\n}\nexport function extra(): string {\n  return greet();\n}\n`;
const B_V2 = `// shifted\nimport { greet } from './a';\nexport function hello(): string {\n  return greet();\n}\n`;

function writeScip(dir: string, version: 1 | 2): string {
  const docs =
    version === 1
      ? [
          document('a.ts', [occurrence(0, SYM.greet, 1)]),
          document('b.ts', [occurrence(1, SYM.hello, 1), occurrence(2, SYM.greet)]),
        ]
      : [
          document('a.ts', [occurrence(0, SYM.greet, 1), occurrence(3, SYM.extra, 1), occurrence(4, SYM.greet)]),
          document('b.ts', [occurrence(2, SYM.hello, 1), occurrence(3, SYM.greet)]),
        ];
  const p = path.join(dir, 'index.scip');
  fs.writeFileSync(p, index(docs));
  return p;
}

function dumpGraph(cg: CodeGraph): { nodes: string[]; edges: string[] } {
  const q = (cg as unknown as { queries: QueryBuilder }).queries;
  const raw = (q as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
  const nodes = (raw.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>)
    .map((r) => JSON.stringify(r));
  const edges = (raw.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind, e.line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, e.kind, e.line").all() as Array<Record<string, unknown>>)
    .map((r) => JSON.stringify(r));
  return { nodes, edges };
}

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function project(): Promise<{ dir: string; cg: CodeGraph; scip: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-sync-'));
  fs.writeFileSync(path.join(dir, 'a.ts'), A_V1);
  fs.writeFileSync(path.join(dir, 'b.ts'), B_V1);
  const scip = writeScip(dir, 1);
  const cg = await CodeGraph.init(dir, { index: false });
  await cg.indexAll({ scipIndexPath: scip });
  return { dir, cg, scip };
}

function mutate(dir: string): string {
  fs.writeFileSync(path.join(dir, 'a.ts'), A_V2);
  fs.writeFileSync(path.join(dir, 'b.ts'), B_V2);
  // Regenerated corpus, as CI's incremental compile would produce.
  return writeScip(dir, 2);
}

describe('sync --scip', () => {
  it('replaces compiler facts on artifact-only retarget, rolls back failures and matches a clean index', async () => {
    const root = async (target: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-refresh-'));
      fs.writeFileSync(path.join(dir, 'a.ts'), A_V2);
      fs.writeFileSync(path.join(dir, 'b.ts'), B_V1);
      const scipIndexPath = path.join(dir, 'index.scip');
      const write = (symbol: string) => fs.writeFileSync(scipIndexPath, index([
        document('a.ts', [occurrence(0, SYM.greet, 1), occurrence(3, SYM.extra, 1)]),
        document('b.ts', [occurrence(1, SYM.hello, 1), occurrence(2, symbol)]),
      ]));
      write(target);
      const cg = await CodeGraph.init(dir, { index: false });
      cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
      await cg.indexAll({ scipIndexPath });
      return { cg, write, scipIndexPath, q: (cg as unknown as { queries: QueryBuilder }).queries };
    };
    const { cg, write, scipIndexPath, q } = await root(SYM.greet);
    const before = dumpGraph(cg);
    write(SYM.extra);
    const persist = vi.spyOn(q, 'replaceScipRowsForFile').mockImplementationOnce(() => { throw new Error('fault'); });
    await expect(cg.sync({ scipIndexPath })).rejects.toThrow('fault');
    expect(dumpGraph(cg)).toEqual(before);
    persist.mockClear();
    const result = await cg.sync({ scipIndexPath });
    expect(result.filesModified).toBe(0);
    const fresh = await root(SYM.extra);
    expect(dumpGraph(cg)).toEqual(dumpGraph(fresh.cg));
    expect(persist.mock.calls.map(([file]) => file)).toEqual(['b.ts']);
    expect(q.getScipDefsByFile('a.ts')).toEqual(fresh.q.getScipDefsByFile('a.ts'));
  });

  it('retracts dropped documents and reclassifies a byte-identical dependent as external', async () => {
    const { cg, dir, scip } = await project();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const caller = q.getNodesByFile('b.ts').find(n => n.name === 'hello')!;
    const target = q.getNodesByFile('a.ts').find(n => n.name === 'greet')!;
    q.insertEdges([{ source: caller.id, target: target.id, kind: 'references', provenance: 'heuristic', line: 3 }]);
    fs.writeFileSync(scip, index([document('b.ts', [occurrence(1, SYM.hello, 1), occurrence(2, SYM.greet)])]));
    await cg.sync({ scipIndexPath: scip });
    expect(q.getUncoveredFiles(['a.ts', 'b.ts'])).toEqual(['a.ts']);
    expect(q.getScipDefsByFile('a.ts')).toEqual([]);
    expect(q.getScipExtRefsByFile('b.ts')).toMatchObject([{ symbolFull: SYM.greet }]);
    const related = q.getOutgoingEdges(caller.id).filter(e => e.target === target.id);
    expect(related).toMatchObject([{ kind: 'references', provenance: 'heuristic' }]);
    writeScip(dir, 1);
    await cg.sync({ scipIndexPath: scip });
    expect(q.getScipExtRefsByFile('b.ts')).toEqual([]);
    expect(q.getOutgoingEdges(caller.id).filter(e => e.provenance === 'scip')).toMatchObject([{ target: target.id }]);
  });

  it('refuses destructive replacement in a partially hydrated scratch', async () => {
    const { cg, dir, scip } = await project();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const before = dumpGraph(cg);
    q.partialGraph = true;
    await cg.sync({ scipIndexPath: scip }); // the cached no-op still works
    fs.writeFileSync(scip, index([document('a.ts', [occurrence(0, SYM.greet, 1)])]));
    await expect(cg.sync({ scipIndexPath: scip })).rejects.toThrow('Incomplete graph for SCIP');
    expect(dumpGraph(cg)).toEqual(before);
  });

  it('rewrites one owner on a one-document change in 128 compiler documents', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-delta-'));
    const scipIndexPath = path.join(dir, 'index.scip');
    const docs = Array.from({ length: 128 }, (_, i) => {
      const file = `file${i}.ts`;
      fs.writeFileSync(path.join(dir, file), B_V1);
      return document(file, [occurrence(2, SYM.greet)]);
    });
    fs.writeFileSync(scipIndexPath, index(docs));
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({ scipIndexPath });
    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const persist = vi.spyOn(q, 'replaceScipRowsForFile');
    docs[17] = document('file17.ts', [occurrence(2, SYM.extra)]);
    fs.writeFileSync(scipIndexPath, index(docs));
    const start = performance.now();
    await cg.sync({ scipIndexPath });
    const ms = performance.now() - start;
    if (process.env.SPANNERCG_VERBOSE) {
      console.log(JSON.stringify({ documents: docs.length, replacements: persist.mock.calls.length, ms }));
    }
    expect(persist).toHaveBeenCalledTimes(1);
    expect(q.getScipExtRefsByFile('file17.ts')).toMatchObject([{ symbolFull: SYM.extra }]);
    expect(q.getScipExtRefsByFile('file18.ts')).toMatchObject([{ symbolFull: SYM.greet }]);
  }, 60_000);

  it('golden oracle: sync result equals a from-scratch index of the same tree', async () => {
    const { dir, cg } = await project();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    const scip2 = mutate(dir);
    // mtime granularity: ensure the watcher-less stat check sees the change
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'a.ts'), later, later);
    fs.utimesSync(path.join(dir, 'b.ts'), later, later);
    const synced = await cg.sync({ scipIndexPath: scip2 });
    expect(synced.filesModified).toBe(2);
    const afterSync = dumpGraph(cg);

    // From-scratch reference: same tree, same corpus, fresh directory.
    const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-sync-ref-'));
    fs.writeFileSync(path.join(ref, 'a.ts'), A_V2);
    fs.writeFileSync(path.join(ref, 'b.ts'), B_V2);
    const refScip = writeScip(ref, 2);
    const cgRef = await CodeGraph.init(ref, { index: false });
    cleanups.push(() => { cgRef.destroy(); fs.rmSync(ref, { recursive: true, force: true }); });
    await cgRef.indexAll({ scipIndexPath: refScip });
    const fresh = dumpGraph(cgRef);

    // Node identity is (kind,name,file,span); edges compared via endpoint
    // names — byte-equal means sync converged to the from-scratch truth.
    expect(afterSync.nodes).toEqual(fresh.nodes);
    expect(afterSync.edges).toEqual(fresh.edges);
  });

  it('suffix coverage resolves underscore-bearing doc paths in memory, never via the SQL LIKE scan', async () => {
    // IJ regression: docs whose relative path contains `_` were diverted to
    // the per-doc LIKE full-scan "to preserve wildcard semantics" — 4,696
    // such docs × 40ms = the entire 192s coverage residual. Underscores in
    // real paths are literals; they must ride the in-memory suffix index.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-underscore-'));
    fs.mkdirSync(path.join(dir, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pkg', 'a_mod.ts'), A_V1);
    fs.writeFileSync(
      path.join(dir, 'pkg', 'b_mod.ts'),
      `import { greet } from './a_mod';\nexport function hello(): string {\n  return greet();\n}\n`
    );
    // Doc paths are SUFFIXES of the real paths (corpus built from pkg/), so
    // direct lookup misses and every doc exercises the suffix index — and
    // both carry underscores.
    const docs = [
      document('a_mod.ts', [occurrence(0, 'scip-x npm t 1 `a_mod.ts`/greet().', 1)]),
      document('b_mod.ts', [
        occurrence(1, 'scip-x npm t 1 `b_mod.ts`/hello().', 1),
        occurrence(2, 'scip-x npm t 1 `a_mod.ts`/greet().'),
      ]),
    ];
    const scip = path.join(dir, 'index.scip');
    fs.writeFileSync(scip, index(docs));

    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const likeSpy = vi.spyOn(q as unknown as { findFileBySuffix(p: string): string | null }, 'findFileBySuffix');
    await cg.indexAll({ scipIndexPath: scip });

    expect(likeSpy).not.toHaveBeenCalled(); // in-memory only — no SQL full-scan
    // And the docs really bound: the cross-file call is scip-verified.
    const { edges } = dumpGraph(cg);
    const call = edges.map((e) => JSON.parse(e)).find(
      (e: { src: string; tgt: string; kind: string }) =>
        e.src === 'pkg/b_mod.ts:hello' && e.tgt === 'pkg/a_mod.ts:greet' && e.kind === 'calls'
    );
    expect(call).toBeTruthy();
    expect(call.prov).toBe('scip');
  });

  it('refreshes scip edges onto moved symbols and keeps them compiler-verified', async () => {
    const { dir, cg } = await project();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    const scip2 = mutate(dir);
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'a.ts'), later, later);
    fs.utimesSync(path.join(dir, 'b.ts'), later, later);
    await cg.sync({ scipIndexPath: scip2 });

    const { edges } = dumpGraph(cg);
    const helloCall = edges.map((e) => JSON.parse(e)).find(
      (e: { src: string; tgt: string; kind: string }) => e.src === 'b.ts:hello' && e.tgt === 'a.ts:greet' && e.kind === 'calls'
    );
    expect(helloCall).toBeTruthy();
    expect(helloCall.prov).toBe('scip');   // NOT re-guessed by the name-matcher
    expect(helloCall.line).toBe(4);        // the SHIFTED call site (1-based)
    // the brand-new function's call also landed, compiler-verified
    const extraCall = edges.map((e) => JSON.parse(e)).find(
      (e: { src: string; tgt: string }) => e.src === 'a.ts:extra' && e.tgt === 'a.ts:greet'
    );
    expect(extraCall).toBeTruthy();
    expect(extraCall.prov).toBe('scip');
  });


  it('does not resurrect stale scip edges onto the wrong overload (okhttp regression)', async () => {
    // Two same-named methods in the callee file. The scip ref names Alpha#run.
    // After the callee file shifts, the OLD name-based reattach picked a
    // same-named node arbitrarily and resurrected a stale copy alongside the
    // overlay's correct edge. scip rows are now excluded from the snapshot.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-ovl-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const C_V1 = 'export class Alpha {\n  run(): void {}\n}\nexport class Beta {\n  run(): void {}\n}\n';
    const C_V2 = '// shifted\n// shifted\n' + C_V1;
    const D = "import { Alpha } from './c';\nexport function drive(a: Alpha): void {\n  a.run();\n}\n";
    const SYMS = { alphaRun: 'scip-x npm t 1 `c.ts`/Alpha#run().', drive: 'scip-x npm t 1 `d.ts`/drive().' };
    const scipFor = (runLine: number) => {
      const buf = index([
        document('c.ts', [occurrence(runLine, SYMS.alphaRun, 1)]),
        document('d.ts', [occurrence(1, SYMS.drive, 1), occurrence(2, SYMS.alphaRun)]),
      ]);
      const p2 = path.join(dir, 'index.scip');
      fs.writeFileSync(p2, buf);
      return p2;
    };
    fs.writeFileSync(path.join(dir, 'c.ts'), C_V1);
    fs.writeFileSync(path.join(dir, 'd.ts'), D);
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    await cg.indexAll({ scipIndexPath: scipFor(1) }); // Alpha.run def on 0-based line 1

    fs.writeFileSync(path.join(dir, 'c.ts'), C_V2);   // shift +2
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'c.ts'), later, later);
    await cg.sync({ scipIndexPath: scipFor(3) });     // def now 0-based line 3

    const { edges } = dumpGraph(cg);
    const runCalls = edges.map((e) => JSON.parse(e)).filter(
      (e: { src: string; tgt: string; kind: string }) => e.src === 'd.ts:drive' && e.tgt === 'c.ts:run' && e.kind === 'calls'
    );
    expect(runCalls).toHaveLength(1);                 // exactly one — no stale twin
    expect(runCalls[0].prov).toBe('scip');
  });

  it('does not stamp the corpus hash when the overlay dies partway (marker-last)', async () => {
    // Regression for the stamp-order bug: the sync path stamped
    // scip_corpus_hash BEFORE applyScipOverlay, so a death mid-overlay left
    // the stamp pointing at the new corpus while the edges were only
    // partially applied — and the next sync of the SAME corpus reported
    // "Already up to date" over silently degraded edges. With marker-last
    // ordering the retry re-enters the overlay (and here, re-surfaces the
    // corrupt input loudly) instead of skipping it.
    const { dir, cg, scip } = await project();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const stampAfterIndex = q.getMetadata('scip_corpus_hash');
    expect(stampAfterIndex).toBeTruthy();

    // A "regenerated corpus" whose second input hashes fine but explodes
    // during the apply: wire type 3 (deprecated group) makes the decoder
    // throw. hashScipInputs (raw bytes) succeeds first — so the hash is in
    // hand before the overlay dies, the in-process stand-in for a kill.
    const corrupt = path.join(dir, 'index-broken.scip');
    fs.writeFileSync(corrupt, Buffer.from([0x0b]));
    await expect(cg.sync({ scipIndexPath: [scip, corrupt] })).rejects.toThrow();

    // Marker-last: the failed overlay must NOT have advanced the stamp.
    expect(q.getMetadata('scip_corpus_hash')).toBe(stampAfterIndex);

    // Same corpus retried (artifact unchanged on disk, no file changes):
    // pre-fix this resolved as a silent no-op; it must stay loud until the
    // overlay actually completes.
    await expect(cg.sync({ scipIndexPath: [scip, corrupt] })).rejects.toThrow();
  });

  it('reports the overlay as its own progress stage with document counts', async () => {
    // Regression for the "stuck at Parsing code..." illusion: the overlay
    // ran minutes at mega-repo scale with NO progress phase of its own, so
    // the spinner kept the stale parse label and operators killed healthy
    // syncs (which then triggered the marker-last bug above). Both pipelines
    // must emit 'applying-scip', and the per-document callback must walk to
    // completion (current === total === document count).
    type Ev = { phase: string; current: number; total: number };

    // indexAll path.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-prog-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'a.ts'), A_V1);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_V1);
    const scip = writeScip(dir, 1);
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    const indexEvents: Ev[] = [];
    const logSpy = vi.spyOn(console, 'log');
    await cg.indexAll({ scipIndexPath: scip, onProgress: (p) => indexEvents.push(p) });
    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    logSpy.mockRestore();
    // The overlay's decode sub-stage announces itself (piped/CI visibility).
    expect(logged).toMatch(/SCIP overlay: decoded \d+ covered documents in \d+ms/);
    const indexScip = indexEvents.filter((e) => e.phase === 'applying-scip');
    expect(indexScip.length).toBeGreaterThan(0);
    expect(indexScip[indexScip.length - 1]).toMatchObject({ current: 2, total: 2 });

    // sync path.
    const scip2 = mutate(dir);
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'a.ts'), later, later);
    fs.utimesSync(path.join(dir, 'b.ts'), later, later);
    const syncEvents: Ev[] = [];
    await cg.sync({ scipIndexPath: scip2, onProgress: (p) => syncEvents.push(p) });
    const syncScip = syncEvents.filter((e) => e.phase === 'applying-scip');
    expect(syncScip.length).toBeGreaterThan(0);
    expect(syncScip[syncScip.length - 1]).toMatchObject({ current: 2, total: 2 });
  });

  it('parallel overlay is byte-identical to sequential (forced workers)', async () => {
    // The parallel path shares bindScipDoc with the sequential path and
    // merges in document order; this oracle pins the two schedulers to
    // byte-equal output forever. Needs the compiled worker (dist) — dev/CI
    // flows build before testing; skip silently when absent.
    const distWorker = path.resolve(__dirname, '../dist/extraction/scip-overlay-worker.js');
    if (!fs.existsSync(distWorker)) return;

    const makeTree = (d: string) => {
      fs.writeFileSync(path.join(d, 'a.ts'), A_V2);
      fs.writeFileSync(path.join(d, 'b.ts'), B_V2);
      return writeScip(d, 2);
    };

    const dirSeq = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-par-seq-'));
    cleanups.push(() => fs.rmSync(dirSeq, { recursive: true, force: true }));
    const scipSeq = makeTree(dirSeq);
    const cgSeq = await CodeGraph.init(dirSeq, { index: false });
    cleanups.push(() => cgSeq.destroy());
    await cgSeq.indexAll({ scipIndexPath: scipSeq });

    const dirPar = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-par-par-'));
    cleanups.push(() => fs.rmSync(dirPar, { recursive: true, force: true }));
    const scipPar = makeTree(dirPar);
    const cgPar = await CodeGraph.init(dirPar, { index: false });
    cleanups.push(() => cgPar.destroy());
    process.env.SPANNERCG_OVERLAY_WORKERS = '2';
    process.env.SPANNERCG_OVERLAY_MIN_DOCS = '1';
    process.env.SPANNERCG_OVERLAY_WORKER_PATH = distWorker;
    const logSpy = vi.spyOn(console, 'log');
    try {
      await cgPar.indexAll({ scipIndexPath: scipPar });
    } finally {
      delete process.env.SPANNERCG_OVERLAY_WORKERS;
      delete process.env.SPANNERCG_OVERLAY_MIN_DOCS;
      delete process.env.SPANNERCG_OVERLAY_WORKER_PATH;
    }
    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    logSpy.mockRestore();
    // Non-vacuousness: the parallel path must actually have engaged.
    expect(logged).toMatch(/parallel mode, 2 workers/);

    expect(dumpGraph(cgPar)).toEqual(dumpGraph(cgSeq));
    // Persisted scip rows byte-equal too (node ids are path-relative hashes,
    // identical across the two directories by construction).
    const q = (cg: CodeGraph) => (cg as unknown as { queries: QueryBuilder }).queries;
    for (const f of ['a.ts', 'b.ts']) {
      expect(q(cgPar).getScipDefsByFile(f)).toEqual(q(cgSeq).getScipDefsByFile(f));
      expect(q(cgPar).getScipExtRefsByFile(f)).toEqual(q(cgSeq).getScipExtRefsByFile(f));
    }
  });

  it('is a no-op when nothing changed', async () => {
    const { dir, cg, scip } = await project();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    const before = dumpGraph(cg);
    const synced = await cg.sync({ scipIndexPath: scip });
    expect(synced.filesModified).toBe(0);
    expect(dumpGraph(cg)).toEqual(before);
  });
});
