/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Wiring of the PostgreSQL engine into the serve path: the store factory, the
 * attach resolver (env pin and registry lookup), CodeGraph.openAttachedFromConfig
 * (attach mode over PostgreSQL), the cross-repo RepoRouter, the preflight, and
 * the drop-repo handle.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Edge, FileRecord, Node, NodeKind } from '../src/types';
import { CodeGraph } from '../src/index';
import { clearAttachCaches, resolveAttachBackend, resolveRouterRegistry } from '../src/db/attach-resolver';
import { openGraphStore, openOrCreateGraphStore } from '../src/storage/factory';
import { PostgresStore } from '../src/db/postgres-store';
import { PostgresRegistryStore } from '../src/registry/postgres-registry-store';
import { RepoRouter } from '../src/mcp/repo-router';
import { preflightPostgres } from '../src/db/pg-preflight';
import { graphOpener, type DropGraphHandle } from '../src/registry/drop-repo';
import { isPostgresBackendConfig, type PostgresBackendConfig } from '../src/db/pg-config';
import { describePg, pgTestTarget, requirePg, uniqueSchema, PG_TEST_URL } from './helpers/pg-test-env';

beforeAll(async () => { await requirePg(); });

const mkNode = (id: string, file: string, name: string): Node => ({
  id, kind: 'function' as NodeKind, name, qualifiedName: `${file}::${name}`, filePath: file,
  language: 'typescript', startLine: 1, endLine: 5, startColumn: 0, endColumn: 1, updatedAt: 1,
} as Node);
const mkFile = (p: string, n: number): FileRecord => ({
  path: p, contentHash: `h-${p}`, language: 'typescript', size: 10, modifiedAt: 1, indexedAt: 2, nodeCount: n,
} as FileRecord);

