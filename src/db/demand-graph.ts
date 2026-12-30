/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import type { Edge, EdgeKind } from '../types';
import type { RegistryConfig } from '../registry/registry-store';
import type { SpannerStoreOptions } from './spanner-store';
import { toConnectionProfile } from './connection-profile';
import { compareEdgesCanonical } from './driver';
import { materializeSegments, pinSegments, unpack } from './graph-segments';
import { EdgeColumns, columnProjection } from './edge-columns';
import { adjacency } from './segment-fragments';
import { rowToEdge } from './queries';

type Pin = Awaited<ReturnType<typeof pinSegments>>;
type Owner = Pin['m']['files'][number];
type Index = Map<string, Edge[]>;

// One derived fact per owner and direction. Both semantic and physical
// digests are dependencies. No source, FTS or retry projection is built.
function project(data: Map<string,string>, file: Owner) {
  const [g,s] = adjacency(file.graph,file.sites);
  const graph = unpack(data, g, file.raw, true);
  const sites = unpack(data, s, file.raw - graph.raw, true);
  const edges = graph.value?.[1], points = s === file.sites ? sites.value?.[1] : sites.value;
  const ids = new Set<string>(graph.value[0].map((n: unknown[]) => n[0]));
  if (edges instanceof EdgeColumns && points instanceof EdgeColumns) return columnProjection(edges,points,ids);
  if (!Array.isArray(edges) || !Array.isArray(points) || edges.length !== points.length)
    throw Error('Incomplete edge sites');
  const source: Index = new Map(), target: Index = new Map();
  const add = (index: Index, id: string, edge: Edge) => {
    if (!index.has(id)) index.set(id, []);
    index.get(id)!.push(edge);
  };
  for (let i = 0; i < edges.length; i++) {
    const row = edges[i], site = points[i];
    if (!Array.isArray(row) || row.length !== 5 || !Array.isArray(site) || site.length !== 2 || !ids.has(row[0]))
      throw Error('Invalid segment edge');
    const [from,to,kind,metadata,provenance] = row;
    const edge = rowToEdge({source: from, target: to, kind, metadata, provenance, line: site[0], col: site[1]});
    add(source,from,edge);
    add(target,to,edge);
  }
  return {source,target};
}

type Projection = ReturnType<typeof project>;
type Memo = Map<string,Projection>;

// Cache parsing work only. Every fresh session still authorizes its own
// read, pins the catalog root and checks the actual bytes before reuse.
const identities = new WeakMap<object,number>();
let sequence = 0, charge = 0;
const cache = new Map<string,{value:Projection,raw:number}>();
function scope(cfg: SpannerStoreOptions, reg: RegistryConfig) {
  function placement(o: RegistryConfig) {
    if (!identities.has(o)) identities.set(o,++sequence);
    return [identities.get(o),toConnectionProfile(o),o.database];
  }
  return JSON.stringify([placement(cfg),placement(reg),cfg.repoId]);
}

function cachedProject(data: Map<string,string>, file: Owner, key: string, stats: {cached:number}) {
  const hit = cache.get(key);
  if (hit) {
    for (const ref of adjacency(file.graph,file.sites)) for (const id of ref.split(/[/:]/)) {
      const payload = data.get(id);
      if (!payload || createHash('sha256').update(payload).digest('hex') !== id)
        throw Error('Graph segment digest mismatch');
    }
    cache.delete(key);
    cache.set(key,hit);
    stats.cached++;
    return hit.value;
  }
  const value = project(data,file);
  if (file.raw > (8 << 20)) return value;
  cache.set(key,{value,raw:file.raw});
  charge += file.raw;
  while (cache.size > 128 || charge > (8 << 20)) {
    const oldest = cache.keys().next().value!;
    charge -= cache.get(oldest)!.raw;
    cache.delete(oldest);
  }
  return value;
}

