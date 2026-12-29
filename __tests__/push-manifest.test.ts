/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginPushManifest, checkpointJob } from '../src/db/push-manifest';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { clearPublishedDirtySet, computeFingerprint, computePushDiff, extractorVersion, publishPushMetadata, pushGraphToSpanner } from '../src/db/spanner-push';
import type { SpannerStore } from '../src/db/spanner-store';
import { prepareRegistryPush, pushRegistry } from '../src/registry/registry-push';
import { JobLedger } from '../src/registry/job-ledger';
import type { RegistryStore } from '../src/registry/registry-store';

const target = 'writer';
const next = { target, jobId: 'two', priorJob: 'one', epoch: 2, priorSha: 'a', targetSha: 'b' };
const third = { target, jobId: 'three', priorJob: 'two', epoch: 3, priorSha: 'b', targetSha: 'c' };
let db: SqliteDatabase;
let queries: QueryBuilder;

beforeEach(() => {
  db = createDatabase(':memory:').db;
  db.exec(readFileSync('src/db/schema.sql', 'utf8'));
  queries = new QueryBuilder(db);
  const put = db.prepare("INSERT INTO files(path,content_hash,language,size,modified_at,indexed_at) VALUES(?, 'h', 'typescript', 1, 1, 1)");
  for (const path of ['old', 'deleted', 'changed', 'scip', 'dirty', 'untouched']) put.run(path);
  const first = beginPushManifest(db, { target, jobId: 'one', epoch: 1, priorSha: null, priorJob: null, targetSha: 'a' });
  expect(first.paths).toBeUndefined();
  first.commit!();
});
afterEach(() => db.close());

it('agrees with a full reconcile, including a rename, deletion, dirty owner and SCIP-only change', async () => {
  const files = queries.getAllFiles().map((f) => ({ ...f, extractorVersion: extractorVersion() }));
  const graph = {
    getAllFiles: vi.fn(async () => files),
    getFilesByPaths: vi.fn(async (paths: string[]) => new Map(files.filter(f => paths.includes(f.path)).map(f => [f.path, f]))),
  };
  db.exec(`
    UPDATE files SET path='new' WHERE path='old';
    DELETE FROM files WHERE path='deleted';
    UPDATE files SET content_hash='h2' WHERE path='changed';
    UPDATE files SET scip_doc_hash='s' WHERE path='scip';
    UPDATE files SET scip_doc_hash=NULL WHERE path='untouched';
  `);
  queries.setMetadata('push_dirty_files', '["dirty"]');
  expect(checkpointJob(db)).toBe('one');
  const { paths } = beginPushManifest(db, next);
  expect(checkpointJob(db)).toBeNull(); // A rotated but uncommitted journal cannot authorize a plan.
  const localScan = vi.spyOn(queries, 'getAllFiles');
  const diff = await computePushDiff(db, queries, graph as unknown as SpannerStore, paths);
  expect(diff.paths).toEqual(['changed', 'deleted', 'dirty', 'new', 'old', 'scip']);
  expect(localScan).not.toHaveBeenCalled();
  expect(graph.getAllFiles).not.toHaveBeenCalled();
  expect(graph.getFilesByPaths).toHaveBeenCalledWith(diff.paths);
  const full = await computePushDiff(db, queries, graph as unknown as SpannerStore);
  expect(diff.allChanged).toEqual(full.allChanged);
  expect(diff.removed).toEqual(full.removed);
  expect(diff.unchanged).toBe(full.unchanged);
  expect(diff.unchanged).toBe(1);

  // Registry already converged on new and changed. Only the SCIP file and
  // the two tombstones should ship. A dirty graph owner is receipt-clean.
  const receipts = new Map(files.map(f => [f.path, computeFingerprint('h', diff.version, undefined)]));
  receipts.set('new', receipts.get('old')!);
  receipts.set('changed', computeFingerprint('h2', diff.version, undefined));
  const store = {
    ensureRepo: vi.fn(), getRegistryFiles: vi.fn(async () => receipts),
    getExistingSymbolKeys: vi.fn(), pushFileBundles: vi.fn(),
  };
  const result = await pushRegistry({ raw: db, queries, store: store as unknown as RegistryStore, repoId: 'r', graphDatabase: 'g', diff });
  expect(store.ensureRepo).not.toHaveBeenCalled();
  expect(store.getRegistryFiles).toHaveBeenCalledWith('r', diff.paths);
  expect(store.getExistingSymbolKeys).toHaveBeenCalledWith('r', ['scip', 'deleted', 'old']);
  expect(result).toMatchObject({ filesPushed: 1, filesRemoved: 2, unchanged: 4 });

  clearPublishedDirtySet(db, diff);
  expect(queries.getMetadata('push_dirty_files')).toEqual('[]');
  queries.setMetadata('push_dirty_files', '["dirty","untouched"]');
  clearPublishedDirtySet(db, diff);
  expect(queries.getMetadata('push_dirty_files')).toEqual('["dirty","untouched"]');
  // A later rebind may dirty exactly the same owner again.
  db.prepare("UPDATE project_metadata SET value=?, updated_at=? WHERE key='push_dirty_files'")
    .run('["dirty"]', diff.dirtySnapshot!.updated_at + 1);
  clearPublishedDirtySet(db, diff);
  expect(queries.getMetadata('push_dirty_files')).toEqual('["dirty"]');
});

