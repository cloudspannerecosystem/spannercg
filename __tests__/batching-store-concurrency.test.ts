/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { describe, it, expect, vi } from 'vitest';
import { BatchingStore } from '../src/db/batching-store';
import type { GraphStore } from '../src/db/driver';
import type { Edge } from '../src/types';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (err: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const wrap = (store: object) => BatchingStore.forRequest(store as GraphStore);
const call = (source: string, target: string, line = 1): Edge => ({ source, target, kind: 'calls', line });

describe('attached graph batching', () => {
  it('joins a dispatched node read and preserves request order across overlapping batches', async () => {
    const started = deferred<void>(), first = deferred<Map<string, { id: string }>>();
    const fetch = vi.fn(async (ids: string[]) => {
      if (fetch.mock.calls.length === 1) { started.resolve(); return first.promise; }
      return new Map(ids.map(id => [id, { id }]));
    });
    const store = wrap({ getNodesByIds: fetch });
    const a = store.getNodeById('a');
    await started.promise;
    const mixed = store.getNodesByIds(['b', 'a', 'b', 'c']);
    first.resolve(new Map([['a', { id: 'a' }]]));
    expect(await a).toEqual({ id: 'a' });
    expect([...(await mixed).keys()]).toEqual(['b', 'a', 'c']);
    expect(fetch.mock.calls.map(([ids]) => ids)).toEqual([['a'], ['b', 'c']]);
  });

  it('retries a rejected node read and does not cache an absent row', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce(new Map()).mockResolvedValueOnce(new Map([['a', { id: 'a' }]]));
    const store = wrap({ getNodesByIds: fetch });
    await expect(store.getNodeById('a')).rejects.toThrow('busy');
    expect(await store.getNodeById('a')).toBeNull();
    expect(await store.getNodeById('a')).toEqual({ id: 'a' });
  });

  it('coalesces through settlement and keeps all real call sites in canonical order', async () => {
    const started = deferred<void>(), first = deferred<Edge[]>();
    const fetch = vi.fn(async (ids: string[]) => {
      if (ids.includes('a')) { started.resolve(); return first.promise; }
      return [call('b', 'y')];
    });
    const store = wrap({ getEdgesForNodes: fetch });
    const a = store.getOutgoingEdges('a');
    await started.promise;
    const mixed = store.getEdgesForNodes(['b', 'a'], 'outgoing', ['calls']);
    const filtered = store.getOutgoingEdges('a', ['references']);
    first.resolve([call('a', 'x', 3), call('a', 'x', 2)]);
    const expected = [call('a', 'x', 2), call('a', 'x', 3)];
    expect(await a).toEqual(expected);
    expect(await mixed).toEqual([call('b', 'y'), ...expected]);
    expect(await filtered).toEqual([]);
    expect(await store.getOutgoingEdges('a')).toEqual(expected);
    expect(fetch.mock.calls.map(([ids]) => ids)).toEqual([['a'], ['b']]);
  });

  it('retries rejected fills without poisoning any waiting caller', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue([call('x', 'a')]);
    const store = wrap({ getEdgesForNodes: fetch });
    await expect(Promise.all([store.getIncomingEdges('a'), store.getIncomingEdges('a')])).rejects.toThrow('busy');
    expect(await store.getIncomingEdges('a')).toEqual([call('x', 'a')]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('overlapping closures and demand share buckets, including empty adjacency', async () => {
    const fetch = vi.fn(async (ids: string[], d: string) => ids.includes(d === 'outgoing' ? 'a' : 'b') ? [call('a', 'b')] : []);
    const store = wrap({
      getEdgesForNodes: fetch,
      getNodesByIds: async (ids: string[]) => new Map(ids.map((id) => [id, {id}])),
      gqlNeighborhoodIdsMulti: async (ids: string[]) => [...ids, 'b'],
    });
    await Promise.all([store.prefetchClosure(['a']), store.prefetchClosure(['a','c']), store.getOutgoingEdges('a')]);
    await store.prefetchClosure(['d','a']);
    expect(await store.getIncomingEdges('b')).toEqual([call('a','b')]);
    expect(await store.getEdgesForNodes(['a','b'], 'both')).toEqual([call('a','b'), call('a','b')]);
    expect(fetch.mock.calls.filter(([ids]) => ids.includes('a'))).toHaveLength(2);
    expect(fetch.mock.calls.filter(([ids]) => ids.includes('b'))).toHaveLength(2);
  });

  it('a fused read supplies an in-flight demand read, filtered results never hide other kinds', async () => {
    const full = deferred<{edges: Edge[]; nodes: Map<string, never>}>();
    const edges = [call('a', 'b')];
    const fetch = vi.fn().mockResolvedValue(edges);
    const store = wrap({
      getEdgesForNodes: fetch, getEdgesAndNeighbors: vi.fn().mockResolvedValueOnce({edges: [], nodes: new Map()})
        .mockReturnValueOnce(full.promise),
      getNodesByIds: async () => new Map(),
    });
    await store.fetchAdjacencyWithNodes(['a'], 'outgoing', ['references']);
    const fused = store.fetchAdjacencyWithNodes(['a'], 'outgoing');
    const demand = store.getOutgoingEdges('a');
    full.resolve({edges, nodes: new Map()});
    expect((await fused)?.edges).toEqual(edges);
    expect(await demand).toEqual(edges);
    expect((await store.fetchAdjacencyWithNodes(['a'], 'outgoing'))?.edges).toEqual(edges);
    expect(await store.getOutgoingEdges('a')).toEqual(edges);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('eviction while delivering a batch cannot drop hits, hubs or empty lists', async () => {
    const ids = Array.from({length: 4100}, (_, i) => String(i));
    const fetch = vi.fn(async (keys: string[]) => keys.flatMap((id) =>
      Array.from({length: id === '0' ? 300 : 1}, (_, line) => call(id, 'z', line))));
    const store = wrap({ getEdgesForNodes: fetch });
    expect(await store.getEdgesForNodes(ids, 'outgoing')).toHaveLength(4399);
    expect(await store.getEdgesForNodes(['0','1','4099'], 'outgoing')).toHaveLength(302);
    expect(fetch.mock.calls[1]?.[0]).toEqual(['0','1']);
  });

  it('retries transient source misses and returns more than one cacheful of bodies', async () => {
    const paths = Array.from({length: 150}, (_, i) => String(i));
    const fetch = vi.fn().mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue(new Map(paths.map((p) => [p,p])));
    const store = wrap({ getFileContents: fetch });
    expect((await store.getFileContents(paths)).size).toBe(0);
    expect((await store.getFileContents(paths)).size).toBe(paths.length);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('delivers oversized rows but never retains them, charging multi-byte payloads by bytes', async () => {
    const blob = '🔎'.repeat(2048);
    const fetch = vi.fn(async () => [{ ...call('a', 'b'), metadata: { blob } }]);
    const nodes = vi.fn(async () => new Map([['a', { id: 'a', docstring: blob }]]));
    const sources = vi.fn(async () => new Map([['a', blob.repeat(9)]]));
    const search = vi.fn(async () => [{ node: { id: 'a', docstring: blob.repeat(5) }, score: 1 }]);
    const store = wrap({ getEdgesForNodes: fetch, getNodesByIds: nodes, getFileContents: sources, searchNodes: search });
    for (let i = 0; i < 2; i++) {
      expect((await store.getOutgoingEdges('a'))[0]?.metadata?.blob).toBe(blob);
      expect((await store.getNodeById('a'))?.docstring).toBe(blob);
      expect((await store.getFileContents(['a'])).get('a')).toBe(blob.repeat(9));
      expect((await store.searchNodes('a'))[0]?.node.docstring).toBe(blob.repeat(5));
    }
    for (const fn of [fetch, nodes, sources, search]) expect(fn).toHaveBeenCalledTimes(2);
  });

  it('isolates rejected multi-searches across request boundaries', async () => {
    const search = deferred<never>();
    const multi = vi.fn().mockReturnValueOnce(search.promise).mockResolvedValue(new Map([['x', []]]));
    const store = wrap({ searchNodesMulti: multi });
    const before = store.searchNodesMulti(['x','x','y']);
    store.beginRequest();
    const next = store.searchNodesMulti(['x']);
    search.reject(new Error('cancelled'));
    await expect(before).rejects.toThrow('cancelled');
    expect((await next).get('x')).toEqual([]);
    expect((await store.searchNodesMulti(['x'])).get('x')).toEqual([]);
    expect(multi.mock.calls.map(([keys]) => keys)).toEqual([['x','y'], ['x']]);
  });
});
