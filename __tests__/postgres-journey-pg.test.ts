/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * P4 gate: the single-process journey on PostgreSQL, in-process.
 *
 *   index -> claimed push (registry ledger + graph fence) -> attach -> explore
 *   == SQLite explore; then an incremental edit -> sync -> re-push (fan-in edge
 *   restore across files) -> attach -> explore == SQLite explore; an unchanged
 *   re-push is a no-op; the registry records the repo and a DONE job.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { clearAttachCaches, resolveWriterTargetSync } from '../src/db/attach-resolver';
import { defaultPgSchemaId, isPostgresBackendConfig, quotePgIdent } from '../src/db/pg-config';
import { PostgresRegistryStore } from '../src/registry/postgres-registry-store';
import { PgPool } from '../src/db/postgres-client';
import { describePg, pgTestTarget, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

beforeAll(async () => { await requirePg(); });

const ENV = ['SPANNERCG_PG_URL', 'SPANNERCG_PG_REGISTRY_SCHEMA', 'SPANNERCG_REGISTRY_REPO_ID', 'SPANNERCG_JOB_TTL_MS', 'SPANNERCG_BACKEND'] as const;

function write(dir: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
}

describePg('PostgreSQL journey: index -> push -> attach -> explore (in-process)', () => {
  const uniq = `${process.pid % 100000}${Math.floor(Math.random() * 1000)}`;
  const repoId = `acme/pg-journey-${uniq}`;
  const regSchema = uniqueSchema('cgjr');
  const graphSchema = defaultPgSchemaId(repoId);
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  let cg: CodeGraph;

  beforeAll(() => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env.SPANNERCG_PG_URL = PG_TEST_URL!;
    process.env.SPANNERCG_PG_REGISTRY_SCHEMA = regSchema;
    process.env.SPANNERCG_REGISTRY_REPO_ID = repoId;
    process.env.SPANNERCG_JOB_TTL_MS = '5000';
    delete process.env.SPANNERCG_BACKEND;
    clearAttachCaches();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-journey-'));
    write(dir, 'src/billing.ts',
      'export function chargeCard(amount: number): string {\n  return receiptFor(amount);\n}\n' +
      'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n');
    write(dir, 'src/refund.ts',
      "import { chargeCard } from './billing';\nexport function refundCard(amount: number): string {\n  return chargeCard(-amount);\n}\n");
    write(dir, 'src/util.ts', 'export function formatMoney(n: number): string {\n  return n.toFixed(2);\n}\n');
  });

  afterAll(async () => {
    try { cg?.destroy(); } catch { /* best effort */ }
    const t = pgTestTarget(regSchema);
    const pool = new PgPool(t.profile, { password: t.password, max: 1 });
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(graphSchema)} CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS ${quotePgIdent(regSchema)} CASCADE`);
    } finally { await pool.end().catch(() => undefined); }
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    clearAttachCaches();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function explore(c: CodeGraph, query: string): Promise<string> {
    const res = await new ToolHandler(c).execute('spannercg_explore', { query });
    expect(res.isError).toBeFalsy();
    return res.content[0]!.text;
  }

  async function attachedExplore(query: string): Promise<string> {
    const target = resolveWriterTargetSync(dir)!;
    const att = await CodeGraph.openAttachedFromConfig(target.cfg, dir);
    try { return await explore(att, query); } finally { att.destroy(); }
  }

  it('resolves a PostgreSQL writer target with the derived default schema', () => {
    const t = resolveWriterTargetSync(dir)!;
    expect(isPostgresBackendConfig(t.cfg) && t.cfg.schema).toBe(graphSchema);
    expect(t.source).toBe('machine');
  });

  it('index + first claimed push lands every file; attached explore equals local SQLite explore', async () => {
    cg = await CodeGraph.init(dir, { index: false });
    await cg.indexAll();
    const res = await cg.pushToSpanner();
    expect(res.filesPushed).toBe(3);
    expect(res.registry?.filesPushed).toBe(3);
    for (const q of ['chargeCard', 'refundCard', 'receiptFor formatMoney']) {
      expect(await attachedExplore(q), q).toBe(await explore(cg, q));
    }
  }, 120_000);

  it('the registry recorded the repo (graph schema) and a DONE job', async () => {
    const t = pgTestTarget(regSchema);
    const reg = PostgresRegistryStore.open(t.profile, { password: t.password });
    try {
      const repo = (await reg.listRepos()).find((r) => r.repo_id === repoId);
      expect(repo?.graph_database).toBe(graphSchema);
      const jobs = await reg.listRecentJobs(repoId, 5);
      expect(jobs[0]?.state).toBe('DONE');
    } finally { await reg.close(); }
  });

  it('an unchanged re-push is a no-op', async () => {
    const res = await cg.pushToSpanner();
    expect(res.filesPushed).toBe(0);
    expect(res.filesDeleted).toBe(0);
  }, 60_000);

  it('an edit re-pushes only that file, restores cross-file fan-in edges, and attached explore still equals local', async () => {
    write(dir, 'src/billing.ts',
      'export function chargeCard(amount: number): string {\n  return receiptFor(amount);\n}\n' +
      'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n' +
      'export function voidCharge(amount: number): string {\n  return chargeCard(0 * amount);\n}\n');
    await cg.sync();
    const res = await cg.pushToSpanner();
    expect(res.filesPushed).toBe(1);
    expect(res.edgesRestored).toBeGreaterThan(0); // refund.ts -> chargeCard survives the delete + re-push
    for (const q of ['chargeCard', 'refundCard', 'voidCharge']) {
      expect(await attachedExplore(q), q).toBe(await explore(cg, q));
    }
    // remote == local on the node and edge totals
    const target = resolveWriterTargetSync(dir)!;
    const att = await CodeGraph.openAttachedFromConfig(target.cfg, dir);
    try {
      const local = await cg.getStats();
      const ops = att.getRemoteGraphOps()!;
      const remote = await ops.getNodeAndEdgeCount();
      expect(remote.nodes).toBe(local.nodeCount);
      expect(remote.edges).toBe(local.edgeCount);
    } finally { att.destroy(); }
  }, 120_000);

  it('deleting a file removes it, and its incoming edges, from the remote graph', async () => {
    fs.rmSync(path.join(dir, 'src', 'refund.ts'));
    await cg.sync();
    const res = await cg.pushToSpanner();
    expect(res.filesDeleted).toBe(1);
    expect(await attachedExplore('chargeCard')).toBe(await explore(cg, 'chargeCard'));
    const target = resolveWriterTargetSync(dir)!;
    const att = await CodeGraph.openAttachedFromConfig(target.cfg, dir);
    try {
      expect(await att.getNodesInFile('src/refund.ts')).toEqual([]);
    } finally { att.destroy(); }
  }, 120_000);
});
