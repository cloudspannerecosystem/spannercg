/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { SpannerStore } from '../src/db/spanner-store';
import { RegistryStore } from '../src/registry/registry-store';
import { compareEdgesCanonical } from '../src/db/driver';

it('orders file IDs with supplementary characters in SQLite byte order', () => {
  const ids = ['file:\u{10000}.ts', 'file:\uF900.ts', 'file:a.ts'];
  const edges = ids.map(source => ({source, target:'service', kind:'calls'}));
  edges.sort((a,b) => compareEdgesCanonical(a,b,'source'));
  expect(edges.map(e => e.source)).toEqual([ids[2], ids[1], ids[0]]);
});

const local = /^127\.0\.0\.1:\d+$/.test(process.env.SPANNER_EMULATOR_HOST ?? '');
it.runIf(local && !!process.env.SPANNERCG_SPANNER_TEST_INSTANCE).each([1,2,3])('v%s reuses only unchanged owners and pins lazy reads to the committed root', async version => {
  const fragments = version >= 2 ? '1' : '0';
  const { CodeGraph, openDemandSnapshot, openSegmentSnapshot } = await import('../src');
  const cfg = { backend: 'cloud' as const, instance: process.env.SPANNERCG_SPANNER_TEST_INSTANCE!,
    gcpProjectId: process.env.SPANNERCG_SPANNER_TEST_PROJECT };
  const id = 'd' + version + Date.now().toString(36), repoId = 'org/demand';
  const graphCfg = { ...cfg, database: 'shared:pool-' + id, repoId };
  const regCfg = { ...cfg, database: 'catalog-' + id };
  const graph = await SpannerStore.create(graphCfg), registry = await RegistryStore.create(regCfg);
  const root = mkdtempSync(join(tmpdir(), 'cg-demand-'));
  const git = (...args: string[]) => execFileSync('git',
    ['-C', root, '-c', 'user.name=test', '-c', 'user.email=t@example.org', ...args], {encoding:'utf8'}).trim();
  const commit = (text: string) => {
    writeFileSync(join(root, 'client.ts'), text);
    git('add', '*.ts');
    git('commit', '-qm', 'edit');
    return git('rev-parse', 'HEAD');
  };
  const readers: {close(): void | Promise<void>}[] = [];
  const keep = <T extends typeof readers[number]>(reader: T) => { readers.push(reader); return reader; };
  const open = (sha: string) => openDemandSnapshot(graphCfg, regCfg, sha);
  const full = () => openSegmentSnapshot(graphCfg, regCfg);
  try {
    vi.stubEnv('SPANNERCG_FRAGMENTS', fragments);
    vi.stubEnv('SPANNERCG_COLUMNS', version === 3 ? '1' : '0');
    vi.stubEnv('SPANNERCG_BLOCK_CACHE', version === 3 ? '1' : '0');
    vi.stubEnv('SPANNERCG_SPANNER_BACKEND', cfg.backend);
    vi.stubEnv('SPANNERCG_SPANNER_INSTANCE', cfg.instance);
    vi.stubEnv('SPANNERCG_SPANNER_PROJECT', cfg.gcpProjectId);
    vi.stubEnv('SPANNERCG_SPANNER_DATABASE', graphCfg.database);
    vi.stubEnv('SPANNERCG_REGISTRY_DATABASE', regCfg.database);
    vi.stubEnv('SPANNERCG_REGISTRY_REPO_ID', repoId);
    vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
    vi.stubEnv('SPANNERCG_POSITION_MAPS', '1');
    vi.stubEnv('SPANNERCG_DEMAND', '1');
    git('init', '-q');
    writeFileSync(join(root, 'lib.ts'), [
      'export function service() { return 1; }',
      'export function localCall(){ return service(); }',
      'export function other(){ return 2; }',
    ].join('\n'));
    const source = 'import {service} from "./lib";\nexport function invoke(){ return service()+service(); }\n';
    const first = commit(source), writer = keep(CodeGraph.initSync(root));
    const push = () => writer.pushToSpanner({storeSource:true, segments:true});
    expect((await writer.indexAll({git:{revision:first}})).success).toBe(true);
    await push();
    const old = keep(await open(first)), initial = keep(await full());
    const target = (await initial.getNodesByName('service')).find(n => n.kind === 'function')!.id;
    const caller = (await initial.getNodesByName('invoke'))[0]!.id;
    const other = (await initial.getNodesByName('other'))[0]!.id;
    const original = await initial.getIncomingEdges(target, ['calls']);
    expect(original).toHaveLength(3);
    expect(old.stats.loaded).toBe(0);
    const expected = await initial.getOutgoingEdges(caller);
    const rootKey = (await registry.getSegmentHead(repoId))!.segment_root!;
    const packed = (await graph.readSegments([rootKey])).get(rootKey)!;
    const manifest = JSON.parse(inflateRawSync(Buffer.from(packed, 'base64')).toString());
    expect(manifest.v).toBe(version);
    const client = manifest.files.find((f: {path: string}) => f.path === 'client.ts');
    const reads = vi.spyOn(SpannerStore.prototype, 'readSegments');
    expect(await Promise.all([old.getOutgoingEdges(caller), old.getOutgoingEdges(caller)])).toEqual([expected, expected]);
    expect(old.stats.loaded).toBe(1);
    const expectedKeys = fragments === '1'
      ? [...client.graph.split('/').slice(0,2), client.sites.split('/')[1]]
      : [client.graph, client.sites];
    expect(reads.mock.calls).toEqual([[[...new Set(expectedKeys)]]]);
    const returned = await old.getOutgoingEdges(caller);
    returned[0]!.line = 777;
    expect(await old.getOutgoingEdges(caller)).toEqual(expected);
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockRestore();
    expect(await old.getIncomingEdges(target, ['calls'])).toEqual(original);
    expect(await old.getOutgoingEdges(caller, ['calls'], 'scip')).toEqual([]);
    expect(await old.getIncomingEdges('missing')).toEqual([]);
    if (version === 3) {
      const second = keep(await open(first));
      expect(await second.getOutgoingEdges(caller)).toEqual(expected);
      expect(second.stats.cached).toBe(1);
      const isolated = keep(await openDemandSnapshot({...graphCfg}, regCfg, first));
      expect(await isolated.getOutgoingEdges(caller)).toEqual(expected);
      expect(isolated.stats.cached).toBe(0);
    }

    const moved = commit('\n\n' + source);
    await writer.sync({git:{revision:moved}});
    await push();
    await expect(open(first)).rejects.toThrow(/revision/);
    const next = keep(await old.next(moved)), shifted = keep(await full());
    expect(next.sha).toBe(moved);
    expect(await next.getIncomingEdges(target)).toEqual(await shifted.getIncomingEdges(target));
    expect((await next.getOutgoingEdges(caller, ['calls'])).map(e => e.line)).toEqual([4, 4]);
    expect(next.stats.reused).toBeGreaterThan(0);

    // A previously unknown caller appears in an owner without an endpoint hint.
    expect(await next.getIncomingEdges(other, ['calls'])).toEqual([]);
    vi.stubEnv('SPANNERCG_DEMAND', '0');
    const third = commit('import {service,other} from "./lib";\nexport function replacement(){ return service()+other(); }\n');
    await writer.sync({git:{revision:third}});
    await push();
    const latest = keep(await next.next(third)), fresh = keep(await open(third)), current = keep(await full());
    const replacement = (await current.getNodesByName('replacement'))[0]!.id;
    for (const reader of [latest, fresh]) {
      expect(await reader.getOutgoingEdges(caller)).toEqual([]);
      expect(await reader.getIncomingEdges(other, ['calls'])).toMatchObject([{source:replacement, line:2}]);
      expect(await reader.getIncomingEdges(target)).toEqual(await current.getIncomingEdges(target));
      expect(await reader.getOutgoingEdges(replacement)).toEqual(await current.getOutgoingEdges(replacement));
    }
    expect(await old.getIncomingEdges(target, ['calls'])).toEqual(original);
    const fallback = keep(await old.materialize());
    expect((await fallback.getFileContents(['client.ts'])).get('client.ts')).toBe(source);
    expect(await fallback.getIncomingEdges(target)).toEqual(await initial.getIncomingEdges(target));

    // Corrupt the actual published owner. A fresh lookup must reject the bytes.
    const key = (await registry.getSegmentHead(repoId))!.segment_root!;
    const payload = (await graph.readSegments([key])).get(key)!;
    const files = JSON.parse(inflateRawSync(Buffer.from(payload,'base64')).toString()).files;
    const sites = files.find((f: {path: string}) => f.path === 'client.ts').sites;
    const digest = fragments === '1' ? sites.split('/')[1] : sites;
    await graph['db'].table('pool_graph_segments').update({repo_id:repoId, digest, payload});
    const broken = keep(await open(third));
    await expect(broken.getOutgoingEdges(replacement)).rejects.toThrow(/digest|corrupt|integrity/i);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const reader of readers.reverse()) await reader.close();
    await Promise.all([graph.close(), registry.close()]);
    rmSync(root, {recursive:true, force:true});
  }
}, 60_000);
