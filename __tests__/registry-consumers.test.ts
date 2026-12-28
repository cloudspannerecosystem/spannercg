/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { expect, it, vi } from 'vitest';
import { renderConsumers } from '../src/mcp/consumers';
import type { ConsumerRow } from '../src/registry/registry-store';

const roots = [{ id: 'def', name: 'charge', filePath: 'pay.ts' }];
const row: ConsumerRow = {
  definition_id: 'def', definition_path: 'pay.ts', symbol_full: 'scip-ts npm pay 1.0 charge().',
  repo_id: 'shop', graph_database: 'cg-shop', head_sha: '123', file_path: 'order.ts',
  edge_kind: 'references', version_ref: '.', node_id: 'a', occ_count: 4, first_line: 1, available: true,
  sites: JSON.stringify(['a', 'b', 'c'].map((nodeId, i) => ({
    nodeId, version: i === 2 ? '2.0' : '1.0', firstLine: i + 1, occCount: i === 2 ? 2 : 1,
  }))),
};
const read = vi.fn(async (_db: string, ids: string[]) =>
  new Map(ids.map(id => [id, { name: 'caller' + id, filePath: 'order.ts' }])));

it('checks graph access once for three callers of two package versions', async () => {
  const answer = await renderConsumers(roots, [row], read);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith('cg-shop', ['a', 'b', 'c'], '123');
  expect(answer.match(/same version/g)).toHaveLength(2);
  expect(answer).toContain('order.ts:3');
  expect(answer).toContain('callerc → charge (references, 2×, 2.0 vs 1.0, different version)');
});

it('marks denied, pending, unindexed, legacy and mismatched candidates conservatively', async () => {
  const denied = await renderConsumers(roots, [row], async () => { throw new Error('denied'); });
  expect(denied).toContain('Partial');
  expect(denied).not.toContain('shop');
  for (const variant of [{ available: false }, { definition_path: 'other.ts' }, { symbol_full: 'scip-ts . . . charge().' }]) {
    expect(await renderConsumers(roots, [{ ...row, ...variant }], read)).not.toContain('order.ts');
  }
  const old = await renderConsumers(roots, [{ ...row, version_ref: null }], read);
  expect(old).toContain('version unknown');
  expect(old).not.toContain('callerc');
  expect(await renderConsumers(roots, [], read)).toContain('Coverage unknown');
});

it('withholds receipts from an interrupted consumer publication even when the SHA matches', async () => {
  const { RegistryStore } = await import('../src/registry/registry-store');
  const { SpannerStore } = await import('../src/db/spanner-store');
  const { RepoRouter } = await import('../src/mcp/repo-router');
  const snapshot = { readTimestamp: { seconds: 200, nanos: 0 } };
  const cg = { readBounds: snapshot, destroy: vi.fn() } as unknown as import('../src/index').CodeGraph;
  const router = new RepoRouter({ backend: 'cloud', instance: 'test', gcpProjectId: 'test-project' },
    { openGraph: async () => cg });
  const db = { close: vi.fn(async () => {}), consumers: vi.fn(async () => [row]) };
  const graph = {
    publicationId: 'ready:prior', pinPublication: vi.fn(async () => {}), close: vi.fn(async () => {}),
    getMetadata: vi.fn(async () => '123'), getNodesByIds: vi.fn(async () => read('', ['a', 'b', 'c'])),
    readBounds: { readTimestamp: { seconds: 199, nanos: 0 } },
  };
  vi.spyOn(RegistryStore, 'open').mockReturnValue(db as unknown as ReturnType<typeof RegistryStore.open>);
  vi.spyOn(SpannerStore, 'open').mockReturnValue(graph as unknown as ReturnType<typeof SpannerStore.open>);
  try {
    await router.open({ repoId: 'sdk', graphDatabase: 'cg-sdk', headSha: 'abc', languages: null, updatedAt: '' });
    const stale = await router.consumers(cg, roots);
    expect(stale).toContain('Partial');
    expect(stale).not.toContain('order.ts');
    expect(graph.getNodesByIds).not.toHaveBeenCalled();
    graph.readBounds = snapshot;
    expect(await router.consumers(cg, roots)).toContain('order.ts');
    expect(db.consumers).toHaveBeenCalledWith('sdk', roots, snapshot);
    expect(graph.close).toHaveBeenCalledTimes(2);
  } finally { router.closeAll(); vi.restoreAllMocks(); }
});

it('does not attribute one database read to two different repo identities or commits', async () => {
  for (const mismatch of [{ head_sha: '456' }, { head_sha: null }, { repo_id: 'another-shop' }]) {
    const probe = vi.fn(read);
    const result = await renderConsumers(roots, [row, { ...row, ...mismatch }], probe);
    expect(probe).not.toHaveBeenCalled();
    expect(result).toContain('Partial');
    expect(result).not.toContain('order.ts');
  }
});

it('isolates malformed detail from valid consumers and flags incomplete evidence', async () => {
  const broken = { ...row, repo_id: 'broken', graph_database: 'cg-broken', sites: '[null]' };
  const result = await renderConsumers(roots, [broken, row], read);
  expect(result).toContain('Partial');
  expect(result).toContain('order.ts:3');
  expect(result).not.toContain('broken');
});
