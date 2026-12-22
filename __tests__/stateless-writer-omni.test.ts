/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Task #25 (stateless writer) integration tests against a local Spanner Omni.
 * Runs only when SPANNERCG_OMNI_ENDPOINT is set (e.g. localhost:15000) and
 * reachable — same gate as scip-sync-omni.test.ts.
 *
 *  1. Derivation-aware push fingerprints: an unchanged repo pushes nothing;
 *     an ARTIFACT-ONLY refresh (regenerated corpus, byte-identical sources)
 *     re-pushes exactly the covered file whose document changed.
 *  2. `index --no-local-state`: the CLI indexes into a disposable workspace,
 *     pushes, and leaves zero local state; a remote reader sees the graph.
 *
 * Config model: the repo commits NO cloud coordinates (spannercg.json may
 * carry only `repoId`/`exclude`; these fixtures need neither). The writer
 * target is pinned via SPANNERCG_SPANNER_* env in the spawned CLI's env —
 * the explicit single-database CI mode.
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { SpannerStore } from '../src/db/spanner-store';
import { pushGraphToSpanner } from '../src/db/spanner-push';
import type { QueryBuilder } from '../src/db/queries';
import { OMNI_ENDPOINT, describeOmni, omniGraphConfig, requireOrSkipOmni } from './helpers/omni-test-env';

let xdgHome = '';
beforeAll(async (ctx) => {
  await requireOrSkipOmni(ctx);
  await initGrammars();
  await loadAllGrammars();
  xdgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sw-xdg-'));
});
afterAll(() => {
  if (xdgHome) fs.rmSync(xdgHome, { recursive: true, force: true });
});

/**
 * Env for spawned CLI writers: the inherited env scrubbed of any ambient
 * SPANNERCG_SPANNER_* / SPANNERCG_REGISTRY_* pins and pointed at an EMPTY
 * machine-config home, so the only cloud coordinates the child can resolve
 * are the ones the test passes explicitly. (Coordinates never live in the
 * repo anymore — the SPANNERCG_SPANNER_* env pin IS the CI-writer signature.)
 */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('SPANNERCG_SPANNER_') || k.startsWith('SPANNERCG_REGISTRY_')) continue;
    env[k] = v;
  }
  return {
    ...env,
    XDG_CONFIG_HOME: xdgHome,
    APPDATA: xdgHome,
    SPANNERCG_TELEMETRY: '0',
    SPANNERCG_SKIP_SPANNER_PREFLIGHT: '1',
    SPANNER_DISABLE_BUILTIN_METRICS: 'true',
    ...extra,
  };
}

// ---- minimal proto3 writer (same as scip-sync-omni.test.ts) ----------------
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