it('replays owners when a corrupt dirty queue cannot identify edge-only changes', async () => {
  queries.setMetadata('push_dirty_files', '{');
  const files = queries.getAllFiles().map((f) => ({ ...f, extractorVersion: extractorVersion() }));
  const graph = { getAllFiles: async () => files } as unknown as SpannerStore;
  const diff = await computePushDiff(db, queries, graph, []);
  expect(diff.paths).toBeUndefined();
  expect(diff.allChanged).toEqual(files.map(f => f.path));
  clearPublishedDirtySet(db, diff);
  expect(queries.getMetadata('push_dirty_files')).toBe('[]');
});

it('preserves writes made during publication and deduplicates repeated edits', () => {
  const job = beginPushManifest(db, next);
  expect(job.paths).toEqual([]);
  db.exec("UPDATE files SET content_hash='b' WHERE path='changed'; UPDATE files SET content_hash='c' WHERE path='changed'");
  job.commit!();
  expect(beginPushManifest(db, third).paths).toEqual(['changed']);
});

it.each([
  { priorJob: null }, { priorJob: 'other' }, { epoch: 3 }, { priorSha: 'x' }, { targetSha: null },
  { target: 'other' },
])('falls back after a discontinuity %j', (change) => {
  expect(beginPushManifest(db, { ...next, ...change }).paths).toBeUndefined();
});

it('recovers from a lost trigger and rejects a late checkpoint from a failed predecessor', () => {
  db.exec('DROP TRIGGER push_update');
  const abandoned = beginPushManifest(db, next);
  expect(abandoned.paths).toBeUndefined();
  const successor = beginPushManifest(db, third);
  expect(successor.paths).toBeUndefined();
  successor.commit!();
  abandoned.commit!();
  expect(beginPushManifest(db, { ...third, priorJob: 'three', epoch: 4, priorSha: 'c', jobId: 'four' }).paths).toEqual([]);
});

it('falls back for an oversized delta', () => {
  db.exec(`WITH RECURSIVE paths(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM paths WHERE i<1001)
    INSERT INTO files(path,content_hash,language,size,modified_at,indexed_at)
    SELECT i,'h','typescript',1,1,1 FROM paths`);
  expect(beginPushManifest(db, next).paths).toBeUndefined();
});

it('never writes metadata directly on a claimed no-op and rejects local fence keys', async () => {
  queries.setMetadata('writer_epoch:r', '99');
  queries.setMetadata('push_manifest_job', 'forged');
  queries.setMetadata('schema_version', '0');
  const pendingMetadata: Record<string, string> = {};
  const store = { getFilesByPaths: async () => new Map(), setMetadata: vi.fn() } as unknown as SpannerStore;
  const diff = await computePushDiff(db, queries, store, []);
  const result = await pushGraphToSpanner({ raw: db, queries, store, diff, projectRoot: '/nope', pendingMetadata });
  expect(result).toMatchObject({ filesPushed: 0, filesDeleted: 0, unchanged: 6 });
  expect(store.setMetadata).not.toHaveBeenCalled();
  expect(pendingMetadata).not.toHaveProperty('writer_epoch:r');
  expect(pendingMetadata).not.toHaveProperty('push_manifest_job');
  expect(pendingMetadata.schema_version).toEqual('1');
});

