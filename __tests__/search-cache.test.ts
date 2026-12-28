/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SearchShim, type ShimNodeRow } from '../src/db/search-shim';
import { SpannerStore } from '../src/db/spanner-store';

const resource = 'projects/p/instances/i/databases/db';
const ready = () => 'ready:' + randomUUID();
const row = (id: string, name = 'charge'): ShimNodeRow => ({
  id, kind: 'function', name, qualified_name: name, file_path: id + '.ts',
  language: 'typescript', start_line: 1, end_line: 2, start_column: 0, end_column: 1,
  docstring: 'Charge invoice', signature: name + '()', visibility: 'public', is_exported: true,
  is_async: true, is_static: false, is_abstract: false, decorators: null, type_parameters: null,
  return_type: null, file_seq: 0, updated_at: 1,
});
const fixture = () => {
  const id = ready();
  return {
    resource,
    verify: vi.fn(async (): Promise<string | null> => id),
    load: vi.fn(async () => ({ rows: [row('a'), row('b')], fileOrder: ['b.ts', 'a.ts'] })),
  };
};
const handles: SearchShim[] = [];
async function open(source: Parameters<typeof SearchShim.attach>[0]) {
  const shim = await SearchShim.attach(source);
  handles.push(shim);
  return shim;
}
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-reuse-'));
  vi.stubEnv('SPANNERCG_SEARCH_CACHE_DIR', dir);
  vi.stubEnv('SPANNERCG_SEARCH_CACHE_SCOPE', 'reader-a');
  vi.stubEnv('SPANNERCG_NO_SEARCH_SHIM', '0');
});
afterEach(() => {
  for (const s of handles.splice(0)) s.close();
  fs.rmSync(dir, {recursive:true, force:true});
  vi.unstubAllEnvs();
});

describe.skipIf(!process.geteuid)('private search index reuse', () => {
  it('real FTS5 + ordering match a fresh index, two handles close independently, and disk opens read-only', async () => {
    const src = fixture();
    const {rows, fileOrder} = await src.load();
    const direct = SearchShim.build(rows, fileOrder);
    handles.push(direct);
    const first = await open(src);
    const second = await open(src);
    first.close();
    expect(src.load).toHaveBeenCalledTimes(2); // one control, one shared fill
    expect(second.qb.getNodesByName('charge')).toEqual(direct.qb.getNodesByName('charge'));
    for (const query of ['charge', 'charg', 'chrage', 'kind:function charge', 'invoice']) {
      expect(second.qb.searchNodes(query, {limit: 1})).toEqual(direct.qb.searchNodes(query, {limit: 1}));
    }
    expect(() => second.qb.setMetadata('malformed', 'write')).toThrow(/readonly/i);
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(fs.statSync(path.join(dir, files[0]!)).mode & 0o777).toBe(0o400);
  });

  it('replaces a generation atomically and isolates authorization and resource names', async () => {
    const src = fixture();
    const prior = await open(src);
    src.verify.mockResolvedValue(ready());
    src.load.mockResolvedValue({ rows: [row('c','refund')], fileOrder: ['c.ts'] });
    const next = await open(src);
    expect(prior.qb.getNodesByName('charge')).toHaveLength(2);
    expect(next.qb.getNodesByName('charge')).toHaveLength(0);
    expect(next.qb.getNodesByName('refund')).toHaveLength(1);
    expect(fs.readdirSync(dir)).toHaveLength(1);
    vi.stubEnv('SPANNERCG_SEARCH_CACHE_SCOPE', 'reader-b');
    await open(src);
    await open({...src, resource: 'omni@loopback/db'});
    expect(src.load).toHaveBeenCalledTimes(4);
    expect(fs.readdirSync(dir)).toHaveLength(3);
  });

  it('requires opt-in, a private directory, a complete projection and an immutable publication', async () => {
    const src = fixture();
    for (const id of [null, 'writing:' + randomUUID(), 'ready:bad']) {
      src.verify.mockResolvedValue(id);
      await open(src);
    }
    src.verify.mockResolvedValue(ready());
    await open({...src, load: async () => ({...await src.load(), cacheable: false})});
    await open({...src, resource: null});
    vi.stubEnv('SPANNERCG_SEARCH_CACHE_SCOPE', '');
    await open(src);
    vi.stubEnv('SPANNERCG_SEARCH_CACHE_SCOPE', 'reader');
    fs.chmodSync(dir, 0o755);
    await open(src);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(src.load).toHaveBeenCalledTimes(7);
  });

  it('coalesces concurrent builders and does not retain a failed build', async () => {
    const src = fixture();
    src.load.mockRejectedValueOnce(new Error('offline'));
    await expect(open(src)).rejects.toThrow('offline');
    expect(fs.readdirSync(dir)).toEqual([]);
    const handles = await Promise.all(Array.from({length:6}, () => open(src)));
    expect(handles.every((h) => h.qb.getNodesByName('charge').length === 2)).toBe(true);
    expect(src.load).toHaveBeenCalledTimes(2); // one failure, one success
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it('rejects incomplete snapshots and repairs both corrupt files and abandoned staging directories', async () => {
    const src = fixture();
    src.verify.mockResolvedValueOnce(ready());
    await open(src);
    expect(fs.readdirSync(dir)).toEqual([]);
    (await open(src)).close();
    const file = path.join(dir, fs.readdirSync(dir)[0]!);
    fs.chmodSync(file, 0o600);
    fs.truncateSync(file, 123);
    fs.chmodSync(file, 0o400);
    const lock = file.replace(/\.db$/, '.building');
    fs.mkdirSync(lock, {mode:0o700});
    fs.utimesSync(lock, 1, 1);
    expect((await open(src)).qb.getNodesByName('charge')).toHaveLength(2);
    expect(fs.readdirSync(dir)).toHaveLength(1);
    expect(src.load).toHaveBeenCalledTimes(4);
  });

  it('Spanner integration verifies latest projection access on a hit, refuses revoked readers', async () => {
    const publicationId = ready();
    const read = vi.fn(async () => [row('a')]);
    const probe = vi.fn(async () => [[row('a')]]);
    const make = () => Object.assign(Object.create(SpannerStore.prototype), {
      profile: {backend:'cloud', project:'p', instance:'i'}, db: {formattedName_: resource, run: probe, close: async () => {}},
      client: {close() {}}, getMetadata: async () => '["a.ts"]', q: read, generation: publicationId,
      projectNameTokens: new Set<string>(),
    }) as SpannerStore;
    const first = make(), second = make();
    expect(await first.hasSearchShim()).toBe(true);
    await first.close();
    expect(await second.hasSearchShim()).toBe(true);
    await second.close();
    expect(read).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ sql: expect.stringMatching(/SELECT .*docstring.* FROM nodes LIMIT 1/) }));
    probe.mockRejectedValueOnce(new Error('denied'));
    const denied = make();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await denied.hasSearchShim()).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
    } finally { errors.mockRestore(); await denied.close(); }
  });
});
