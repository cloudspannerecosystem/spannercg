/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { expect, it, vi } from 'vitest';
import { SpannerStore } from '../src/db/spanner-store';
import type { ReadBounds } from '../src/db/spanner-client';

function fixture() {
  let time = 1700000000123456;
  const history = new Map<number, string>([[time, 'ready:initial']]);
  const writes = (marker: string) => { history.set(++time, marker); };
  const markerAt = (at: number) => [...history].reverse().find(([t]) => t <= at)?.[1] ?? null;
  const run = vi.fn(async ({ sql }: { sql: string }, opts?: ReadBounds) => {
    if (sql.includes('CURRENT_TIMESTAMP')) return [[{ us: String(time) }]];
    const ts = opts?.readTimestamp;
    const at = ts ? ts.seconds * 1e6 + ts.nanos / 1000 : time;
    return [[{ value: markerAt(at) }]];
  });
  const store = (): SpannerStore => Object.assign(Object.create(SpannerStore.prototype), {
    db: { run }, profile: { backend: 'cloud', instance: 'test' },
    stampMetadataAtomic: async (values: Record<string, string>, guard: { expect: (s: string | null) => boolean }) => {
      if (!guard.expect(markerAt(time))) return false;
      writes(values.publication_id!);
      return true;
    },
    casMetadata: async (_: string, next: string, allow: (s: string | null) => boolean) => {
      if (!allow(markerAt(time))) return false;
      writes(next);
      return true;
    },
  });
  return { store, run, writes };
}

it('keeps readers on the last completed view through a crash, takeover and late completion', async () => {
  const { store, run } = fixture();
  const writer = store();
  const initial = store();
  await initial.pinPublication();
  const a = await writer.beginPublication();
  const midWrite = store();
  await midWrite.pinPublication();
  const b = await writer.beginPublication({ key: 'epoch', expect: () => true });
  expect(await writer.finishPublication(a)).toBe(false);
  const midRecovery = store();
  await midRecovery.pinPublication();
  expect(await writer.finishPublication(b)).toBe(true);
  const after = store();
  await after.pinPublication();
  expect(after.publicationId).toBe('ready:' + b.split(':')[1]);
  for (const reader of [initial, midWrite, midRecovery]) {
    expect(reader.readBounds).toEqual({ readTimestamp: { seconds: 1700000000, nanos: 123456000 } });
    expect(await reader.getMetadata('publication_id')).toBe('ready:initial');
    expect(run.mock.calls.at(-1)?.[1]).toEqual(reader.readBounds);
  }
});

it('fails closed on a broken marker or an expired snapshot, without a latest-read fallback', async () => {
  const { store, writes, run } = fixture();
  const reader = store();
  await reader.pinPublication();
  run.mockRejectedValueOnce(new Error('snapshot expired'));
  await expect(reader.getMetadata('schema_version')).rejects.toThrow(/expired/);
  writes('writing:broken:NaN');
  await expect(store().pinPublication()).rejects.toThrow(/timestamp/);
});

it('replays receipted files after an interruption and never repairs from partial bundles', async () => {
  const { computePushDiff, extractorVersion, rememberHydratedInventory } = await import('../src/db/spanner-push');
  const { hydrateScratchFromRemote } = await import('../src/db/spanner-hydrate');
  const files = [{ path: 'a.ts', contentHash: 'unchanged', extractorVersion: extractorVersion() }];
  const queries = {
    getAllFiles: () => files, getMetadata: () => null,
  } as unknown as import('../src/db/queries').QueryBuilder;
  const raw = { prepare: () => ({ all: () => [] }) };
  const { store, writes } = fixture();
  const remote = store();
  remote.getAllFiles = vi.fn(async () => files as ReturnType<typeof queries.getAllFiles>);
  remote.getUnreceiptedPaths = vi.fn(async () => ['dropped.ts']);
  const diff = () => computePushDiff(raw, queries, remote);
  expect((await diff()).allChanged).toEqual([]);
  writes('writing:interrupted:123');
  expect(await diff()).toMatchObject({ allChanged: ['a.ts'], removed: ['dropped.ts'] });
  const result = await hydrateScratchFromRemote({ queries, store: remote, projectRoot: '/unused' });
  expect(result.rebuildReason).toContain('incomplete');
  expect(remote.getAllFiles).toHaveBeenCalledTimes(2);
  rememberHydratedInventory(queries, 'ready:initial', queries.getAllFiles());
  await expect(diff()).rejects.toThrow('changed during stateless sync');
});