async function open(cfg: SpannerStoreOptions, registry: RegistryConfig, expected?: string, prior?: Memo,
  partition?: string): Promise<DemandSnapshot> {
  const pin = await pinSegments(cfg,registry,expected);
  const stats = {loaded: 0, reused: 0, cached: 0};
  const memo: Memo = new Map();
  const active = new Map<string,Promise<void>>();
  const owners = pin.m.files.map(file => {
    const key = JSON.stringify([file.path,file.graph,file.sites]);
    const cached = prior?.get(key);
    if (cached) { memo.set(key,cached); stats.reused++; }
    const hint = file.endpointsV1;
    const bytes = typeof hint === 'string' ? Buffer.from(hint, 'base64') : undefined;
    const bits = bytes && bytes.length >= 8 && bytes.length <= 8192 &&
      bytes.toString('base64') === hint ? bytes : undefined;
    return {file,key,bits};
  });
  const small = pin.m.files.reduce((n, f) => n + f.wire, 0) <= (1 << 20);
  let closed = false;
  const live = () => { if (closed) throw Error('Demand snapshot closed'); };

  async function edges(id: string, by: 'source'|'target', kinds?: EdgeKind[], provenance?: string) {
    live();
    // Re-evaluate the routing decision even on a prior miss. A new caller
    // in any owner may introduce an edge without changing the callee.
    const hash = crc32(id);
    const selected = owners.filter(({bits}) => {
      if (!bits?.length) return true;
      const i = hash % (8 * bits.length);
      return bits[i >> 3]! & (1 << (i & 7));
    });
    const needed = (o: typeof owners[number]) => !memo.has(o.key) && !active.has(o.key);
    // One selective fetch, then coalesce a second miss for small snapshots.
    // Never pull source bodies, including on the broader read.
    let missing = selected.filter(needed);
    if (missing.length && stats.loaded && small) missing = owners.filter(needed);
    if (missing.length) {
      const keys = new Set(missing.flatMap(({file}) => adjacency(file.graph,file.sites).flatMap(r => r.split(/[/:]/))));
      const load = pin.store.readSegments([...keys]).then(data => {
        live();
        const results = missing.map(o => partition
          ? cachedProject(data,o.file,partition + o.file.raw + o.key,stats)
          : project(data,o.file));
        missing.forEach((o,i) => memo.set(o.key,results[i]!));
        stats.loaded += missing.length;
      }).finally(() => { for (const o of missing) active.delete(o.key); });
      for (const o of missing) active.set(o.key,load);
    }
    if (active.size) await Promise.all(selected.map(o => active.get(o.key)));
    live();
    const rows = selected.flatMap(o => memo.get(o.key)![by].get(id) ?? []);
    return rows.filter(e => (!kinds?.length || kinds.includes(e.kind)) && (!provenance || e.provenance === provenance))
      .sort((a,b) => compareEdgesCanonical(a,b,by === 'target' ? 'source' : 'target'))
      .map(e => e.metadata ? {...e,metadata:structuredClone(e.metadata)} : {...e});
  }
  return {
    sha: pin.m.sha, stats,
    getIncomingEdges: (id: string, kinds?: EdgeKind[]) => edges(id,'target',kinds),
    getOutgoingEdges: (id: string, kinds?: EdgeKind[], provenance?: string) => edges(id,'source',kinds,provenance),
    materialize() { live(); return materializeSegments(pin); },
    next(sha?: string): Promise<DemandSnapshot> { live(); return open(cfg,registry,sha,memo,partition); },
    async close() { closed = true; memo.clear(); await pin.store.close(); },
  };
}

export interface DemandSnapshot {
  readonly sha: string;
  readonly stats: { loaded: number; reused: number; cached: number };
  getIncomingEdges(id: string, kinds?: EdgeKind[]): Promise<Edge[]>;
  getOutgoingEdges(id: string, kinds?: EdgeKind[], provenance?: string): Promise<Edge[]>;
  materialize(): ReturnType<typeof materializeSegments>;
  next(sha?: string): Promise<DemandSnapshot>;
  close(): Promise<void>;
}

/** Only successors inherit without rereading. Cross-session reuse requires both original config objects. */
export function openDemandSnapshot(cfg: SpannerStoreOptions, registry: RegistryConfig, expectedSha?: string) {
  const partition = process.env.SPANNERCG_BLOCK_CACHE === '1' ? scope(cfg,registry) : undefined;
  return open({...cfg},{...registry},expectedSha,undefined,partition);
}
