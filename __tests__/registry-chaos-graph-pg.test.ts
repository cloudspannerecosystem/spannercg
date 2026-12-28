/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Seeded chaos soak over the WHOLE write path on PostgreSQL (graph + registry
 * together): the real CLI `sync` is crashed at a seeded random point (the
 * SPANNERCG_TEST_CRASH_AT seams), then a clean run must heal and a third must
 * be a no-op, every round. Finally the remote graph must equal the local one.
 * Port of registry-chaos-omni (which drives the same seams over Spanner).
 *   SPANNERCG_PG_GRAPH_CHAOS_RUNS=10 SPANNERCG_PG_CHAOS_SEED=<n> to scale / replay.
 * Requires `npm run build`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src/index';
import { PostgresStore } from '../src/db/postgres-store';
import { defaultPgSchemaId, quotePgIdent } from '../src/db/pg-config';
import { PgPool } from '../src/db/postgres-client';
import { describePg, pgTestTarget, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

const RUNS = Math.max(1, Number(process.env.SPANNERCG_PG_GRAPH_CHAOS_RUNS ?? 4));
const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const TTL_MS = 4_000;
const POINTS = ['after-claim', 'after-plan', 'graph-slab:1', 'graph-slab:2', 'between-pushes', 'registry-request:1', 'before-commit'];
const REPO = 'acme/pgchaos';
const GRAPH = defaultPgSchemaId(REPO);
const REG = uniqueSchema('cgchaos');

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let dir: string;
const baseEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  SPANNERCG_PG_URL: PG_TEST_URL!, SPANNERCG_PG_REGISTRY_SCHEMA: REG, SPANNERCG_PG_SCHEMA: GRAPH,
  SPANNERCG_REGISTRY_REPO_ID: REPO, SPANNERCG_JOB_TTL_MS: String(TTL_MS), SPANNERCG_PUSH_FILE_SLAB: '1',
  SPANNERCG_REGISTRY_GROUPS: '1', SPANNERCG_NO_WATCHDOG: '1', SPANNERCG_PPID_POLL_MS: '0',
  SPANNERCG_WASM_RELAUNCHED: '1', SPANNERCG_TELEMETRY: '0',
});

function run(extra: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'sync'], { cwd: dir, env: { ...baseEnv(), ...extra } });
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code, out }));
  });
}

describePg('chaos soak on PostgreSQL: random crash points across graph + registry, always converges', () => {
  beforeAll(async () => {
    await requirePg();
    expect(fs.existsSync(CLI), 'dist CLI missing — run `npm run build`').toBe(true);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-chaos-'));
    for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(dir, `c${i}.ts`), `export function g${i}(): number {\n  return ${i};\n}\n`);
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: REPO }));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    git('init', '-q'); git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    // Pre-create .spannercg/: with a pinned target and no workbench, `index` would default to stateless mode;
    // this soak is about the persistent local-workbench writer.
    (await CodeGraph.init(dir, { index: false })).destroy();
    execFileSync(process.execPath, [CLI, 'index'], { cwd: dir, env: baseEnv() });
  }, 180_000);

  afterAll(async () => {
    const t = pgTestTarget(REG);
    const pool = new PgPool(t.profile, { password: t.password, max: 1 });
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(GRAPH)} CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(REG)} CASCADE`);
    } finally { await pool.end().catch(() => undefined); }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it(`survives ${RUNS} seeded rounds and the remote graph equals the local one`, async () => {
    const seed = Number(process.env.SPANNERCG_PG_CHAOS_SEED ?? Math.floor(Math.random() * 2 ** 31));
    console.log(`pg graph chaos seed: ${seed} (replay with SPANNERCG_PG_CHAOS_SEED=${seed})`);
    const rand = rng(seed);
    for (let round = 0; round < RUNS; round++) {
      const victim = Math.floor(rand() * 4);
      fs.appendFileSync(path.join(dir, `c${victim}.ts`), `// r${round}\n`);
      const point = POINTS[Math.floor(rand() * POINTS.length)]!;
      const crashed = await run({ SPANNERCG_TEST_CRASH_AT: point });
      // 43 = injected crash; 0 = the point was not reached (empty diff stage) — both legal
      expect([0, 43], `seed ${seed} round ${round} point ${point}:\n${crashed.out}`).toContain(crashed.code);
      await new Promise((r) => setTimeout(r, TTL_MS + 1_200)); // let any claim go stale
      const heal = await run();
      expect(heal.code, `seed ${seed} round ${round} heal:\n${heal.out}`).toBe(0);
      const again = await run();
      expect(again.code, again.out).toBe(0);
    }
    // convergence oracle: the remote graph equals the local workbench
    const cg = await CodeGraph.open(dir);
    const t = pgTestTarget(REG);
    const remote = PostgresStore.open({ engine: 'postgres', conn: t.profile, schema: GRAPH }, { password: t.password });
    try {
      const local = await cg.getStats();
      expect(await remote.getNodeAndEdgeCount()).toEqual({ nodes: local.nodeCount, edges: local.edgeCount });
    } finally { cg.destroy(); await remote.close(); }
  }, RUNS * 60_000);
});