it('checks the fence even when a removal is the only write', async () => {
  const remote = queries.getFileByPath('deleted')!;
  db.exec("DELETE FROM files WHERE path='deleted'");
  const store = {
    getFilesByPaths: async () => new Map([['deleted', remote]]), deleteFiles: vi.fn(),
  } as unknown as SpannerStore;
  const diff = await computePushDiff(db, queries, store, beginPushManifest(db, next).paths);
  const beforeDelete = async () => { throw new Error('fenced'); };
  await expect(pushGraphToSpanner({
    raw: db, queries, store, diff, projectRoot: '/nope', pendingMetadata: {}, beforeDelete,
  })).rejects.toThrow('fenced');
  expect(store.deleteFiles).not.toHaveBeenCalled();
});

it('publishes a single fenced stamp and never promotes an oversized stamp after losing the fence', async () => {
  const write = vi.fn(async (_rows: Record<string, string>, guard: { key: string; expect: (v: string | null) => boolean }) => {
    expect(guard.key).toBe('epoch');
    expect(guard.expect('2')).toBe(false);
    return guard.expect('1');
  });
  const store = { stampMetadataAtomic: write } as unknown as SpannerStore;
  const small = { indexed_at: 'now', agg_graph_stats: '{}' };
  write.mockResolvedValueOnce(false);
  expect(await publishPushMetadata(store, small, 'job', 'epoch', 1)).toBe(false);
  expect(write).toHaveBeenCalledTimes(1);
  write.mockClear();
  expect(await publishPushMetadata(store, small, 'job', 'epoch', 1)).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]![0]).toEqual({ ...small, push_manifest_job: 'job' });
  write.mockClear();
  const large = { indexed_at: 'now', agg_file_order: 'λ'.repeat(2 * 1024 * 1024) };
  write.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await publishPushMetadata(store, large, 'job', 'epoch', 1)).toBe(false);
  expect(write.mock.calls.map(([row]) => Object.keys(row))).toEqual([['indexed_at'], ['agg_file_order']]);
  write.mockClear();
  write.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('oversized advisory value'));
  expect(await publishPushMetadata(store, large, 'job', 'epoch', 1)).toBe(true);
  expect(write.mock.calls.at(-1)![0]).toEqual({ push_manifest_job: 'job' });
});

it('binds both repository keys and refuses a superseded plan or heartbeat', async () => {
  const txn = {
    run: vi.fn(async (_query: { sql: string; params: object }) =>
      [[{ state: 'PENDING', epoch: 1, writer_epoch: 2 }]]),
    rollback: vi.fn(), commit: vi.fn(), update: vi.fn(), upsert: vi.fn(),
  };
  const ledger = new JobLedger({
    runTransaction: (fn: (t: typeof txn) => Promise<boolean>) => fn(txn),
  } as unknown as RegistryStore);
  const handle = { repoId: 'org/repo', jobId: 'job', epoch: 1, ttlMs: 1000 };
  expect(await ledger.persistPlannedFiles(handle, ['a.ts'])).toBe(false);
  expect(await ledger.heartbeat(handle)).toBe(false);
  expect(txn.rollback).toHaveBeenCalledTimes(2);
  expect(txn.commit).not.toHaveBeenCalled();
  for (const [{ sql, params }] of txn.run.mock.calls) {
    expect(sql).toContain('j.repo_id = @repo');
    expect(sql).toContain('r.repo_id = @repo');
    expect(params).toEqual({ repo: handle.repoId, job: handle.jobId });
  }
});

it('keeps same-hash graph owners across an interrupted job and concurrent edits', async () => {
  db.exec(`
    INSERT INTO nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
    SELECT path,'function',path,path,path,'typescript',1,1,0,1,0 FROM files;
    INSERT INTO edges(source,target,kind,line,col) VALUES('old','changed','calls',1,1);
    INSERT INTO unresolved_refs(from_node_id,reference_name,reference_kind,line,col,file_path)
    VALUES('dirty','callee','calls',1,0,'dirty');
  `);
  beginPushManifest(db, next).commit!();
  db.exec(`
    UPDATE edges SET metadata='{"refName":"new"}';
    UPDATE unresolved_refs SET status='failed', name_tail='callee';
    UPDATE nodes SET docstring='new' WHERE id='changed';
  `);
  const firstTry = beginPushManifest(db, third);
  const owners = ['changed','dirty','old'];
  expect(firstTry.owners).toEqual(owners);
  const remote = queries.getAllFiles().map(f => ({ ...f, extractorVersion: extractorVersion() }));
  const graph = { getFilesByPaths: async () => new Map(remote.map(f => [f.path, f])) };
  const diff = await computePushDiff(db, queries, graph as unknown as SpannerStore, firstTry.paths, firstTry.owners);
  expect(diff.allChanged).toEqual(owners);

  const retry = beginPushManifest(db, { ...third, epoch: 4, jobId: 'four' });
  expect(retry.paths).toBeUndefined();
  expect(retry.owners).toEqual(owners);
  firstTry.commit!();
  db.exec("DELETE FROM nodes WHERE id='changed'"); // The surviving caller loses an incoming binding.
  retry.commit!();
  const last = beginPushManifest(db, { ...third, epoch: 5, jobId: 'five', priorJob: 'four', priorSha: 'c' });
  expect(last.owners).toEqual(['changed','old']);
  expect(last.paths).toEqual(last.owners);
});

