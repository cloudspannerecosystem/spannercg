/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { Edge, EdgeKind } from '../types';
import { compareEdgesCanonical } from './driver';
import type { GitSource } from '../git-source';
import type { JobHandle } from '../registry/job-ledger';
import { RegistryStore, type RegistryConfig } from '../registry/registry-store';
import { prepareRegistryPush } from '../registry/registry-push';
import { encodeStatusSummary } from '../registry/status-summary';
import { rowToEdge, type QueryBuilder } from './queries';
import type { SqliteDatabase } from './sqlite-adapter';
import { SpannerStore, type SpannerStoreOptions } from './spanner-store';
import { readBodies, stampMetadata, MAX_MANIFEST_PATHS, type PushResult } from './spanner-push';
import { hydrateSegments, segmentEncoder, visitSegment, type SegmentFile } from './segment-codec';
import type { beginPushManifest } from './push-manifest';

// A bounded, self-contained manifest. A reader never walks a parent chain.
// Count repeated references against the expansion limit, even when deduplicated.
const MAX_RAW = 32 << 20;
const MAX_WIRE = 8 << 20;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
type FileEntry = SegmentFile & { raw: number; wire: number };
type Manifest = {
  v: 1; repoId: string; sha: string; jobId: string; epoch: number;
  metadata: Record<string, string>; files: FileEntry[];
};

function unpack(objects: Map<string, string>, key: string, limit: number) {
  const payload = objects.get(key);
  if (!payload) throw Error('Missing graph segment');
  if (digest(payload) !== key) throw Error('Graph segment digest mismatch');
  const data = inflateRawSync(Buffer.from(payload, 'base64'), {maxOutputLength: limit});
  return {value: JSON.parse(data.toString()), raw: data.length};
}

function references(files: FileEntry[]) {
  const keys = new Set<string>();
  let raw = 0, wire = 0;
  for (const f of files) {
    if (!Number.isSafeInteger(f.raw) || f.raw <= 0 || !Number.isSafeInteger(f.wire) || f.wire <= 0 ||
        (raw += f.raw) > MAX_RAW || (wire += f.wire) > MAX_WIRE) throw Error('Graph snapshot exceeds segment budget');
    keys.add(f.graph);
    keys.add(f.sites);
    if (f.body) keys.add(f.body);
  }
  return keys;
}

async function readManifest(store: SpannerStore, key: string, repoId: string, sha: string | null): Promise<Manifest> {
  const m: Manifest = unpack(await store.readSegments([key]), key, 4 << 20).value;
  if (m.v !== 1 || m.repoId !== repoId || m.sha !== sha || m.metadata.indexed_commit_sha !== sha ||
      m.metadata.push_manifest_job !== m.jobId || m.metadata['writer_epoch:' + repoId] !== String(m.epoch) ||
      !Array.isArray(m.files) || m.files.length > MAX_MANIFEST_PATHS) throw Error('Invalid graph manifest');
  return m;
}

/** Pin the committed root once. All later reads use only immutable objects. */
async function withRoot<T>(cfg: SpannerStoreOptions, registry: RegistryConfig,
  read: (store: SpannerStore, m: Manifest, keys: Set<string>, root: string) => Promise<T>) {
  if (!cfg.repoId) throw Error('A segment snapshot requires a repository ID');
  const store = SpannerStore.open(cfg);
  let catalog: RegistryStore | undefined;
  try {
    catalog = RegistryStore.open(registry);
    const head = await catalog.getSegmentHead(cfg.repoId);
    if (!head?.segment_root || !head.head_sha || head.graph_database !== cfg.database) {
      throw Error('Missing committed segment root for this placement');
    }
    const m = await readManifest(store, head.segment_root, cfg.repoId, head.head_sha);
    return await read(store, m, references(m.files), head.segment_root);
  } finally {
    await Promise.allSettled([catalog?.close(), store.close()]);
  }
}

export async function openSegmentSnapshot(cfg: SpannerStoreOptions, registry: RegistryConfig) {
  return withRoot(cfg, registry, async (store, m, keys) => {
    const objects = keys.size ? await store.readSegments([...keys]) : new Map<string, string>();
    let remaining = MAX_RAW;
    return hydrateSegments(m.files, m.metadata, key => {
      const part = unpack(objects, key, remaining);
      remaining -= part.raw;
      return part.value;
    });
  });
}

type Index = Map<string, Edge[]>;

