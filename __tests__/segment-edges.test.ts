/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { createSegmentEdgeReader } from '../src/db/graph-segments';
import { SpannerStore } from '../src/db/spanner-store';
import { RegistryStore } from '../src/registry/registry-store';

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const cfg = {backend: 'cloud' as const, instance: 'test', database: 'shared:pool', repoId: 'org/a'};
  const parts = new Map<string, string>();
  const put = (data: unknown) => {
    const payload = deflateRawSync(JSON.stringify(data)).toString('base64');
    const id = createHash('sha256').update(payload).digest('hex');
    parts.set(id, payload);
    return id;
  };
  const file = (path: string, targets: string[], line = 1) => ({
    path, raw: 4096, wire: 4096, body: 'body-' + path,
    graph: put([[[path, ...Array(14).fill('x')]], targets.map(t => [path, t, 'calls', '{"a":[1]}', 'test']), []]),
    sites: put([[[1, 2, 3, 4, 5]], targets.map(() => [line, 2]), []]),
  });
  let root = '';
  const publish = (...files: ReturnType<typeof file>[]) => {
    root = put({v: 1, sha: 'sha', repoId: cfg.repoId, jobId: 'j', epoch: 1, files,
      metadata: {indexed_commit_sha: 'sha', push_manifest_job: 'j', 'writer_epoch:org/a': '1'}});
    return root;
  };
  const reads: string[][] = [];
  const close = async () => {};
  vi.spyOn(RegistryStore, 'open').mockReturnValue({close, getSegmentHead: async () =>
    ({segment_root: root, head_sha: 'sha', graph_database: cfg.database})} as unknown as RegistryStore);
  vi.spyOn(SpannerStore, 'open').mockReturnValue({close, readSegments: async (keys: string[]) => {
    reads.push(keys);
    return new Map(keys.map(k => [k, parts.get(k)]));
  }} as unknown as SpannerStore);
  return {file, publish, reads, parts, open: createSegmentEdgeReader(cfg, cfg)};
}

it('reuses only unchanged graph/site pairs and never shares answers or mutable metadata', async () => {
  const {file, publish, reads, open} = fixture();
  const a = file('a', []), b = file('b', ['a']);
  publish(a);
  const old = await open();
  expect(await old.getIncomingEdges('a')).toEqual([]);
  reads.length = 0;
  const root = publish(a, b);
  const current = await open();
  expect(reads).toEqual([[root], [b.graph, b.sites]]);
  const hits = await current.getIncomingEdges('a', ['calls']);
  expect(hits).toMatchObject([{source: 'b', line: 1}]);
  (hits[0]!.metadata!.a as number[]).push(2);
  expect(await current.getOutgoingEdges('b', [], 'test')).toMatchObject([{metadata: {a: [1]}}]);
  expect(await current.getOutgoingEdges('b', [], 'other')).toEqual([]);
  expect(await old.getIncomingEdges('a')).toEqual([]);
  publish(a, file('b', ['a'], 7));
  expect(await (await open()).getIncomingEdges('a')).toMatchObject([{line: 7}]);
  expect(await current.getIncomingEdges('a')).toMatchObject([{line: 1}]);
  publish(a);
  expect(await (await open()).getIncomingEdges('a')).toEqual([]);
});

it('rechecks cached targets and expansion limits and discards failed opens', async () => {
  const {file, publish, reads, open, parts} = fixture();
  const a = file('a', []), b = file('b', ['a']);
  publish(a, b);
  await open();
  publish(b);
  await expect(open()).rejects.toThrow(/Dangling/);
  publish(a, {...b, raw: 1});
  await expect(open()).rejects.toThrow(/budget/);
  publish(a, b, file('c', ['a','a']));
  await expect(open()).rejects.toThrow(/Duplicate/);
  const bad = file('c', ['a']);
  parts.set(bad.graph, 'invalid');
  publish(a, b, bad);
  await expect(open()).rejects.toThrow(/digest/);
  reads.length = 0;
  const root = publish(a, b);
  expect(await (await open()).getIncomingEdges('a')).toHaveLength(1);
  expect(reads).toEqual([[root]]);
});