it('cancels exact reattachments without cancelling payload changes or duplicate references', () => {
  db.exec(`
    INSERT INTO nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
    SELECT path,'function',path,path,path,'typescript',1,1,0,1,0 FROM files;
    INSERT INTO edges(source,target,kind,line,col) VALUES('old','changed','calls',1,1);
  `);
  beginPushManifest(db, next).commit!();
  db.exec(`
    DELETE FROM edges;
    INSERT INTO edges(source,target,kind,line,col) VALUES('old','changed','calls',1,1);
    INSERT INTO unresolved_refs(from_node_id,reference_name,reference_kind,line,col,file_path)
    VALUES('dirty','callee','calls',1,0,'dirty'),('dirty','callee','calls',1,0,'dirty');
    DELETE FROM unresolved_refs WHERE id=(SELECT min(id) FROM unresolved_refs);
  `);
  const attempt = beginPushManifest(db, third);
  expect(attempt.owners).toEqual(['dirty']);
  db.exec("UPDATE edges SET metadata='{}'");
  attempt.commit!();
  expect(beginPushManifest(db, {...third,epoch:4,jobId:'four'}).owners).toEqual(['old']);
});

it('upgrades the old file triggers and retains metadata edits to owners still being published', () => {
  db.exec(`
    DROP TRIGGER push_update;
    CREATE TRIGGER push_update AFTER UPDATE ON files BEGIN
      INSERT INTO push_manifest(path) VALUES(OLD.path),(NEW.path) ON CONFLICT DO NOTHING;
    END;
    INSERT INTO nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
    SELECT path,'function',path,path,path,'typescript',1,1,0,1,0 FROM files WHERE path IN ('changed','scip','deleted','old');
  `);
  const job = beginPushManifest(db, next);
  expect(job.owners).toEqual(['changed','deleted','old','scip']);
  db.exec(`
    UPDATE files SET content_hash='h2' WHERE path='changed';
    UPDATE files SET scip_doc_hash='new' WHERE path='scip';
    DELETE FROM files WHERE path='deleted';
    UPDATE files SET path='new' WHERE path='old';
  `);
  job.commit!();
  expect(beginPushManifest(db, third).paths).toEqual(['changed','deleted','new','old','scip']);
  expect(job.paths).toBeUndefined();
});

it('replays an edge change reverted during a publication that could have read its intermediate value', () => {
  db.exec(`
    INSERT INTO nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
    SELECT path,'function',path,path,path,'typescript',1,1,0,1,0 FROM files;
    INSERT INTO edges(source,target,kind,line,col) VALUES('old','changed','calls',1,1);
  `);
  const job = beginPushManifest(db, next);
  db.exec("UPDATE edges SET line=2; UPDATE edges SET line=1");
  job.commit!();
  expect(beginPushManifest(db, third).owners).toEqual(['old']);
});

it('replays same-hash owners when graph tracking was interrupted and resumes scoped updates', () => {
  db.exec('DROP TRIGGER push_net_nodes_UPDATE');
  const repair = beginPushManifest(db, next);
  expect(repair.paths).toBeUndefined();
  expect(repair.owners).toEqual(['changed','deleted','dirty','old','scip','untouched']);
  repair.commit!();
  db.exec("UPDATE files SET language='javascript' WHERE path='changed'");
  expect(beginPushManifest(db, third).owners).toEqual(['changed']);
});

