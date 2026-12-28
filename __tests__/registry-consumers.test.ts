/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { expect, it, vi } from 'vitest';
import { RegistryStore } from '../src/registry/registry-store';
import { parseScipSymbol, symbolHash } from '../src/registry/symbol-parser';

const symbol = 'scip-x npm shared 1.0 util().';
const norm = parseScipSymbol(symbol)!.symbolNorm;
const allowedRepoIds = ['a', 'b'];

it('rejects invalid consumer queries and skips empty scopes without a round trip', async () => {
  const q = vi.fn();
  const store = Object.assign(Object.create(RegistryStore.prototype), { q }) as RegistryStore;
  await expect(store.lookupConsumers('local 1', { allowedRepoIds })).rejects.toThrow(/global SCIP/);
  for (const limit of [0, 1.5, 1001]) {
    await expect(store.lookupConsumers(symbol, { allowedRepoIds, limit })).rejects.toThrow(/page size/);
  }
  expect(await store.lookupConsumers(symbol, { allowedRepoIds: [] })).toEqual({ consumers: [], next: null });
  expect(q).not.toHaveBeenCalled();
});

it('scopes the query before LIMIT, advancing by the last returned key and preserving unknown versions', async () => {
  const row = { repo_id: 'a', file_path: 'a.ts', edge_kind: 'calls', node_id: 'n', first_line: null, occ_count: '2' };
  const last = { ...row, edge_kind: 'uses', version_ref: null };
  const q = vi.fn().mockResolvedValueOnce([{ ...row, version_ref: '1.0' }, last]).mockResolvedValueOnce([last]);
  const store = Object.assign(Object.create(RegistryStore.prototype), { q }) as RegistryStore;
  const first = await store.lookupConsumers(symbol, { allowedRepoIds, limit: 1 });
  expect(q).toHaveBeenCalledWith(expect.stringMatching(/symbol_norm = @norm AND repo_id IN UNNEST.*[\s\S]*LIMIT @lim/),
    { hash: symbolHash(norm), norm, allowed: allowedRepoIds, lim: 2 });
  expect(first.consumers).toMatchObject([{ versionMatch: 'exact', occCount: 2 }]);
  expect(first.next).toEqual({ symbol, repoId: 'a', filePath: 'a.ts', edgeKind: 'calls' });
  await expect(store.lookupConsumers(symbol + 'x', { allowedRepoIds, after: first.next! })).rejects.toThrow(/cursor/);
  expect(await store.lookupConsumers(symbol, { allowedRepoIds: [], after: first.next! })).toEqual({ consumers: [], next: null });
  expect(q).toHaveBeenCalledTimes(1);
  const second = await store.lookupConsumers(symbol, { allowedRepoIds, limit: 1, after: first.next! });
  expect(q).toHaveBeenLastCalledWith(expect.stringContaining('edge_kind > @kind'),
    expect.objectContaining({ repo: 'a', path: 'a.ts', kind: 'calls' }));
  expect(second).toMatchObject({ consumers: [{ edgeKind: 'uses', versionMatch: 'unknown' }], next: null });
});
