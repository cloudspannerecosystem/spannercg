/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { SpannerStore } from '../src/db/spanner-store';

const node = {
  id: '1', kind: 'function', name: 'run', qualified_name: 'app.run', file_path: 'a.ts',
  language: 'typescript', start_line: 1, end_line: 2, start_column: 0, end_column: 5,
  docstring: 'é "test"\n', signature: null, visibility: null, is_exported: true,
  is_async: false, is_static: null, is_abstract: false, decorators: '["tag"]',
  type_parameters: null, return_type: null, file_seq: 0, updated_at: 123,
};
const ddl = readFileSync('docs/examples/search-row-v1.sql', 'utf8');
const columns = ddl.match(/JSON_ARRAY\(([^)]+)\)/)![1]!.split(',').map(c => c.trim());
const packed = JSON.stringify(columns.map(key => node[key as keyof typeof node]));

function reader(rows: unknown[], repoId?: string) {
  const read = vi.fn(async () => [rows]);
  const table = vi.fn(() => ({ read }));
  const q = vi.fn(async () => [node]);
  const positions = new Map<string, number[][]>();
  const store: SpannerStore = Object.assign(Object.create(SpannerStore.prototype), {
    profile: { backend: 'cloud' }, db: { table }, repoId, q, positions, covered: new Set<string>(),
    getMetadata: async () => null, projectNameTokens: new Set<string>(),
  });
  return { store, read, table, q, positions };
}

afterEach(() => vi.unstubAllEnvs());

it('preserves every field and score with the generated column, including in a pool', async () => {
  vi.stubEnv('SPANNERCG_SEARCH_ROW_V1', '0');
  const plain = reader([node]);
  const expected = await plain.store.searchNodes('run');
  expect(expected).toHaveLength(1);
  expect(plain.read).toHaveBeenCalledWith(expect.objectContaining({ all: true, columns }));
  vi.stubEnv('SPANNERCG_SEARCH_ROW_V1', '1');
  const { store, table, read, q } = reader([{ search_row_v1: packed }], 'org/repo');
  expect(await store.searchNodes('run')).toEqual(expected);
  expect(table).toHaveBeenCalledWith('pool_nodes');
  expect(read).toHaveBeenCalledWith(expect.objectContaining({
    ranges: [{ startClosed: ['org/repo'], endClosed: ['org/repo'] }],
    columns: ['search_row_v1'],
  }));
  expect(q).not.toHaveBeenCalled();
});

it.each([null, 'bad', '[]', packed.replace('123]', '9007199254740993]')])(
  'retries the entire snapshot on an unusable packed row (%#)', async bad => {
    vi.stubEnv('SPANNERCG_SEARCH_ROW_V1', '1');
    const { store, q } = reader([{ search_row_v1: packed.replace('run', 'old') }, { search_row_v1: bad }]);
    expect(await store.hasSearchShim()).toBe(true);
    expect(q).toHaveBeenCalledWith(`SELECT ${columns.join(', ')} FROM nodes`);
    expect(await store.getNodesByName('old')).toEqual([]);
    expect(await store.getNodesByName('run')).toHaveLength(1);
  }
);

it('keeps exact ranking on databases without the optional column', async () => {
  vi.stubEnv('SPANNERCG_SEARCH_ROW_V1', '1');
  const { store, q, read } = reader([]);
  read.mockRejectedValueOnce(Object.assign(new Error('column not found'), { code: 5 }));
  expect(await store.hasSearchShim()).toBe(true);
  expect(q).toHaveBeenCalledOnce();
});

it('does not retry an expired read as a second full scan', async () => {
  const { store, q, read } = reader([]);
  read.mockRejectedValueOnce(Object.assign(new Error('deadline'), { code: 4 }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await store.hasSearchShim()).toBe(false);
    expect(q).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it('reconstructs both endpoints before indexing packed search rows', async () => {
  vi.stubEnv('SPANNERCG_SEARCH_ROW_V1', '1');
  const anchor = (1 - 2 ** 31) * 1024;
  const encoded = {...node, start_line: anchor, end_line: anchor + 1024};
  const row = JSON.stringify(columns.map(key => encoded[key as keyof typeof encoded]));
  const {store, positions, q} = reader([{search_row_v1: row}], 'org/repo');
  positions.set('a.ts', [[anchor, 29, 2], [anchor + 1024, 32, 3]]);
  expect((await store.searchNodes('run'))[0]?.node).toMatchObject({
    startLine: 29, startColumn: 2, endLine: 32, endColumn: 8,
  });
  expect(q).not.toHaveBeenCalled();
});

it('closes the SQLite shim on eviction, including an in-flight build', async () => {
  const { store } = reader([node]);
  const close = vi.fn();
  Object.assign(store, {
    searchShimPromise: Promise.resolve({ close }),
    db: { close: vi.fn() }, client: { close: vi.fn() },
  });
  await store.close();
  expect(close).toHaveBeenCalledOnce();
});