it.each(['safe','dirty','mixed','receipt','positive','dangling','other','recovery'])('defers only provable structural fan-in repairs (%s)', async mode => {
  db.exec(`
    INSERT INTO nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
    SELECT path,'function',path,path,path,'typescript',1,1,0,1,0 FROM files;
  `);
  if (mode !== 'positive') db.exec("INSERT INTO edges(source,target,kind,line,col) VALUES('old','changed','calls',1,1)");
  beginPushManifest(db, next).commit!();
  const files = queries.getAllFiles().map(f => ({ ...f, extractorVersion: extractorVersion() }));
  db.exec(`
    DELETE FROM nodes WHERE id='changed';
    INSERT INTO nodes (id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
      VALUES('replacement','function','a','a','changed','typescript',1,1,0,1,0);
    INSERT INTO edges(source,target,kind,line,col,metadata) VALUES('old','replacement','calls',1,1,'{"confidence":1}');
  `);
  if (mode === 'dirty') queries.setMetadata('push_dirty_files', '["old"]');
  if (mode === 'mixed') db.exec("INSERT INTO unresolved_refs(from_node_id,reference_name,reference_kind,line,col,file_path) VALUES('old','x','calls',1,1,'old')");
  if (mode === 'receipt') files.find(f => f.path === 'old')!.contentHash = 'other';
  const m = beginPushManifest(db, { ...third, priorJob: mode === 'recovery' ? null : 'two' });
  const store = {
    getFilesByPaths: async (paths: string[]) => new Map(files.filter(f => paths.includes(f.path)).map(f => [f.path,f])), getAllFiles: async () => files,
    getNodesByIds: async () => mode === 'dangling' ? new Map() : new Map([['changed',{filePath:mode === 'other' ? 'untouched' : 'changed'}]]),
    deleteFiles: vi.fn(), storeFileBundles: vi.fn(), insertEdges: vi.fn(async () => 1),
  };
  const remote = store as unknown as SpannerStore;
  const diff = await computePushDiff(db, queries, remote, m.paths, m.owners);
  diff.fanIn = m.fanIn;
  const result = await pushGraphToSpanner({raw:db, queries, store:remote, diff, projectRoot:'/none', pendingMetadata:{}, storeSource:false});
  expect(result.filesPushed).toBe(mode === 'safe' ? 1 : 2);
  if (mode === 'safe') {
    expect(store.deleteFiles).toHaveBeenCalledWith(['changed']);
    expect(store.insertEdges).toHaveBeenCalledWith(
      [expect.objectContaining({source:'old',target:'replacement',metadata:{confidence:1}})], {completeGroups: true});
  }
});

it('reads the acknowledged Git bundle only across a verified publication and rejects corrupt payloads', async () => {
  const graph = {
    getAllFiles: async () => [],
    getFilesByPaths: async () => new Map(),
  } as unknown as SpannerStore;
  const publish = async (job: typeof next) => {
    const manifest = beginPushManifest(db, {...job, git: true});
    const diff = await computePushDiff(db, queries, graph, manifest.paths, manifest.owners);
    manifest.bind!(diff);
    return {diff, manifest};
  };
  const {diff,manifest} = await publish(next);
  const file = queries.getFileByPath('changed')!;
  const sent = {file, nodes: [], refs: [], edges: []};
  diff.allChanged = [file.path];
  diff.stage!([sent]);
  expect(db.prepare('SELECT count(*) n FROM push_images').get().n).toBe(0);
  db.exec("UPDATE files SET content_hash='new' WHERE path='changed'");
  manifest.commit!();
  const nextPush = await publish(third);
  expect(nextPush.diff.prior!([file.path])).toEqual([sent]);
  expect(nextPush.diff.prior!([file.path,'absent'])).toBeUndefined();
  db.exec("UPDATE push_images SET digest='bad'");
  expect(nextPush.diff.prior!([file.path])).toBeUndefined();
  nextPush.manifest.commit!();
  expect(db.prepare('SELECT count(*) n FROM push_images').get().n).toBe(0);
});