describeOmni('stateless writer against local Omni (integration)', () => {
  it('push fingerprints: no-op when unchanged; artifact-only refresh re-pushes exactly the covered file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-fp-it-'));
    const dbName = `cg-it-fingerp-${process.pid % 10000}`;
    const cfg = omniGraphConfig(dbName);

    const writeScip = (withExtraARef: boolean) => {
      const aParts = [occ(0, SYM.greet, 1), ...(withExtraARef ? [occ(2, SYM.greet)] : [])];
      const buf = Buffer.from([
        ...doc('a.ts', aParts),
        ...doc('b.ts', [occ(1, SYM.hello, 1), occ(2, SYM.greet)]),
      ]);
      fs.writeFileSync(path.join(dir, 'index.scip'), buf);
      return path.join(dir, 'index.scip');
    };

    fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
    fs.writeFileSync(path.join(dir, 'b.ts'), B_TS);
    const cg = await CodeGraph.init(dir, { index: false });
    let store: SpannerStore | null = null;
    try {
      await cg.indexAll({ scipIndexPath: writeScip(false) });
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const raw = (queries as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      store = await SpannerStore.create(cfg);

      const first = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir, full: true });
      expect(first.filesPushed).toBe(2);

      // Same repo, same artifact: composite fingerprints agree remote/local.
      const second = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir, full: false });
      expect(second.filesPushed).toBe(0);
      expect(second.unchanged).toBe(2);

      // ARTIFACT-ONLY refresh: a.ts's document gains an occurrence; source
      // bytes untouched. The corpus-hash gate re-applies the overlay, a.ts's
      // doc hash changes, and the push re-transfers exactly a.ts.
      const synced = await cg.sync({ scipIndexPath: writeScip(true) });
      expect(synced.filesChecked).toBeGreaterThanOrEqual(0); // no file changes required
      const third = await pushGraphToSpanner({ raw, queries, store, projectRoot: dir, full: false });
      expect(third.filesPushed).toBe(1);
      expect(third.unchanged).toBe(1);
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      cg.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('index --no-local-state: pushes to Spanner and leaves zero local state', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-eph-it-'));
    const dbName = `cg-it-ephemer-${process.pid % 10000}`;
    let store: SpannerStore | null = null;
    try {
      fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
      fs.writeFileSync(path.join(dir, 'b.ts'), B_TS);
      // No spannercg.json: coordinates never live in the repo. The CI writer
      // is pinned to its target database purely via SPANNERCG_SPANNER_* env.

      const cli = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
      execFileSync(process.execPath, [cli, 'index', '--no-local-state', '--quiet', dir], {
        env: childEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: dbName,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
        }),
        stdio: 'pipe',
        timeout: 90_000,
      });

      // zero local state: no .spannercg* workspace survives AND no config
      // file was materialized (coordinates are never written to the repo) —
      // the tree is byte-for-byte the two sources we started with.
      expect(fs.readdirSync(dir).sort()).toEqual(['a.ts', 'b.ts']);

      // a remote reader sees the pushed graph
      store = SpannerStore.open(omniGraphConfig(dbName));
      const greet = (await store.getNodesByName('greet')).find((n) => n.filePath === 'a.ts');
      expect(greet).toBeTruthy();
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describeOmni('level 2: stateless incremental sync (integration)', () => {
  it('hydrate → sync → push ≡ full index (golden oracle), with reattach + retry + removal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2-it-'));
    const dbName = `cg-it-lvltwo-${process.pid % 10000}`;
    let store: SpannerStore | null = null;
    try {
      // Seed state: b.ts calls greet (cross-file edge INTO a.ts) and
      // futureFn (unresolvable → parked failed → pushed retry row).
      // c.ts exists to be deleted later. b.ts is NEVER touched again.
      fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
      fs.writeFileSync(path.join(dir, 'b.ts'),
        "import { greet } from './a';\nexport function hello(): string {\n  futureFn();\n  return greet();\n}\n");
      fs.writeFileSync(path.join(dir, 'c.ts'), 'export function gone(): number { return 1; }\n');
      // No spannercg.json — under the machine-config model the repo commits
      // no coordinates; the CI runner's target arrives via env (below).
      const seed = await CodeGraph.init(dir, { index: false });
      await seed.indexAll({});
      const q0 = (seed as unknown as { queries: QueryBuilder }).queries;
      const raw0 = (q0 as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      store = await SpannerStore.create(omniGraphConfig(dbName));
      await pushGraphToSpanner({ raw: raw0, queries: q0, store, projectRoot: dir, full: true });
      seed.destroy();

      // The CI-runner premise: NO local state survives.
      fs.rmSync(path.join(dir, '.spannercg'), { recursive: true, force: true });

      // The week's commits: a.ts shifts (its nodes get new identities —
      // b.ts's edge must reattach), d.ts appears defining futureFn (b.ts's
      // parked ref must connect via the pulled retry queue), c.ts dies.
      fs.writeFileSync(path.join(dir, 'a.ts'), '// v2\n' + A_TS);
      fs.writeFileSync(path.join(dir, 'd.ts'), 'export function futureFn(): void { }\n');
      fs.rmSync(path.join(dir, 'c.ts'));

      const cli = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
      // NO --no-local-state flag: the stateless default must engage on its own
      // (SPANNERCG_SPANNER_* env pin + no local .spannercg = CI-runner
      // signature under the machine-config model).
      execFileSync(process.execPath, [cli, 'sync', '--quiet', dir], {
        env: childEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: dbName,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
        }),
        stdio: 'pipe',
        timeout: 90_000,
      });
      // Zero local state: no workspace left behind, and no spannercg.json
      // materialized (coordinates never get written to the repo).
      expect(fs.readdirSync(dir).sort()).toEqual(['a.ts', 'b.ts', 'd.ts']);

      // Golden oracle: a from-scratch index of the SAME final tree.
      const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2-ref-'));
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.ts')) fs.copyFileSync(path.join(dir, f), path.join(ref, f));
      }
      const cgRef = await CodeGraph.init(ref, { index: false });
      await cgRef.indexAll({});
      const qRef = (cgRef as unknown as { queries: QueryBuilder }).queries;
      const rawRef = (qRef as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
      const freshNodes = (rawRef.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
      const freshEdges = (rawRef.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind AS kind, e.line AS line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, kind, line").all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
      cgRef.destroy();
      fs.rmSync(ref, { recursive: true, force: true });

      const remote = await store.dumpGraphForVerification();
      expect(remote.nodes).toEqual(freshNodes);
      expect(remote.edges).toEqual(freshEdges);
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('supertype touch pulls the implementer family (golden oracle) — regression: the family read once selected columns the Spanner schema does not have', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2fam-it-'));
    const dbName = `cg-it-lvlfam-${process.pid % 10000}`;
    let store: SpannerStore | null = null;
    try {
      // Seed: an interface with implementers in OTHER files. Touching the
      // interface's file later puts `Handler` in the changed set's defined
      // classes, which drives the family pulls (implements edges → implementer
      // nodes → their method sets) — the one hydrate path the original oracle
      // scenario never reached with data, which is how a family query that
      // named nonexistent columns (start_col/doc_comment/parent_id) survived
      // to production.
      fs.writeFileSync(path.join(dir, 'iface.ts'),
        'export interface Handler { handle(x: number): number; }\nexport function base(x: number): number { return x + 1; }\n');
      fs.writeFileSync(path.join(dir, 'impl1.ts'),
        "import type { Handler } from './iface';\nimport { base } from './iface';\nexport class SvcOne implements Handler {\n  handle(x: number): number { return base(x) + 1; }\n}\n");
      fs.writeFileSync(path.join(dir, 'impl2.ts'),
        "import type { Handler } from './iface';\nimport { base } from './iface';\nexport class SvcTwo implements Handler {\n  handle(x: number): number { return base(x) + 2; }\n}\n");
      // No spannercg.json — coordinates never live in the repo; the spawned
      // sync below is pinned via SPANNERCG_SPANNER_* env (childEnv), same as
      // the level-2 scenario above.
      const seed = await CodeGraph.init(dir, { index: false });
      await seed.indexAll({});
      const q0 = (seed as unknown as { queries: QueryBuilder }).queries;
      const raw0 = (q0 as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      store = await SpannerStore.create(omniGraphConfig(dbName));
      await pushGraphToSpanner({ raw: raw0, queries: q0, store, projectRoot: dir, full: true });
      seed.destroy();

      fs.rmSync(path.join(dir, '.spannercg'), { recursive: true, force: true });

      // Touch ONLY the supertype's file — the implementers stay unchanged, so
      // every family row must come from the hydrate pulls, not re-extraction.
      fs.writeFileSync(path.join(dir, 'iface.ts'),
        '// v2\nexport interface Handler { handle(x: number): number; }\nexport function base(x: number): number { return x + 1; }\n');

      const cli = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
      execFileSync(process.execPath, [cli, 'sync', '--quiet', dir], {
        env: childEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: dbName,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
        }),
        stdio: 'pipe',
        timeout: 90_000,
      });
      expect(fs.readdirSync(dir).filter((n) => n.startsWith('.spannercg'))).toEqual([]);

      // Golden oracle: a from-scratch index of the SAME final tree.
      const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2fam-ref-'));
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.ts')) fs.copyFileSync(path.join(dir, f), path.join(ref, f));
      }
      const cgRef = await CodeGraph.init(ref, { index: false });
      await cgRef.indexAll({});
      const qRef = (cgRef as unknown as { queries: QueryBuilder }).queries;
      const rawRef = (qRef as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
      const freshNodes = (rawRef.prepare('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
      const freshEdges = (rawRef.prepare("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind AS kind, e.line AS line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, kind, line").all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
      cgRef.destroy();
      fs.rmSync(ref, { recursive: true, force: true });

      const remote = await store.dumpGraphForVerification();
      expect(remote.nodes).toEqual(freshNodes);
      expect(remote.edges).toEqual(freshEdges);
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  /** Index `files` and push, apply `edit`, run a stateless sync, and return the
   *  remote graph next to a from-scratch index of the same final tree. */
  async function syncAgainstFullIndex(o: {
    db: string;
    files: Record<string, string>;
    edit: Record<string, string>;
    scip?: { before: Buffer; after: Buffer };
    env?: Record<string, string>;
    beforeSync?: (store: SpannerStore) => Promise<void>;
  }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-l2whole-it-'));
    const dbName = `cg-it-${o.db}-${process.pid % 10000}`;
    const scipPath = path.join(dir, 'index.scip');
    const write = (files: Record<string, string>, scip?: Buffer) => {
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      }
      if (scip) fs.writeFileSync(scipPath, scip);
    };
    const scipOpts = o.scip ? { scipIndexPath: scipPath } : {};
    const rawOf = (cg: CodeGraph) => (cg as unknown as { queries: { db: { prepare(sql: string): { all(): unknown[] } } } }).queries.db;
    const retryKey = (r: Record<string, unknown>) => `${r.file_path}:${r.line} ${r.reference_kind} ${r.reference_name}`;
    let store: SpannerStore | null = null;
    try {
      write(o.files, o.scip?.before);
      const seed = await CodeGraph.init(dir, { index: false });
      await seed.indexAll(scipOpts);
      const q0 = (seed as unknown as { queries: QueryBuilder }).queries;
      const raw0 = (q0 as unknown as { db: Parameters<typeof pushGraphToSpanner>[0]['raw'] }).db;
      store = await SpannerStore.create(omniGraphConfig(dbName));
      await pushGraphToSpanner({ raw: raw0, queries: q0, store, projectRoot: dir, full: true });
      seed.destroy();
      fs.rmSync(path.join(dir, '.spannercg'), { recursive: true, force: true });
      await o.beforeSync?.(store);

      write(o.edit, o.scip?.after);
      const cli = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
      execFileSync(process.execPath, [cli, 'sync', dir, '--no-local-state', '--quiet', ...(o.scip ? ['--scip', scipPath] : [])], {
        env: childEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_DATABASE: dbName,
          SPANNERCG_SPANNER_ENDPOINT: OMNI_ENDPOINT,
          ...o.env,
        }),
        stdio: 'pipe',
        timeout: 90_000,
      });

      const ref = await CodeGraph.init(dir, { index: false });
      await ref.indexAll(scipOpts);
      const rows = (sql: string) => rawOf(ref).prepare(sql).all() as Array<Record<string, unknown>>;
      const fresh = {
        nodes: rows('SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name').map((r) => JSON.stringify(r)),
        edges: rows("SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt, e.kind AS kind, e.line AS line, COALESCE(e.provenance,'') AS prov FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target ORDER BY src, tgt, kind, line").map((r) => JSON.stringify(r)),
        retry: rows("SELECT * FROM unresolved_refs WHERE status = 'failed'").map(retryKey).sort(),
      };
      ref.destroy();
      const remote = {
        ...(await store.dumpGraphForVerification()),
        retry: (await store.getFailedRefsByFilePaths((await store.getAllFiles()).map((f) => f.path))).map(retryKey).sort(),
      };
      return { remote, fresh };
    } finally {
      await store?.dropDatabase().catch(() => undefined);
      await store?.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Only a.ts changes, but a dependency was updated too. SCIP symbols carry the
  // package version, so b.ts, which uses it, gets a new document and is pushed
  // again. The sync itself needs only `hello` from b.ts (a caller of a.ts).
  it.each([
    ['only its document hash changed', { db: 'lvlscipa' }],
    ['its document gained a reference', { db: 'lvlscipb', gains: true }],
    ['its document lost a reference', { db: 'lvlscipc', loses: true }],
    ['every key is its own chunk', { db: 'lvlscipd', gains: true, env: { SPANNERCG_HYDRATE_CHUNK: '1' } }],
  ] as Array<[string, { db: string; gains?: boolean; loses?: boolean; env?: Record<string, string> }]>)(
    'keeps an unchanged file whole when its SCIP document is new: %s (golden oracle)', async (_name, v) => {
      const symbol = (file: string, name: string) => `scip-x npm t 1 \`${file}\`/${name}`;
      const greet = symbol('a.ts', 'greet().');
      const spare = symbol('b.ts', 'spare().');
      const far = symbol('c.ts', 'far().');
      const LIMIT = symbol('c.ts', 'LIMIT.');
      const scip = (o: { greetLine: number; dep: string; far: boolean; limit: boolean }) => Buffer.from([
        ...doc('a.ts', [occ(o.greetLine, greet, 1)]),
        ...doc('b.ts', [
          occ(2, symbol('b.ts', 'hello().'), 1), occ(3, greet),
          occ(5, spare, 1), occ(6, `scip-x npm dep ${o.dep} lib/one.`),
          ...(o.far ? [occ(7, far)] : []), ...(o.limit ? [occ(7, LIMIT)] : []),
        ]),
        ...doc('c.ts', [occ(0, far, 1), occ(3, LIMIT, 1)]),
        ...doc('d.ts', [occ(1, symbol('d.ts', 'top().'), 1), occ(2, spare)]),
      ]);
      const { remote, fresh } = await syncAgainstFullIndex({
        db: v.db,
        env: v.env,
        files: {
          'a.ts': A_TS,
          'b.ts': "import { greet } from './a';\nimport { far, LIMIT } from './c';\nexport function hello(): string {\n  return greet();\n}\nexport function spare(): number {\n  const n = one;\n  return far() + n + LIMIT;\n}\n",
          'c.ts': 'export function far(): number {\n  return 2;\n}\nexport const LIMIT = 3;\n',
          'd.ts': "import { spare } from './b';\nexport function top(): number {\n  return spare();\n}\n",
        },
        edit: { 'a.ts': '// v2\n' + A_TS },
        scip: {
          before: scip({ greetLine: 0, dep: '1.0.0', far: true, limit: false }),
          after: scip({ greetLine: 1, dep: '1.0.1', far: !v.loses, limit: v.gains === true }),
        },
      });
      expect(remote).toEqual(fresh);
    }, 180_000);

  it('keeps a re-bound file whole: its edges to and from untouched files, and its retry rows (golden oracle)', async () => {
    const { remote, fresh } = await syncAgainstFullIndex({
      db: 'lvlrebind',
      files: {
        'x/mid.py': 'def uses():\n    return pick()\n\ndef other():\n    missing()\n    return distant()\n',
        'x/zed.py': 'def unrelated():\n    return 1\n',
        'w/far.py': 'def distant():\n    return 1\n',
        'w/top.py': 'def top():\n    return other()\n',
        'y/one.py': 'def pick():\n    return 1\n',
      },
      // A nearer `pick` appears, so the sync re-binds the call in x/mid.py.
      edit: { 'y/one.py': '# v2\ndef pick():\n    return 1\n', 'x/zed.py': 'def pick():\n    return 1\n' },
    });
    expect(fresh.edges.some((e) => e.includes('x/mid.py:uses') && e.includes('x/zed.py:pick'))).toBe(true);
    expect(fresh.retry).toContain('x/mid.py:5 calls missing');
    expect(remote).toEqual(fresh);
  }, 180_000);

  it('re-extracts every file whose rows came from another extractor version (golden oracle)', async () => {
    const { remote, fresh } = await syncAgainstFullIndex({
      db: 'lvlver',
      files: { 'a.ts': A_TS, 'b.ts': B_TS, 'c.ts': 'export function far(): number {\n  return 2;\n}\n' },
      edit: { 'a.ts': '// v2\n' + A_TS },
      beforeSync: async (store) => {
        const db = (store as unknown as { db: { runTransactionAsync(f: (t: { runUpdate(sql: string): Promise<unknown>; commit(): Promise<unknown> }) => Promise<void>): Promise<void> } }).db;
        await db.runTransactionAsync(async (tx) => {
          await tx.runUpdate("UPDATE files SET extractor_version = '0.0.1' WHERE true");
          await tx.commit();
        });
      },
    });
    expect(remote).toEqual(fresh);
  }, 180_000);
});
