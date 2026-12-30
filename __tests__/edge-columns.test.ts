/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { columnProjection, decodeColumns, encodeColumns, EdgeColumns } from '../src/db/edge-columns';
import { openDemandSnapshot } from '../src/db/demand-graph';
import * as segments from '../src/db/graph-segments';
import { assemble, fragment } from '../src/db/segment-fragments';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const a = ['a','b','calls','{"tags":["😀"]}','scip'];
const edges = [a, ['c','b','uses',null,null], a, ['c','d','calls',null,'test']];
const sites = [[8,3],[null,null],[8,3],[9,0]];
const direct = (rows: unknown[][], locations = false) =>
  decodeColumns(encodeColumns(rows,locations),true) as EdgeColumns;

it('shares dictionary text, preserves duplicates and allocates only requested edge objects', () => {
  const rows = direct(edges), points = direct(sites,true);
  const parsed = vi.spyOn(JSON,'parse');
  const index = columnProjection(rows,points,new Set(['a','c']));
  expect(index.source.get('missing')).toBeUndefined();
  expect(parsed).not.toHaveBeenCalled();
  expect(index.target.get('b')?.map(e => [e.source,e.line])).toEqual([['a',8],['c',undefined],['a',8]]);
  expect(index.source.get('a')).toHaveLength(2);
  expect(index.source.get('a')![0]!.metadata).toEqual({tags:['😀']});
  expect(index.target.get('d')![0]!.column).toBe(0);
  expect(() => columnProjection(rows,points,new Set(['a']))).toThrow(/edge/);
  expect(() => columnProjection(rows,direct(sites.slice(1),true),new Set())).toThrow(/sites/);
});

it.each([4,256,65536])('losslessly restores tables with %i dictionary entries and nullable coordinates', count => {
  const rows = Array.from({length:count},(_,i) => [i,null]);
  const packed = encodeColumns(rows,true);
  const table = decodeColumns(packed,true) as EdgeColumns;
  expect(table.length).toBe(count);
  expect(table.get(count-1,0)).toBe(count-1);
  expect(decodeColumns(packed,false)).toEqual(rows);
  expect(decodeColumns(encodeColumns(edges,false),false)).toEqual(edges);
});

it('reassembles split binary edge columns even after the writer flag is cleared', () => {
  vi.stubEnv('SPANNERCG_COLUMNS','1');
  vi.stubEnv('SPANNERCG_BLOCK_KIB','64');
  const blocks = new Map<string,Buffer>();
  const rows = Array.from({length:18000},(_,i) => ['source','t'+i,'calls',null,null]);
  const ref = fragment([[],rows,[]],false,bytes => {
    const id = createHash('sha256').update(bytes).digest('hex');
    blocks.set(id,bytes);
    return id;
  });
  expect(ref).toContain(':');
  vi.stubEnv('SPANNERCG_COLUMNS','0');
  const direct = assemble(ref,id => blocks.get(id)!,true);
  expect(direct[1]).toBeInstanceOf(EdgeColumns);
  expect(direct[1].get(17053,1)).toBe('t17053');
  expect(assemble(ref,id => blocks.get(id)!)[1]).toEqual(rows);
});

it('rejects malformed headers, lengths, dictionary indexes, and null endpoints', () => {
  const bytes = encodeColumns(edges,false);
  expect(() => decodeColumns(bytes.subarray(1),true)).toThrow(/header/);
  expect(() => decodeColumns(bytes.subarray(0,-1),true)).toThrow(/size/);
  bytes[bytes.length-1] = 255;
  expect(() => decodeColumns(bytes,true)).toThrow(/index/);
  expect(() => direct([[null,'b','calls',null,null]])).toThrow(/index/);
  expect(() => direct([['string',null]],true)).toThrow(/dictionary/);
});

it.each(['0','1'])('reuses verified projections only within the same authorized placement (columns %s)', async columns => {
  vi.stubEnv('SPANNERCG_COLUMNS',columns);
  vi.stubEnv('SPANNERCG_BLOCK_CACHE','1');
  const data = new Map<string,string>();
  let raw=0;
  const put = (bytes: Buffer) => {
    raw += bytes.length;
    const payload = deflateRawSync(bytes).toString('base64');
    const key = createHash('sha256').update(payload).digest('hex');
    data.set(key,payload);
    return key;
  };
  const graph = fragment([[['a'],['c']],edges,[]],false,put);
  const coords = fragment([[],structuredClone(sites),[]],true,put);
  const file = {path:'a.ts',graph,sites:coords,raw};
  const cfg = {backend:'cloud' as const,instance:'A',database:'graph',repoId:'org/a'};
  const reg = {backend:'cloud' as const,instance:'A',database:'catalog'};
  const readSegments = vi.fn(async () => data);
  vi.spyOn(segments,'pinSegments').mockResolvedValue({
    m:{sha:'v',files:[file]},store:{readSegments, close:async()=>{}},
  } as unknown as Awaited<ReturnType<typeof segments.pinSegments>>);
  async function probe(c=cfg, r=reg) {
    const reader = await openDemandSnapshot(c,r);
    try {
      const arr = await reader.getOutgoingEdges('a',['calls'],'scip');
      expect(arr).toHaveLength(2);
      expect(arr[0]!.metadata).toEqual({tags:['😀']});
      arr[0]!.metadata!.tags = [];
      return reader.stats.cached;
    } finally { await reader.close(); }
  }
  expect(await probe()).toBe(0);
  expect(await probe()).toBe(1);
  expect(await probe({...cfg})).toBe(0);
  expect(await probe(cfg,{...reg})).toBe(0);
  cfg.repoId = 'org/b';
  expect(await probe()).toBe(0);
  cfg.repoId = 'org/a';
  reg.instance = 'B';
  expect(await probe()).toBe(0);
  reg.instance = 'A';
  // A single oversized owner must not displace the entire cache.
  const oldRaw = file.raw;
  file.raw = 9 << 20;
  expect(await probe()).toBe(0);
  expect(await probe()).toBe(0);
  file.raw = oldRaw;
  expect(await probe()).toBe(1);
  readSegments.mockRejectedValueOnce(Error('permission denied'));
  await expect(probe()).rejects.toThrow(/permission/);
  data.set(graph.split('/')[1]!,'invalid');
  await expect(probe()).rejects.toThrow(/digest/);
});
