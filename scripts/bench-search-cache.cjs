/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * npm run build && node scripts/bench-search-cache.cjs [nodeCount]
 * Real disk SQLite/FTS5 with synthetic graph rows. No Spanner, network or
 * inference. Timings include opening and querying each independent shim.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { SearchShim } = require('../dist/db/search-shim');
const n = Number(process.argv[2] ?? 250_000);
assert.ok(Number.isSafeInteger(n) && n >= 10);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-bench-'));
const generation = 'ready:' + randomUUID();
const fileOrder = Array.from({length: Math.ceil(n / 10)}, (_, i) => 'src/bucket-' + i + '.ts');
const rows = Array.from({length: n}, (_, i) => ({
  id: 'function:' + i, kind: 'function', name: 'resolvePayment' + (i % 10000),
  qualified_name: 'Module' + Math.floor(i / 10) + '.resolvePayment' + (i % 10000),
  file_path: fileOrder[Math.floor(i / 10)], language: 'typescript', start_line: 1 + 4 * (i % 10),
  end_line: 4 + 4 * (i % 10), start_column: 0, end_column: 1, docstring: 'Submit payment for order ' + i,
  signature: 'resolvePayment' + (i % 10000) + '(request: Request)', visibility: 'public',
  is_exported: true, is_async: false, is_static: false, is_abstract: false,
  decorators: null, type_parameters: null, return_type: null, file_seq: i % 10, updated_at: 1,
}));
let loads = 0, verifies = 0;
const source = {
  resource: 'synthetic-graph',
  verify: async () => { verifies++; return generation; },
  load: async () => { loads++; return { rows, fileOrder }; }
};
async function run() {
  const begin = performance.now();
  const shim = await SearchShim.attach(source);
  const attachMs = performance.now() - begin;
  try {
    const answers = ['resolvePayment3', 'resolvePayment7', 'resolvePayment9'].map(
      (q) => shim.qb.searchNodes(q, { limit: 10 }));
    assert.ok(answers.every((a) => a.length > 0));
    const digest = createHash('sha256').update(JSON.stringify(answers)).digest('hex');
    return { attachMs, withSearchMs: performance.now() - begin, digest };
  } finally { shim.close(); }
}

(async () => {
  process.env.SPANNERCG_SHIM_DISK = '1';
  delete process.env.SPANNERCG_SEARCH_CACHE_DIR;
  const baseline = await run();
  process.env.SPANNERCG_SEARCH_CACHE_DIR = dir;
  process.env.SPANNERCG_SEARCH_CACHE_SCOPE = 'fixture';
  const populate = await run();
  const warm = [];
  for (let i = 0; i < 5; i++) warm.push(await run());
  assert.equal(loads, 2);
  for (const r of [populate, ...warm]) assert.equal(r.digest, baseline.digest);
  const median = warm.map((r) => r.withSearchMs).sort((a,b) => a-b)[2];
  console.log(JSON.stringify({ rows: n, baseline, populate, warm, loads, verifies,
    medianWarmWithSearchMs: median, relative: baseline.withSearchMs / median,
    bytes: fs.readdirSync(dir).reduce((sum,f) => sum + fs.statSync(path.join(dir,f)).size, 0)
  }, null, 2));
})().finally(() => fs.rmSync(dir, {recursive:true, force:true})).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