it('never publishes a late Git image after takeover or a broken base', async () => {
  const graph = {getAllFiles: async () => []} as unknown as SpannerStore;
  const bind = async (job: typeof next) => {
    const m = beginPushManifest(db, {...job, target: 'git', git: true});
    const diff = await computePushDiff(db, queries, graph);
    m.bind!(diff);
    diff.stage!([{file: queries.getFileByPath('old')!,nodes:[],refs:[],edges:[]}]);
    return m;
  };
  const abandoned = await bind(next);
  db.exec("UPDATE files SET content_hash='winner' WHERE path='old'");
  const winner = await bind(third);
  winner.commit!();
  abandoned.commit!();
  const fourth = {...third, target: 'git', git: true, epoch: 4, jobId: 'four', priorJob: 'three', priorSha: 'c'};
  const manifest = beginPushManifest(db, fourth);
  const diff = await computePushDiff(db, queries, {getFilesByPaths: async () => new Map()} as unknown as SpannerStore, manifest.paths);
  manifest.bind!(diff);
  expect(diff.prior!(['old'])![0]!.file.contentHash).toBe('winner');
  manifest.commit!();
  expect(beginPushManifest(db, {...fourth,epoch:5,priorJob:'lost'}).paths).toBeUndefined();
  expect(db.prepare('SELECT count(*) n FROM push_images').get().n).toBe(0);
});

it('prefetches registry keys without issuing a write before the transition and fence', async () => {
  const graph = {getAllFiles: async () => []} as unknown as SpannerStore;
  const diff = await computePushDiff(db, queries, graph);
  const trace: string[] = [];
  const store = {
    getRegistryFiles: async () => new Map(),
    getExistingSymbolKeys: async () => { trace.push('read'); },
    pushFileBundles: async (...args: any[]) => { await args.at(-1)(); trace.push('write'); },
  } as unknown as RegistryStore;
  const {write} = await prepareRegistryPush({raw:db, queries, diff, store, repoId:'org/repo', graphDatabase:'a',
    beforeRequest: async () => { throw Error('fenced'); }});
  expect(trace).toEqual(['read']);
  await expect(write()).rejects.toThrow('fenced');
  expect(trace).toEqual(['read']);
});

it('only folds bounded receipts when neither side has symbols, including removals', async () => {
  const graph = {getAllFiles: async () => []} as unknown as SpannerStore;
  const diff = await computePushDiff(db, queries, graph);
  const keys = { defKeys: new Map(), refKeys: new Map() };
  const receipts = new Map([['removed', 'old']]);
  const store = {
    getRegistryFiles: async () => receipts,
    getExistingSymbolKeys: async () => keys,
    pushFileBundles: vi.fn(),
  } as unknown as RegistryStore;
  const plan = () => prepareRegistryPush({ raw: db, queries, diff, store, repoId: 'r', graphDatabase: 'g' });
  const inline = (await plan()).receipts!;
  expect(inline.removed).toEqual(['removed']);
  expect(inline.upserts.size).toBe(diff.localByPath.size);
  expect(store.pushFileBundles).not.toHaveBeenCalled();

  keys.refKeys.set('removed', [{ hash: Buffer.alloc(32), edgeKind: 'calls' }]);
  expect((await plan()).receipts).toBeUndefined();
  keys.refKeys.clear();
  keys.defKeys.set('old', [Buffer.alloc(32)]);
  expect((await plan()).receipts).toBeUndefined();
  keys.defKeys.clear();
  for (let i = 0; i < 33; i++) receipts.set(String(i), 'old');
  expect((await plan()).receipts).toBeUndefined();
  receipts.clear();
  vi.spyOn(queries, 'getScipDefsByFile').mockReturnValue([{
    nodeId: 'def', symbolFull: 'scip-go gomod mod v1 pkg/Sym#', kind: 'function',
  }]);
  expect((await plan()).receipts).toBeUndefined();
});

it('bounds a Git update before reading bundles and stages every owner only after acceptance', async () => {
  db.exec('UPDATE files SET size=4194304');
  const all = queries.getAllFiles().map(file => ({...file, extractorVersion:extractorVersion()}));
  const accepted: string[] = [];
  const store = {
    getFilesByPaths: async () => new Map(all.map(f => [f.path, f])),
    patchBundles: vi.fn(async (bundles: Array<{file: {path: string}}>) => {
      expect(bundles).toHaveLength(1);
      accepted.push(bundles[0]!.file.path);
      return true;
    }),
  } as unknown as SpannerStore;
  const paths = all.map(f => f.path);
  const diff = await computePushDiff(db, queries, store, paths, paths);
  const staged: string[] = [];
  diff.stage = bundles => {
    staged.push(...bundles.map(b => b.file.path));
    expect(staged).toEqual(accepted);
  };
  const result = await pushGraphToSpanner({raw:db, queries, store, diff,
    storeSource:false, projectRoot:'/nope', pendingMetadata:{}});
  expect(result.filesPushed).toBe(all.length);
  expect(staged.sort()).toEqual(paths.sort());
});