describePg('PostgreSQL engine wiring', () => {
  const target = pgTestTarget(uniqueSchema('reg'));
  const password = target.password;
  const schema = uniqueSchema('cgw');
  const cfg: PostgresBackendConfig = { engine: 'postgres', conn: target.profile, schema };
  const tmpRoots: string[] = [];
  const prevPw = process.env.SPANNERCG_PG_PASSWORD;
  let writer: PostgresStore;

  beforeAll(async () => {
    if (password !== undefined) process.env.SPANNERCG_PG_PASSWORD = password;
    writer = (await openOrCreateGraphStore(cfg)) as PostgresStore;
    const a = [mkNode('a1', 'src/alpha.ts', 'AlphaService'), mkNode('a2', 'src/alpha.ts', 'alphaHelper')];
    const b = [mkNode('b1', 'src/beta.ts', 'BetaController')];
    const e = (s: string, t: string): Edge => ({ source: s, target: t, kind: 'calls' } as Edge);
    await writer.storeFileBundles([
      { file: mkFile('src/alpha.ts', 2), nodes: a, edges: [e('a1', 'a2'), e('a1', 'b1')], refs: [] as never[] },
      { file: mkFile('src/beta.ts', 1), nodes: b, edges: [e('b1', 'a1')], refs: [] as never[] },
    ]);
    await writer.setMetadata('schema_version', '1');
  });

  afterAll(async () => {
    await writer?.dropGraph().catch(() => undefined);
    await writer?.close().catch(() => undefined);
    const reg = PostgresRegistryStore.open(target.profile, { password });
    await reg.dropDatabase().catch(() => undefined);
    await reg.close().catch(() => undefined);
    if (prevPw === undefined) delete process.env.SPANNERCG_PG_PASSWORD; else process.env.SPANNERCG_PG_PASSWORD = prevPw;
    for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
    clearAttachCaches();
  });

  it('factory: a PostgreSQL config opens a PostgresStore; the discriminator is exact', async () => {
    expect(isPostgresBackendConfig(cfg)).toBe(true);
    expect(isPostgresBackendConfig({ backend: 'cloud', instance: 'i', database: 'd' })).toBe(false);
    const s = openGraphStore(cfg);
    try {
      expect(s).toBeInstanceOf(PostgresStore);
      expect(await s.getMetadata('schema_version')).toBe('1');
    } finally { await s.close(); }
  });

  it('openAttachedFromConfig serves reads from PostgreSQL (attach mode, search shim, batching)', async () => {
    const cg = await CodeGraph.openAttachedFromConfig(cfg, path.join(os.tmpdir(), 'spannercg-pg-attach'));
    try {
      expect(cg.isAttached()).toBe(true);
      expect((await cg.getNode('a1'))?.name).toBe('AlphaService');
      expect((await cg.getNodesInFile('src/alpha.ts')).map((n) => n.id).sort()).toEqual(['a1', 'a2']);
      const hits = await cg.searchNodes('AlphaService');
      expect(hits.map((h) => h.node.name)).toContain('AlphaService');
    } finally { cg.destroy(); }
  });

  it('per-request hygiene: the remote ops expose beginRequest and it drops the search memo (PostgreSQL attach)', async () => {
    const cg = await CodeGraph.openAttachedFromConfig(cfg, path.join(os.tmpdir(), 'spannercg-pg-attach2'));
    try {
      expect(cg.isRemoteServing()).toBe(true);
      const ops = cg.getRemoteGraphOps() as unknown as { beginRequest?: () => void; searchMemo?: Map<string, unknown> };
      expect(typeof ops.beginRequest).toBe('function'); // tools.ts calls it with ?. — a missing method would silently skip the reset
      await cg.searchNodes('BetaController');
      expect(ops.searchMemo!.size).toBeGreaterThan(0);
      ops.beginRequest!();
      expect(ops.searchMemo!.size).toBe(0);
      // every traversal op is present, so BatchingStore.gqlCall never rejects on this engine
      for (const op of ['gqlFlowWitnesses', 'gqlFlowWitnessesMulti', 'gqlNeighborhoodIds', 'gqlNeighborhoodIdsMulti', 'gqlDirectedClosureIds',
        'gqlSupertypeImplCounts', 'gqlImplementerCounts', 'gqlSynthEdges', 'gqlHeuristicTouchIds']) {
        expect(typeof (ops as unknown as Record<string, unknown>)[op], op).toBe('function');
      }
    } finally { cg.destroy(); }
  });

  it('openAttachedFromConfig on a schema with no graph fails with a PostgreSQL-specific message', async () => {
    const empty = await PostgresStore.create({ ...cfg, schema: uniqueSchema('cgn') }, { password });
    try {
      await expect(CodeGraph.openAttachedFromConfig({ ...cfg, schema: empty.schema }, os.tmpdir()))
        .rejects.toThrow(/PostgreSQL graph schema .* has no SpannerCG graph yet/);
    } finally { await empty.dropGraph().catch(() => undefined); await empty.close(); }
  });

  it('resolveAttachBackend: env pin (SPANNERCG_PG_SCHEMA) and registry lookup both yield a PostgreSQL config', async () => {
    clearAttachCaches();
    const env = { SPANNERCG_PG_URL: PG_TEST_URL!, SPANNERCG_PG_REGISTRY_SCHEMA: target.profile.registrySchema } as NodeJS.ProcessEnv;
    const pinned = await resolveAttachBackend('/nonexistent', { env: { ...env, SPANNERCG_PG_SCHEMA: schema } });
    expect(pinned.ok && pinned.source === 'env' && isPostgresBackendConfig(pinned.cfg) && pinned.cfg.schema === schema).toBe(true);

    const reg = await PostgresRegistryStore.openOrCreate(target.profile, { password });
    await reg.ensureRepo('pg-wiring-repo', { graphDatabase: schema });
    await reg.close();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-root-'));
    tmpRoots.push(root);
    fs.writeFileSync(path.join(root, 'spannercg.json'), JSON.stringify({ repoId: 'pg-wiring-repo' }));
    clearAttachCaches();
    const res = await resolveAttachBackend(root, { env });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.source).toBe('registry');
      expect(isPostgresBackendConfig(res.cfg) && res.cfg.schema).toBe(schema);
    }
    // not registered / no identity / no coordinates are typed, not thrown
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pg-root-'));
    tmpRoots.push(other);
    fs.writeFileSync(path.join(other, 'spannercg.json'), JSON.stringify({ repoId: 'nobody-home' }));
    clearAttachCaches();
    expect(await resolveAttachBackend(other, { env })).toMatchObject({ ok: false, reason: 'repo-not-registered' });
    clearAttachCaches();
    expect(await resolveAttachBackend(other, { env: { SPANNERCG_BACKEND: 'postgres' } as NodeJS.ProcessEnv }))
      .toMatchObject({ ok: false, reason: 'no-coords' });
    clearAttachCaches();
  });

  it('a Spanner-style environment is untouched: no PostgreSQL selection without a PG variable', () => {
    expect(resolveRouterRegistry({} as NodeJS.ProcessEnv)).toBeNull();
    const r = resolveRouterRegistry({ SPANNERCG_PG_URL: PG_TEST_URL! } as NodeJS.ProcessEnv);
    expect(r && 'engine' in r && r.engine).toBe('postgres');
  });

  it('RepoRouter over PostgreSQL: lists, resolves and opens a repo read-only', async () => {
    const reg = await PostgresRegistryStore.openOrCreate(target.profile, { password });
    await reg.ensureRepo('pg-wiring-repo', { graphDatabase: schema });
    await reg.close();
    const router = new RepoRouter({ engine: 'postgres', conn: target.profile, ...(password !== undefined ? { password } : {}) });
    try {
      expect(router.instanceLabel).toMatch(/^postgres @ /);
      const repos = await router.listRepos(true);
      expect(repos.map((r) => r.repoId)).toContain('pg-wiring-repo');
      const res = await router.resolve('pg-wiring-repo');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const cg = await router.open(res.repo);
      expect((await cg.getNode('b1'))?.name).toBe('BetaController');
    } finally { router.close?.(); }
  });

  it('preflight: ok on a good target; typed errors for a wrong password and a missing database', async () => {
    const ok = await preflightPostgres(target.profile, schema, { password });
    expect(ok).toMatchObject({ checked: true, ok: true, schemaExists: true, hasGraph: true });
    expect(Number(ok.serverVersion?.split('.')[0])).toBeGreaterThanOrEqual(15);
    const fresh = await preflightPostgres(target.profile, uniqueSchema('absent'), { password });
    expect(fresh).toMatchObject({ ok: true, schemaExists: false, hasGraph: false });
    if (password !== undefined) {
      const bad = await preflightPostgres(target.profile, schema, { password: password + 'x' });
      expect(bad.ok).toBe(false);
      expect(bad.error).toMatch(/rejected the login/);
    }
    const nodb = await preflightPostgres({ ...target.profile, database: 'no_such_db_zz' }, schema, { password });
    expect(nodb.ok).toBe(false);
    expect(nodb.error).toMatch(/does not exist/);
  });

  it('drop-repo handle: graphOpener drops a PostgreSQL graph schema; dropping it again is a no-op', async () => {
    const s = uniqueSchema('cgd');
    const w = await PostgresStore.create({ ...cfg, schema: s }, { password });
    await w.close();
    const open = graphOpener(cfg);
    const h: DropGraphHandle = await open(s);
    await (h.dropGraph as () => Promise<void>)();
    await h.close();
    expect((await preflightPostgres(target.profile, s, { password })).schemaExists).toBe(false);
    const again = await open(s);
    await expect(again.dropGraph!()).resolves.toBeUndefined(); // already gone: a no-op, not an error
    await again.close().catch(() => undefined);
  });
});