function projectEdges(objects: Map<string, string>, file: FileEntry) {
  const graph = unpack(objects, file.graph, file.raw);
  const sites = unpack(objects, file.sites, file.raw - graph.raw);
  const incoming: Index = new Map(), outgoing: Index = new Map();
  const identities = new Set<string>();
  const add = (index: Index, id: string, edge: Edge) => {
    if (!index.has(id)) index.set(id, []);
    index.get(id)!.push(edge);
  };
  const nodes = visitSegment(graph.value, sites.value, (table, row, point) => {
    if (table !== 1) return;
    const [source, target, kind, metadata, provenance] = row;
    const [line, col] = point;
    if (typeof source !== 'string' || typeof target !== 'string' || typeof kind !== 'string' ||
        !(metadata === null || typeof metadata === 'string') || !(provenance === null || typeof provenance === 'string') ||
        !(line === null || typeof line === 'number') || !(col === null || typeof col === 'number')) {
      throw Error('Malformed segment edge');
    }
    const key = JSON.stringify([source, target, kind, line ?? -1, col ?? -1]);
    if (identities.has(key)) throw Error('Duplicate segment edge');
    identities.add(key);
    const edge = rowToEdge({source, target, kind, metadata, provenance, line, col});
    add(incoming, target, edge);
    add(outgoing, source, edge);
  });
  return {nodes, incoming, outgoing, raw: graph.raw + sites.raw};
}

/** Bind a cache to one placement. Each call pins a fresh head, even for the same SHA. */
export function createSegmentEdgeReader(config: SpannerStoreOptions, catalog: RegistryConfig) {
  const cfg = {...config}, registry = {...catalog};
  type Owner = ReturnType<typeof projectEdges>;
  let previous = new Map<string, Owner>();
  return () => withRoot(cfg, registry, async (store, m, _all, root) => {
    // A v1 manifest has no reverse routing index. Every file can introduce a caller.
    const prior = previous, keys = new Set<string>();
    const entries = m.files.map(file => {
      const key = JSON.stringify([file.path, file.graph, file.sites]);
      if (!prior.has(key)) {
        keys.add(file.graph);
        keys.add(file.sites);
      }
      return {file, key};
    });
    const objects = keys.size ? await store.readSegments([...keys]) : new Map<string, string>();
    const next = new Map<string, Owner>(), nodes = new Set<string>(), paths = new Set<string>();
    for (const {file, key} of entries) {
      if (paths.has(file.path)) throw Error('Duplicate segment owner');
      paths.add(file.path);
      const part = prior.get(key) ?? projectEdges(objects, file);
      if (part.raw > file.raw) throw Error('Invalid graph expansion budget');
      for (const id of part.nodes) {
        if (nodes.has(id)) throw Error('Duplicate segment node');
        nodes.add(id);
      }
      next.set(key, part);
    }
    const owners = [...next.values()];
    for (const part of owners) {
      for (const target of part.incoming.keys()) if (!nodes.has(target)) throw Error('Dangling segment edge');
    }
    previous = next;
    function edges(by: 'incoming' | 'outgoing', id: string, kinds?: EdgeKind[], provenance?: string) {
      const hits = owners.flatMap(owner => owner[by].get(id) ?? []);
      return hits.filter(e => (!kinds?.length || kinds.includes(e.kind)) && (!provenance || e.provenance === provenance))
        .sort((a,b) => compareEdgesCanonical(a, b, by === 'incoming' ? 'source' : 'target'))
        .map(e => e.metadata ? {...e, metadata: structuredClone(e.metadata)} : {...e});
    }
    return {
      sha: m.sha, root,
      getIncomingEdges: async (id: string, kinds?: EdgeKind[]) => edges('incoming', id, kinds),
      getOutgoingEdges: async (id: string, kinds?: EdgeKind[], provenance?: string) => edges('outgoing', id, kinds, provenance),
    };
  });
}

