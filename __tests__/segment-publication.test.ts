/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { SpannerStore } from '../src/db/spanner-store';
import { readBodies } from '../src/db/spanner-push';
import { executeDropRepo } from '../src/registry/drop-repo';
import { JobLedger, newJobId } from '../src/registry/job-ledger';
import { RegistryStore } from '../src/registry/registry-store';

it('rejects excessive source bytes before loading Git blobs', () => {
  const preload = vi.fn();
  const files = new Map([['a', {size: 12}], ['b', {size: 9}]]) as Parameters<typeof readBodies>[2];
  const git = {preload} as unknown as Parameters<typeof readBodies>[3];
  expect(() => readBodies('.', ['a', 'b'], files, git, 20)).toThrow(/expansion budget/);
  expect(preload).not.toHaveBeenCalled();
});

it('drops resurrected segment storage even without row nodes or a writer fence', async () => {
  const dropDatabase = vi.fn(), close = async () => {};
  const gone = {dropDatabase, close, getMetadata: async () => { throw Object.assign(Error('gone'), {code: 5}); }};
  const probe = {dropDatabase, close, getMetadata: async () => null, getNodeAndEdgeCount: async () => ({nodes: 0}),
    hasStoredSegments: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)};
  await executeDropRepo({
    plan: {repoId: 'org/a', graphDatabase: 'example', repoRowExists: false, headSha: null, liveWriter: null,
      counts: {files: 0, defs: 0, refs: 0, jobs: 0}},
    reg: {} as RegistryStore, unbindRoot: null,
    openGraph: async () => gone as unknown as SpannerStore,
    createGraph: async () => probe as unknown as SpannerStore,
  });
  expect(dropDatabase).toHaveBeenCalledTimes(2);
  expect(probe.hasStoredSegments).toHaveBeenCalledTimes(2);
});

it('rejects an unupgraded catalog or a committed row graph before taking a segment lease', async () => {
  const rollback = vi.fn();
  for (const repo of [{ head_sha: null }, { head_sha: 'abc', segment_root: null }]) {
    const txn = { run: async () => [[repo]], rollback };
    const ledger = new JobLedger({
      runTransaction: (f: (t: typeof txn) => Promise<void>) => f(txn),
    } as unknown as RegistryStore);
    await expect(ledger.claim({repoId: 'org/a', jobId: newJobId(), kind: 'index',
      targetSha: 'new', segments: true, artifactCarried: false})).rejects.toThrow(/segment format/);
  }
  expect(rollback).toHaveBeenCalledTimes(2);
});

