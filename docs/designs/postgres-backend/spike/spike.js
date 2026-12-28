'use strict';
// P0 spike: throwaway. Usage: node spike.js <label> <url> [rows]
const { Client, Pool, types } = require('pg');
const { from: copyFrom } = require('pg-copy-streams');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const [label, url, rowsArg] = process.argv.slice(2);
const ROWS = Number(rowsArg || 200000);
const results = [];
const rec = (id, status, detail) => { results.push({ id, status, detail }); console.log(`[${label}] ${id} ${status} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`); };
const rnd = (n) => crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
const now = () => Number(process.hrtime.bigint() / 1000000n);

async function withClient(fn) { const c = new Client({ connectionString: url }); await c.connect(); try { return await fn(c); } finally { await c.end(); } }
async function schema(c, name) { await c.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`); await c.query(`CREATE SCHEMA ${name}`); }

async function t1_types() {
  await withClient(async (c) => {
    const r = await c.query(`SELECT 9007199254740993::int8 AS big, 5::int8 AS small, '\\x0102'::bytea AS b, now()::timestamptz AS ts, 'x'::text AS t`);
    const row = r.rows[0];
    rec('T1.default-int8', typeof row.big === 'string' ? 'INFO' : 'INFO', `int8 default parses as ${typeof row.big} (${row.big}); bytea=${Buffer.isBuffer(row.b)}; timestamptz=${row.ts instanceof Date}`);
  });
  const c = new Client({ connectionString: url, types: { getTypeParser: (oid, fmt) => oid === 20 ? (v) => { const n = Number(v); if (!Number.isSafeInteger(n)) throw new Error('int8 beyond 2^53: ' + v); return n; } : types.getTypeParser(oid, fmt) } });
  await c.connect();
  try { const r = await c.query('SELECT 5::int8 AS a'); rec('T1.per-client-types', typeof r.rows[0].a === 'number' ? 'PASS' : 'FAIL', 'per-client parser yields number'); try { await c.query('SELECT 9007199254740993::int8'); rec('T1.unsafe-int-guard', 'FAIL', 'no throw'); } catch (e) { rec('T1.unsafe-int-guard', 'PASS', 'guard throws on >2^53'); } } finally { await c.end(); }
}

async function t2_copy_pgbouncer() {
  await withClient(async (c) => {
    await schema(c, 'p0_t2');
    await c.query('CREATE TABLE p0_t2.target(a int PRIMARY KEY, b text)');
    // one transaction: temp table + COPY + merge
    await c.query('BEGIN');
    await c.query('CREATE TEMP TABLE stage(a int, b text) ON COMMIT DROP');
    const lines = []; for (let i = 0; i < 50000; i++) lines.push(`${i}\tv${i}\n`);
    await pipeline(Readable.from(lines.join('')), c.query(copyFrom('COPY stage FROM STDIN')));
    await c.query('INSERT INTO p0_t2.target SELECT * FROM stage ON CONFLICT (a) DO UPDATE SET b = EXCLUDED.b');
    await c.query('COMMIT');
    const n = (await c.query('SELECT count(*)::int n FROM p0_t2.target')).rows[0].n;
    rec('T2.copy-temp-merge-one-txn', n === 50000 ? 'PASS' : 'FAIL', `rows=${n}`);
    // temp table across txns must not be relied on
    await c.query('CREATE TEMP TABLE keep(a int)');
    let across = 'persisted';
    try { await c.query('INSERT INTO keep VALUES (1)'); } catch (e) { across = 'lost:' + e.code; }
    rec('T2.temp-table-across-statements', 'INFO', across);
    await c.query('DROP SCHEMA p0_t2 CASCADE');
  });
  // session state leak test: session SET vs SET LOCAL across pooled clients
  const pool = new Pool({ connectionString: url, max: 8 });
  try {
    await pool.query('CREATE SCHEMA IF NOT EXISTS p0_sa'); await pool.query('CREATE SCHEMA IF NOT EXISTS p0_sb');
    await pool.query('CREATE TABLE IF NOT EXISTS p0_sa.t(v text)'); await pool.query('CREATE TABLE IF NOT EXISTS p0_sb.t(v text)');
    await pool.query("DELETE FROM p0_sa.t"); await pool.query("DELETE FROM p0_sb.t");
    await pool.query("INSERT INTO p0_sa.t VALUES ('A')"); await pool.query("INSERT INTO p0_sb.t VALUES ('B')");
    let leaks = 0, total = 200;
    await Promise.all(Array.from({ length: total }, async (_, i) => {
      const want = i % 2 ? 'B' : 'A'; const sch = i % 2 ? 'p0_sb' : 'p0_sa';
      const c = await pool.connect();
      try { await c.query(`SET search_path = ${sch}`); await new Promise((r) => setTimeout(r, Math.random() * 5)); const r = await c.query('SELECT v FROM t'); if (r.rows[0]?.v !== want) leaks++; } catch (e) { leaks++; } finally { c.release(); }
    }));
    rec('T2.session-search_path', 'INFO', `${leaks}/${total} wrong-schema or failed reads with session SET (nonzero is expected via transaction pooling)`);
    let ok = 0;
    await Promise.all(Array.from({ length: total }, async (_, i) => {
      const want = i % 2 ? 'B' : 'A'; const sch = i % 2 ? 'p0_sb' : 'p0_sa';
      const c = await pool.connect();
      try { await c.query('BEGIN'); await c.query(`SET LOCAL search_path = ${sch}`); const r = await c.query('SELECT v FROM t'); await c.query('COMMIT'); if (r.rows[0]?.v === want) ok++; } catch (e) { try { await c.query('ROLLBACK'); } catch {} } finally { c.release(); }
    }));
    rec('T2.set-local-search_path', ok === total ? 'PASS' : 'FAIL', `${ok}/${total} correct`);
    // schema-qualified
    let q = 0;
    await Promise.all(Array.from({ length: total }, async (_, i) => { const sch = i % 2 ? 'p0_sb' : 'p0_sa'; const r = await pool.query(`SELECT v FROM ${sch}.t`); if (r.rows[0].v === (i % 2 ? 'B' : 'A')) q++; }));
    rec('T2.schema-qualified', q === total ? 'PASS' : 'FAIL', `${q}/${total} correct`);
    await pool.query('DROP SCHEMA p0_sa CASCADE'); await pool.query('DROP SCHEMA p0_sb CASCADE');
  } finally { await pool.end(); }
}

async function t3_claim_race() {
  const setup = new Client({ connectionString: url }); await setup.connect();
  await schema(setup, 'p0_t3');
  await setup.query('CREATE TABLE p0_t3.repos(id int PRIMARY KEY, epoch int NOT NULL, active text)');
  await setup.query('INSERT INTO p0_t3.repos VALUES (1,0,NULL)');
  const N = 30;
  const pool = new Pool({ connectionString: url, max: N });
  let winners = 0;
  await Promise.all(Array.from({ length: N }, async (_, i) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query('SELECT epoch, active FROM p0_t3.repos WHERE id = 1 FOR UPDATE');
      if (r.rows[0].active === null) { await c.query('UPDATE p0_t3.repos SET epoch = epoch + 1, active = $1 WHERE id = 1', ['job' + i]); winners++; }
      await c.query('COMMIT');
    } catch (e) { try { await c.query('ROLLBACK'); } catch {} } finally { c.release(); }
  }));
  const fin = (await setup.query('SELECT epoch FROM p0_t3.repos')).rows[0].epoch;
  rec('T3.FOR-UPDATE-claim', winners === 1 && fin === 1 ? 'PASS' : 'FAIL', `winners=${winners}, epoch=${fin}`);
  // predicated update without FOR UPDATE: READ COMMITTED re-evaluation
  await setup.query("UPDATE p0_t3.repos SET epoch = 0, active = NULL");
  let w2 = 0;
  await Promise.all(Array.from({ length: N }, async () => { const r = await pool.query("UPDATE p0_t3.repos SET epoch = epoch + 1, active = 'x' WHERE id = 1 AND epoch = 0"); w2 += r.rowCount; }));
  rec('T3.predicated-update-reeval', w2 === 1 ? 'PASS' : 'FAIL', `winners=${w2} (READ COMMITTED re-evaluates the predicate after the lock wait)`);
  // ambiguous commit simulation: statement_timeout on COMMIT not simulated; record serialization behaviour
  const a = new Client({ connectionString: url }), b = new Client({ connectionString: url }); await a.connect(); await b.connect();
  await a.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); await b.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
  await a.query('SELECT epoch FROM p0_t3.repos WHERE id=1'); await b.query('SELECT epoch FROM p0_t3.repos WHERE id=1');
  await a.query('UPDATE p0_t3.repos SET epoch = epoch + 1 WHERE id=1');
  let code = 'none'; const bp = b.query('UPDATE p0_t3.repos SET epoch = epoch + 1 WHERE id=1').catch((e) => { code = e.code; });
  await a.query('COMMIT'); await bp; try { await b.query('COMMIT'); } catch (e) { code = code === 'none' ? e.code : code; }
  rec('T3.serializable-conflict-code', 'INFO', `second writer SQLSTATE=${code} (40001 expected)`);
  await a.end(); await b.end(); await pool.end();
  await setup.query('DROP SCHEMA p0_t3 CASCADE'); await setup.end();
}

async function t4_collation() {
  await withClient(async (c) => {
    const samples = ['ÀÉÎÕÜ', 'İstanbul', 'ΑΣΣ', 'Straße', 'ǄǅǆΩ', 'ÆØÅ', 'ABC_def', '日本語ABC', 'Ⓐ'];
    const col = (await c.query("SELECT datcollate FROM pg_database WHERE datname = current_database()")).rows[0].datcollate;
    const out = {};
    for (const [name, expr] of [['default', 'lower($1)'], ['C', 'lower($1 COLLATE "C")'], ['C.UTF-8', 'lower($1 COLLATE "C.UTF-8")'], ['unicode', 'lower($1 COLLATE "unicode")']]) {
      let agree = 0, diff = [];
      try { for (const s of samples) { const r = (await c.query(`SELECT ${expr} AS v`, [s])).rows[0].v; if (r === s.toLowerCase()) agree++; else diff.push(s + '→' + r + ' vs JS ' + s.toLowerCase()); } out[name] = `${agree}/${samples.length} agree with JS; diffs: ${diff.join(' | ') || 'none'}`; } catch (e) { out[name] = 'unavailable: ' + e.message; }
    }
    rec('T4.lower-vs-JS', 'INFO', { dbCollate: col, ...out });
    // ordering
    const strs = ['a', 'B', '_x', 'Z', '\uE000', '\uFF5E', '\u{1F600}', 'é', 'e', 'E'];
    const js16 = [...strs].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    const bytes = [...strs].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
    const pgC = (await c.query('SELECT s FROM unnest($1::text[]) s ORDER BY s COLLATE "C"', [strs])).rows.map((r) => r.s);
    const pgDef = (await c.query('SELECT s FROM unnest($1::text[]) s ORDER BY s', [strs])).rows.map((r) => r.s);
    const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    rec('T4.order-C-vs-bytes', eq(pgC, bytes) ? 'PASS' : 'FAIL', `PG "C" == UTF-8 byte order: ${eq(pgC, bytes)}`);
    rec('T4.order-JS-vs-bytes', eq(js16, bytes) ? 'INFO' : 'INFO', `JS < order == byte order: ${eq(js16, bytes)} (astral/U+E000-FFFF differ if false)`);
    rec('T4.order-default-vs-bytes', eq(pgDef, bytes) ? 'INFO' : 'INFO', `default collation == byte order: ${eq(pgDef, bytes)}`);
  });
}

async function t5_btree() {
  await withClient(async (c) => {
    await schema(c, 'p0_t5');
    await c.query('CREATE TABLE p0_t5.nodes(id text COLLATE "C" PRIMARY KEY, name text COLLATE "C", qn text COLLATE "C", fp text COLLATE "C", line int, sig text)');
    await c.query('CREATE INDEX ON p0_t5.nodes(name)'); await c.query('CREATE INDEX ON p0_t5.nodes(qn)');
    await c.query('CREATE INDEX ON p0_t5.nodes(fp, line)'); await c.query('CREATE INDEX ON p0_t5.nodes(name) INCLUDE (sig)');
    const probe = async (col, size) => { const v = { id: 'function:' + rnd(32), name: 'n', qn: 'q', fp: 'f', line: 1, sig: 's' }; v[col] = rnd(size); try { await c.query('INSERT INTO p0_t5.nodes VALUES ($1,$2,$3,$4,$5,$6)', [v.id, v.name, v.qn, v.fp, v.line, v.sig]); return 'ok'; } catch (e) { return e.code + ':' + e.message.slice(0, 70); } };
    const table = {};
    for (const col of ['name', 'qn', 'fp', 'sig']) { table[col] = {}; for (const size of [2000, 2600, 2700, 2800, 4000]) table[col][size] = await probe(col, size); }
    rec('T5.incompressible-text-index-limits', 'INFO', table);
    // compressible text, same sizes
    const cprobe = async (size) => { try { await c.query('INSERT INTO p0_t5.nodes VALUES ($1,$2,$3,$4,$5,$6)', ['function:' + rnd(32), 'a'.repeat(size), 'q', 'f', 1, 's']); return 'ok'; } catch (e) { return e.code; } };
    rec('T5.compressible-name', 'INFO', { 4000: await cprobe(4000), 20000: await cprobe(20000) });
    rec('T5.node-id-width', 'INFO', `generateNodeId = kind + ':' + 32 hex (<= ~50 bytes)`);
    await c.query('DROP SCHEMA p0_t5 CASCADE');
  });
}

async function t6_fk() {
  const NODES = Math.min(ROWS, 200000), EDGES = ROWS * 5 > 1000000 ? 1000000 : ROWS * 5;
  const variants = { noFK: '', immediate: ', CONSTRAINT fk FOREIGN KEY (target) REFERENCES %S.nodes(id)', deferred: ', CONSTRAINT fk FOREIGN KEY (target) REFERENCES %S.nodes(id) DEFERRABLE INITIALLY DEFERRED' };
  const timing = {};
  for (const [name, fk] of Object.entries(variants)) {
    await withClient(async (c) => {
      const s = 'p0_t6_' + name.toLowerCase(); await schema(c, s);
      await c.query(`CREATE TABLE ${s}.nodes(id text COLLATE "C" PRIMARY KEY, name text, fp text)`);
      await c.query(`CREATE TABLE ${s}.edges(id text COLLATE "C" NOT NULL, target text COLLATE "C" NOT NULL, kind text COLLATE "C" NOT NULL, line_key int NOT NULL, col_key int NOT NULL, PRIMARY KEY(id,target,kind,line_key,col_key), CONSTRAINT src FOREIGN KEY (id) REFERENCES ${s}.nodes(id) ON DELETE CASCADE ${fk.replace('%S', s)})`);
      await c.query(`CREATE INDEX ON ${s}.edges(target, kind)`);
      await c.query(`INSERT INTO ${s}.nodes SELECT 'function:'||md5(g::text), 'n'||g, 'f'||(g%1000) FROM generate_series(1,${NODES}) g`);
      const t0 = now(); const B = 5000;
      for (let off = 0; off < EDGES; off += B) {
        await c.query('BEGIN');
        await c.query(`INSERT INTO ${s}.edges SELECT 'function:'||md5((1+(g%${NODES}))::text), 'function:'||md5((1+((g::bigint*7919)%${NODES}))::text), 'calls', g%500, 0 FROM generate_series($1::int,$2::int) g ON CONFLICT DO NOTHING`, [off + 1, Math.min(off + B, EDGES)]);
        await c.query('COMMIT');
      }
      timing[name] = `${EDGES} edge rows in ${now() - t0} ms`;
      if (name !== 'noFK') {
        // late-bound target in its own transaction
        let late = 'ok'; try { await c.query('BEGIN'); await c.query(`INSERT INTO ${s}.edges VALUES ('function:'||md5('1'), 'function:missing', 'calls', 1, 1)`); await c.query('COMMIT'); } catch (e) { late = e.code; try { await c.query('ROLLBACK'); } catch {} }
        // delete node that has incoming edges from other nodes, without removing edges first
        let del = 'ok'; try { await c.query('BEGIN'); await c.query(`DELETE FROM ${s}.nodes WHERE id = 'function:'||md5('7919')`); await c.query('COMMIT'); } catch (e) { del = e.code; try { await c.query('ROLLBACK'); } catch {} }
        let del2 = 'ok'; try { await c.query('BEGIN'); await c.query(`DELETE FROM ${s}.edges WHERE target = 'function:'||md5('7919')`); await c.query(`DELETE FROM ${s}.nodes WHERE id = 'function:'||md5('7919')`); await c.query('COMMIT'); } catch (e) { del2 = e.code; try { await c.query('ROLLBACK'); } catch {} }
        rec('T6.' + name + '.semantics', 'INFO', { lateBoundTargetCommit: late, deleteNodeWithIncomingEdges: del, deleteIncomingEdgesThenNodeSameTxn: del2 });
      }
      await c.query(`DROP SCHEMA ${s} CASCADE`);
    });
  }
  rec('T6.insert-throughput', 'INFO', timing);
}

async function t7_keyset() {
  await withClient(async (c) => {
    await schema(c, 'p0_t7');
    await c.query('CREATE TABLE p0_t7.nodes(id text COLLATE "C" PRIMARY KEY, kind text, name text, qn text, fp text, lang text, sl int, el int, sc int, ec int, doc text, sig text, vis text, flags text, fs int, ua bigint)');
    const t0 = now();
    await c.query(`INSERT INTO p0_t7.nodes SELECT 'function:'||md5(g::text), 'function', 'name_'||g, 'pkg.mod.Class.name_'||g, 'src/dir'||(g%900)||'/file'||(g%9000)||'.ts', 'typescript', g%5000, g%5000+9, 0, 1, repeat('doc ',12), 'name_'||g||'(a: string, b: number): void', 'public', 'x', g%300, extract(epoch from now())::bigint FROM generate_series(1,${ROWS}) g`);
    rec('T7.load', 'INFO', `${ROWS} rows loaded server-side in ${now() - t0} ms`);
  });
  // keyset pagination, via one client (and in a txn-free manner as the pooler requires)
  const c = new Client({ connectionString: url }); await c.connect();
  let last = '', n = 0; const PAGE = 20000; const t1 = now(); let pages = 0;
  for (;;) { const r = await c.query('SELECT * FROM p0_t7.nodes WHERE id > $1 ORDER BY id LIMIT $2', [last, PAGE]); if (!r.rows.length) break; n += r.rows.length; last = r.rows[r.rows.length - 1].id; pages++; }
  const ms = now() - t1;
  rec('T7.keyset-scan', n === ROWS ? 'PASS' : 'FAIL', { rows: n, pages, ms, rowsPerSec: Math.round(n / (ms / 1000)), heapMB: Math.round(process.memoryUsage().heapUsed / 1e6) });
  await c.query('DROP SCHEMA p0_t7 CASCADE'); await c.end();
}

async function t8_text() {
  await withClient(async (c) => {
    const r = await c.query("SELECT to_tsvector('simple', 'foo_bar a.b.c camelCaseName HTTPServer2 pkg::Class->method') v");
    rec('T8.simple-tokens', 'INFO', r.rows[0].v);
    const ext = await c.query("SELECT name FROM pg_available_extensions WHERE name IN ('pg_trgm','pg_cron') ORDER BY 1");
    rec('T8.extensions-available', 'INFO', ext.rows.map((x) => x.name));
    try { await c.query('CREATE EXTENSION IF NOT EXISTS pg_trgm'); rec('T8.pg_trgm-create', 'PASS', 'created'); } catch (e) { rec('T8.pg_trgm-create', 'FAIL', e.message); }
    let big = 'ok'; try { await c.query("SELECT to_tsvector('simple', string_agg('w'||g, ' ')) FROM generate_series(1,400000) g"); } catch (e) { big = e.code + ':' + e.message.slice(0, 80); }
    rec('T8.tsvector-1MB-limit', 'INFO', big);
    let trunc = 'ok'; try { await c.query("SELECT to_tsvector('simple', left(string_agg('w'||g, ' '), 200000)) FROM generate_series(1,400000) g"); } catch (e) { trunc = e.code; }
    rec('T8.tsvector-left-truncation', trunc === 'ok' ? 'PASS' : 'FAIL', trunc);
    const v = (await c.query('SHOW server_version')).rows[0].server_version;
    rec('T0.server_version', 'INFO', v);
  });
}

(async () => {
  const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
  const tests = { t1_types, t2_copy_pgbouncer, t3_claim_race, t4_collation, t5_btree, t6_fk, t7_keyset, t8_text };
  for (const [name, fn] of Object.entries(tests)) {
    if (only && !only.includes(name.split('_')[0])) continue;
    try { await fn(); } catch (e) { rec(name, 'ERROR', e.stack.split('\n').slice(0, 3).join(' | ')); }
  }
  require('fs').writeFileSync(`/tmp/claude-502/p0/results-${label}.json`, JSON.stringify(results, null, 2));
})();