export async function prepareSegments(opts: {
  handle: JobHandle; registry: RegistryStore; store: SpannerStore; database: string;
  db: SqliteDatabase; queries: QueryBuilder; git: GitSource; projectRoot: string; storeSource: boolean;
  priorSha: string | null; checkpointSha: string | null;
  journal: (epoch: number, priorJob: string | null, sha: string | null) => ReturnType<typeof beginPushManifest>;
}) {
  const {handle, store, queries, db, git, projectRoot, storeSource, database} = opts;
  const {repoId, segmentRoot, epoch, jobId} = handle;
  if (db.prepare('SELECT 1 FROM files LIMIT 1 OFFSET ?').get(MAX_MANIFEST_PATHS)) {
    throw Error('Too many files for a segment snapshot');
  }
  if (!segmentRoot && (await store.getMetadata('schema_version') !== null || await store.hasAnyGraphRows())) {
    throw Error('A segment writer requires a fresh scope');
  }
  // Both inventories are stable under the claim. No new object is visible
  // through the registry until all receipts and the head commit together.
  const [prior, plan] = await Promise.all([
    segmentRoot ? readManifest(store, segmentRoot, repoId, opts.priorSha) : undefined,
    prepareRegistryPush({raw: db, queries, store: opts.registry, repoId, graphDatabase: database, segments: true}),
  ]);
  if (!plan.receipts) throw Error('Segment publication requires bounded symbol-free receipts');
  const journal = opts.journal(epoch, prior?.jobId ?? null, opts.checkpointSha);
  const old = new Map(prior?.files.map(f => [f.path, f]));
  const inventory = queries.getAllFiles();
  const local = new Map(inventory.map(f => [f.path, f]));
  const dirty = db.prepare("SELECT key, value, updated_at FROM project_metadata WHERE key IN ('push_dirty_files','push_dirty_deleted')").all();
  const changed = new Set(journal.paths ?? local.keys());
  try {
    const owners = JSON.parse(dirty.find(r => r.key === 'push_dirty_files')?.value ?? '[]');
    if (!Array.isArray(owners) || !owners.every(p => typeof p === 'string')) throw Error('Invalid owners');
    for (const path of owners) changed.add(path);
  } catch {
    for (const path of local.keys()) changed.add(path);
  }
  for (const f of inventory) if (old.get(f.path)?.contentHash !== f.contentHash) changed.add(f.path);
  const paths = [...changed].filter(path => local.has(path));
  const removed = [...old.keys()].filter(p => !local.has(p));
  const bodies = new Map(storeSource ? readBodies(projectRoot, paths, local, git, MAX_RAW).map(b => [b.path, b.content]) : []);
  const objects = new Map<string, string>();
  let raw = 0, wire = 0;
  const put = (value: unknown, max = MAX_RAW) => {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > max) throw Error('Graph manifest too large');
    if ((raw += bytes.length) > MAX_RAW) throw Error('Graph segment expansion budget exceeded');
    const payload = deflateRawSync(bytes, {level: 1}).toString('base64');
    if ((wire += payload.length) > MAX_WIRE) throw Error('Graph segment wire budget exceeded');
    const key = digest(payload);
    objects.set(key, payload);
    return key;
  };
  const encode = segmentEncoder(db, put);
  const metadata: Record<string, string> = {push_manifest_job: jobId, ['writer_epoch:' + repoId]: String(epoch)};
  let summary: string | undefined;
  await stampMetadata({setMetadata: async (k, v) => { metadata[k] = v; }}, queries, projectRoot,
    [...paths, ...removed], {git, storeSource, onStats: stats => {
      summary = encodeStatusSummary(db, stats, epoch, git.sha, database, repoId);
    }});
  // Include owners without nodes, which have no entry in the search tie order.
  const order = new Set<string>(metadata.agg_file_order
    ? JSON.parse(metadata.agg_file_order) : queries.getFileOrderByRowid());
  for (const path of local.keys()) order.add(path);
  const files = [...order].map(path => {
    if (!changed.has(path)) return old.get(path)!;
    const before = {raw, wire};
    return {...encode(path, bodies.get(path)), raw: raw - before.raw, wire: wire - before.wire};
  });
  const keys = references(files);
  const manifest: Manifest = {v: 1, repoId, sha: git.sha, epoch, jobId, files, metadata};
  raw = wire = 0;
  const root = put(manifest, 4 << 20);
  keys.add(root);
  const inserted = await store.stageSegments(objects, keys);
  const result: PushResult = {
    filesPushed: paths.length, filesDeleted: removed.length, unchanged: local.size - paths.length,
    splitPointsAdded: 0, edgesRestored: 0, segments: {root, inserted, reused: keys.size - inserted},
  };
  const commit = () => {
    journal.commit?.();
    // Don't consume work that arrived after the snapshot.
    try {
      const clear = db.prepare("UPDATE project_metadata SET value='[]' WHERE key=? AND value=? AND updated_at=?");
      for (const r of dirty) if (r.value !== '[]') clear.run(r.key, r.value, r.updated_at);
    } catch { /* The registry committed. Replaying a dirty owner is safe. */ }
  };
  return {root, summary, commit, result, plan};
}