const local = /^127\.0\.0\.1:\d+$/.test(process.env.SPANNER_EMULATOR_HOST ?? '');
it.runIf(local && !!process.env.SPANNERCG_SPANNER_TEST_INSTANCE).each([1,2,3])('v%s pins committed segments across moves, takeover, failure and retry', async version => {
  const { CodeGraph, openSegmentSnapshot, createSegmentEdgeReader } = await import('../src');
  const cfg = { backend: 'cloud' as const, instance: process.env.SPANNERCG_SPANNER_TEST_INSTANCE!,
    gcpProjectId: process.env.SPANNERCG_SPANNER_TEST_PROJECT };
  const id = 'p' + version + Date.now().toString(36), repoId = 'org/segments', path = 'a.ts';
  const graphCfg = { ...cfg, database: 'shared:pool-' + id, repoId };
  const regCfg = { ...cfg, database: 'catalog-' + id };
  const graph = await SpannerStore.create(graphCfg), registry = await RegistryStore.create(regCfg);
  const root = mkdtempSync(join(tmpdir(), 'cg-segments-'));
  const git = (...args: string[]) => execFileSync('git',
    ['-C', root, '-c', 'user.name=test', '-c', 'user.email=t@example.org', ...args], { encoding: 'utf8' }).trim();
  const commit = (source: string) => {
    writeFileSync(join(root, path), source);
    git('add', '*.ts');
    git('commit', '-qm', 'edit');
    return git('rev-parse', 'HEAD');
  };
  const open = () => openSegmentSnapshot(graphCfg, regCfg);
  type Snapshot = Awaited<ReturnType<typeof open>>;
  const body = async (snapshot: Snapshot) => (await snapshot.getFileContents([path])).get(path);
  const readers: Snapshot[] = [];
  const pin = async () => {
    const reader = await open();
    readers.push(reader);
    return reader;
  };
  // Decode the persisted manifest independently of the snapshot reader.
  const read = async (digest: string) => {
    const payload = (await graph.readSegments([digest])).get(digest)!;
    expect(createHash('sha256').update(payload).digest('hex')).toBe(digest);
    return payload;
  };
  const manifest = async () => {
    const digest = (await registry.getSegmentHead(repoId))!.segment_root!, payload = await read(digest);
    const decoded = JSON.parse(inflateRawSync(Buffer.from(payload, 'base64')).toString());
    return { digest, payload, files: new Map<string, {graph: string; sites: string; body: string}>(
      decoded.files.map((f: {path: string}) => [f.path, f])) };
  };
  let writer: ReturnType<typeof CodeGraph.initSync> | undefined;
  try {
    vi.stubEnv('SPANNERCG_FRAGMENTS', version >= 2 ? '1' : '0');
    vi.stubEnv('SPANNERCG_COLUMNS', version === 3 ? '1' : '0');
    vi.stubEnv('SPANNERCG_SPANNER_BACKEND', cfg.backend);
    vi.stubEnv('SPANNERCG_SPANNER_INSTANCE', cfg.instance);
    vi.stubEnv('SPANNERCG_SPANNER_PROJECT', cfg.gcpProjectId);
    vi.stubEnv('SPANNERCG_SPANNER_DATABASE', graphCfg.database);
    vi.stubEnv('SPANNERCG_REGISTRY_DATABASE', regCfg.database);
    vi.stubEnv('SPANNERCG_REGISTRY_REPO_ID', repoId);
    vi.stubEnv('SPANNERCG_STABLE_IDS', '1');
    vi.stubEnv('SPANNERCG_POSITION_MAPS', '1');
    git('init', '-q');
    writeFileSync(join(root, 'b.ts'), 'export const untouched = 5;\n');
    const source = 'export function one() { return 1; }\nexport function two() { return one(); }\n';
    const first = commit(source);
    writer = CodeGraph.initSync(root);
    const push = (storeSource = true) => writer!.pushToSpanner({ storeSource, segments: true });
    expect((await writer.indexAll({ git: { revision: first } })).success).toBe(true);
    await push();
    const old = await pin(), initial = await manifest();
    const [caller] = await old.getNodesByName('two');
    expect(caller!.startLine).toBe(2);
    const readEdges = createSegmentEdgeReader(graphCfg, regCfg);
    const pinned = await readEdges();
    expect(pinned.root).toBe(initial.digest);
    expect(await pinned.getOutgoingEdges(caller!.id)).toEqual(await old.getOutgoingEdges(caller!.id));
    // A pointer keyed by SHA alone would expose the staged policy change.
    const commitPoint = JobLedger.prototype.commitPoint;
    const publish = vi.spyOn(JobLedger.prototype, 'commitPoint').mockRejectedValueOnce(Error('lost registry commit'));
    await expect(push(false)).rejects.toThrow('lost registry commit');
    expect((await manifest()).digest).toBe(initial.digest);
    expect(await body(await pin())).toBe(source);
    await push(false);
    expect(await body(await pin())).toBeUndefined();
    const changedPolicy = await readEdges();
    expect(changedPolicy.sha).toBe(first);
    expect(changedPolicy.root).not.toBe(pinned.root);
    expect(await body(old)).toBe(source);
    await push();
    expect(await push()).toMatchObject({filesPushed: 0, segments: {inserted: 1}});
    const retry = await manifest();
    expect(retry.files).toEqual(initial.files);
    const receipts = await registry.getRegistryFiles(repoId);
    const moved = '\n\n' + source, second = commit(moved);
    await writer.sync({ git: { revision: second } });

    // The graph has staged the new manifest but a competing writer wins the registry.
    publish.mockImplementationOnce(async function(this: JobLedger, ...args) {
      const ledger = new JobLedger(registry, 0);
      const takeover = await ledger.claim({repoId, jobId: newJobId(), kind: 'index', targetSha: second,
        artifactCarried: false, segments: true});
      if (!takeover.claimed) throw Error(takeover.reason);
      try { return await commitPoint.call(this, ...args); }
      finally { await ledger.fail(takeover.handle, {stage: 'PUSH_GRAPH', message: 'test takeover'}); }
    });
    await expect(push()).rejects.toThrow(/fenced/);
    expect((await manifest()).digest).toBe(retry.digest);
    expect((await readEdges()).root).toBe(retry.digest);
    expect(await registry.getRegistryFiles(repoId)).toEqual(receipts);
    expect((await (await pin()).getNodeById(caller!.id))?.startLine).toBe(2);
    await push();
    const next = await manifest(), current = await pin();
    expect(await registry.getRepo(repoId)).toMatchObject({head_sha: second, active_job_id: null});
    expect((await registry.getRegistryFiles(repoId)).get(path)).not.toBe(receipts.get(path));
    expect(next.files.get('b.ts')).toEqual(initial.files.get('b.ts'));
    const before = initial.files.get(path)!, after = next.files.get(path)!;
    const keys = after.graph.split(/[/:]/);
    expect(keys).toHaveLength(version >= 2 ? 3 : 1);
    for (const key of keys) expect(key).toMatch(/^[a-f0-9]{64}$/);
    const primary = keys[0]!;
    expect(after.graph).toBe(before.graph);
    expect(after.sites).not.toBe(before.sites);
    expect(after.body).not.toBe(before.body);
    for (const [reader, text, line] of [[old, source, 2], [current, moved, 4]] as const) {
      expect(await body(reader)).toBe(text);
      expect((await reader.getNodeById(caller!.id))?.startLine).toBe(line);
      expect(await reader.getOutgoingEdges(caller!.id, ['calls'])).toContainEqual(expect.objectContaining({line}));
    }
    const relocated = await readEdges();
    expect(relocated.sha).toBe(second);
    expect(await relocated.getOutgoingEdges(caller!.id, ['calls'])).toEqual(await current.getOutgoingEdges(caller!.id, ['calls']));
    expect(await pinned.getOutgoingEdges(caller!.id, ['calls'])).toEqual(await old.getOutgoingEdges(caller!.id, ['calls']));
    // An intact object under a sibling repo cannot rescue a missing or corrupt local one.
    const segments = graph['db'].table('pool_graph_segments');
    const original = await read(primary);
    await segments.insert({repo_id: repoId + '-other', digest: primary, payload: original});
    await segments.update({repo_id: repoId, digest: primary, payload: next.payload});
    await expect(createSegmentEdgeReader(graphCfg, regCfg)()).rejects.toThrow(/digest/i);
    await expect(open()).rejects.toThrow(/digest|integrity|corrupt/i);
    await expect(push()).rejects.toThrow(/corrupt graph segment/i);
    expect((await manifest()).digest).toBe(next.digest);
    // Restore the corrupted object and checkpoint before testing a missing shared row.
    await segments.update({repo_id: repoId, digest: primary, payload: original});
    await push();
    const intact = await manifest();
    await graph['db'].runTransactionAsync(async txn => {
      txn.deleteRows('pool_graph_segments', [[repoId, primary]]);
      await txn.commit();
    });
    await expect(createSegmentEdgeReader(graphCfg, regCfg)()).rejects.toThrow(/missing/i);
    await expect(open()).rejects.toThrow(/missing|incomplete/i);
    await expect(push()).rejects.toThrow(/missing shared graph segment/i);
    expect((await manifest()).digest).toBe(intact.digest);
    // The rotated checkpoint now requires reconstruction from the local graph.
    await push();
    expect(await body(await pin())).toBe(moved);
    const restored = await manifest();
    await expect(writer.pushToSpanner({ storeSource: true })).rejects.toThrow(/segment/i);
    expect((await manifest()).digest).toBe(restored.digest);

    // Retiring this experimental scope must leave the sibling intact.
    expect(await graph.hasStoredSegments()).toBe(true);
    await graph.purgeSharedGraph(repoId);
    expect(await graph.hasStoredSegments()).toBe(false);
    expect((await graph.readSegments([primary, initial.digest, restored.digest])).size).toBe(0);
    const sibling = SpannerStore.open({...graphCfg, repoId: repoId + '-other'});
    try {
      expect((await sibling.readSegments([primary])).get(primary)).toBe(original);
    } finally { await sibling.close(); }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const reader of readers) reader.close();
    writer?.close();
    await Promise.all([graph.close(), registry.close()]);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
