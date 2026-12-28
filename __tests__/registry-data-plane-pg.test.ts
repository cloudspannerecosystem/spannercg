/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { beforeAll, expect, it } from 'vitest';
import { createHash } from 'crypto';
import type { RegistryFileBundle } from '../src/registry/registry-store';
import { PENDING_RECEIPT_FINGERPRINT } from '../src/registry/registry-store';
import { describePg, openTestRegistry, requirePg } from './helpers/pg-test-env';

beforeAll(async () => {
  await requirePg();
});

const h = (s: string): Buffer => createHash('sha256').update(s).digest();

function bundle(path: string, fp: string, defs: string[], refs: Array<[string, string]>): RegistryFileBundle {
  return {
    path,
    fingerprint: fp,
    defs: defs.map((d) => ({ symbolHash: h(d), symbolNorm: d, symbolFull: `full:${d}`, nodeId: `n:${path}:${d}`, kind: 'function' })),
    refs: refs.map(([s, k], i) => ({
      symbolHash: h(s), symbolNorm: s, symbolFull: `full:${s}`, edgeKind: k, nodeId: `n:${path}:${s}`, occCount: i + 1, firstLine: i === 0 ? null : 10 + i,
    })),
  } as RegistryFileBundle;
}

describePg('registry data plane against PostgreSQL', () => {
  it('push, replace (stale rows removed), remove, lookup, counts, purge', async () => {
    const { store, cleanup } = await openTestRegistry();
    const REPO = 'acme/app';
    try {
      await store.ensureRepo(REPO, { graphDatabase: 'cg_app' });

      const ex0 = await store.getExistingSymbolKeys(REPO, ['a.ts', 'b.ts']);
      await store.pushFileBundles(REPO, [
        bundle('a.ts', 'fp-a1', ['foo', 'bar'], [['baz', 'calls'], ['baz', 'imports']]),
        bundle('b.ts', 'fp-b1', ['qux'], [['foo', 'calls']]),
      ], [], ex0);
      expect([...(await store.getRegistryFiles(REPO))].sort()).toEqual([['a.ts', 'fp-a1'], ['b.ts', 'fp-b1']]);
      expect(await store.countRepoData(REPO)).toEqual({ files: 2, defs: 3, refs: 3, jobs: 0 });

      // cross-repo lookup by hash
      const hit = await store.lookupSymbol(h('foo'));
      expect(hit.defs.map((d) => d.filePath)).toEqual(['a.ts']);
      expect(hit.refs.map((r) => r.filePath)).toEqual(['b.ts']);
      expect(hit.refs[0]!.firstLine).toBeNull();
      expect(hit.defs[0]!.kind).toBe('function');

      // replace a.ts: `bar` and (baz,imports) go stale
      const ex1 = await store.getExistingSymbolKeys(REPO, ['a.ts']);
      expect(ex1.defKeys.get('a.ts')).toHaveLength(2);
      expect(Buffer.isBuffer(ex1.defKeys.get('a.ts')![0])).toBe(true);
      await store.pushFileBundles(REPO, [bundle('a.ts', 'fp-a2', ['foo'], [['baz', 'calls']])], [], ex1);
      expect((await store.getRegistryFiles(REPO)).get('a.ts')).toBe('fp-a2');
      expect(await store.countRepoData(REPO)).toEqual({ files: 2, defs: 2, refs: 2, jobs: 0 });
      expect((await store.lookupSymbol(h('bar'))).defs).toEqual([]);

      // removed file: rows and receipt go
      const ex2 = await store.getExistingSymbolKeys(REPO, ['b.ts']);
      await store.pushFileBundles(REPO, [], ['b.ts'], ex2);
      expect([...(await store.getRegistryFiles(REPO)).keys()]).toEqual(['a.ts']);
      expect(await store.countRepoData(REPO)).toEqual({ files: 1, defs: 1, refs: 1, jobs: 0 });

      // purge reports what it deleted, in bounded chunks, root row last
      const seen: string[] = [];
      const out = await store.purgeRepo(REPO, (t) => { if (!seen.includes(t)) seen.push(t); });
      expect(out).toEqual({ refs: 1, defs: 1, files: 1, jobs: 0 });
      expect(seen).toEqual(['symbol_refs', 'symbol_defs', 'registry_files']);
      expect(await store.getRepo(REPO)).toBeNull();
      expect(await store.purgeRepo(REPO)).toEqual({ refs: 0, defs: 0, files: 0, jobs: 0 }); // idempotent
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('duplicate keys within a bundle are deduped (last wins); unicode and astral paths round-trip', async () => {
    const { store, cleanup } = await openTestRegistry();
    try {
      await store.ensureRepo('u/u', { graphDatabase: 'cg_u' });
      const b = bundle('src/\u{1F600}/\uE000.ts', 'fp', ['dup', 'dup'], [['s', 'calls'], ['s', 'calls']]);
      await store.pushFileBundles('u/u', [b], [], await store.getExistingSymbolKeys('u/u', [b.path]));
      expect(await store.countRepoData('u/u')).toEqual({ files: 1, defs: 1, refs: 1, jobs: 0 });
      expect((await store.getRegistryFiles('u/u')).get(b.path)).toBe('fp');
      const ex = await store.getExistingSymbolKeys('u/u', [b.path]);
      expect(ex.defKeys.get(b.path)).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  it('beforeRequest runs before each file transaction; a throw aborts and leaves no partial file', async () => {
    const { store, cleanup } = await openTestRegistry();
    try {
      await store.ensureRepo('f/f', { graphDatabase: 'cg_f' });
      const bundles = ['a', 'b', 'c', 'd'].map((n) => bundle(`${n}.ts`, `fp-${n}`, [`${n}1`, `${n}2`], [[`${n}r`, 'calls']]));
      let calls = 0;
      await expect(store.pushFileBundles('f/f', bundles, [], { defKeys: new Map(), refKeys: new Map() }, async () => {
        if (++calls === 3) throw new Error('self-fence');
      })).rejects.toThrow('self-fence');
      // every file that has a receipt has ALL of its rows (receipt-last + atomic)
      const files = await store.getRegistryFiles('f/f');
      const counts = await store.countRepoData('f/f');
      expect(counts.defs).toBe(files.size * 2);
      expect(counts.refs).toBe(files.size);
      expect(files.size).toBeLessThan(4);
      expect([...files.values()]).not.toContain(PENDING_RECEIPT_FINGERPRINT);
    } finally {
      await cleanup();
    }
  });

  it('a large file (above any Spanner mutation limit) commits in one transaction, never writing __pending__', async () => {
    const { store, cleanup } = await openTestRegistry();
    try {
      await store.ensureRepo('big/g', { graphDatabase: 'cg_big' });
      const defs = Array.from({ length: 25_000 }, (_, i) => `sym${i}`);
      const refs = Array.from({ length: 25_000 }, (_, i) => [`ref${i}`, 'calls'] as [string, string]);
      const b = bundle('gen/Huge.java', 'fp-huge', defs, refs);
      await store.pushFileBundles('big/g', [b], [], { defKeys: new Map(), refKeys: new Map() });
      expect(await store.countRepoData('big/g')).toEqual({ files: 1, defs: 25_000, refs: 25_000, jobs: 0 });
      expect((await store.getRegistryFiles('big/g')).get('gen/Huge.java')).toBe('fp-huge');
    } finally {
      await cleanup();
    }
  }, 120_000);

  it('openOrCreate is idempotent and safe under racing first-pushers; listRepos orders by recency', async () => {
    const { store, schema, cleanup } = await openTestRegistry();
    try {
      const { PostgresRegistryStore } = await import('../src/registry/postgres-registry-store');
      const { pgTestTarget } = await import('./helpers/pg-test-env');
      const { profile, password } = pgTestTarget(schema);
      const stores = await Promise.all(Array.from({ length: 6 }, () => PostgresRegistryStore.openOrCreate(profile, { password, max: 2 })));
      await Promise.all(stores.map((s) => s.close()));

      await store.ensureRepo('r/one', { graphDatabase: 'cg_one' });
      await new Promise((r) => setTimeout(r, 15));
      await store.ensureRepo('r/two', { graphDatabase: 'cg_two', gitRemote: 'git@x:r/two.git', defaultBranch: 'main' });
      const repos = await store.listRepos();
      expect(repos.map((r) => r.repo_id)).toEqual(['r/two', 'r/one']);
      expect(repos[0]!.git_remote).toBe('git@x:r/two.git');
      expect(await store.getRepoHeadSha('r/one')).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('dropDatabase removes the registry schema; reads then classify as not-found', async () => {
    const { store, cleanup } = await openTestRegistry();
    try {
      await store.dropDatabase();
      const { isNotFound } = await import('../src/storage/errors');
      await expect(store.listRepos()).rejects.toSatisfy((e: unknown) => isNotFound(e));
    } finally {
      await cleanup();
    }
  });
});
