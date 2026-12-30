/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase } from '../src/db/sqlite-adapter';
import { hydrateSegments, segmentEncoder } from '../src/db/segment-codec';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const close: Array<{close(): void}> = [];
afterEach(() => { vi.unstubAllEnvs(); for (const item of close.splice(0)) item.close(); });

function fixture() {
  const { db } = createDatabase(':memory:');
  close.push(db);
  db.exec(readFileSync(join(__dirname, '../src/db/schema.sql'), 'utf8'));
  const qb = new QueryBuilder(db);
  for (const id of ['a', 'b']) {
    const filePath = id + '.ts';
    qb.upsertFile({ path: filePath, contentHash: hash(id), size: 1, indexedAt: 2, modifiedAt: 1, nodeCount: 1, language: 'typescript' });
    qb.insertNode({ id, kind: 'function', language: 'typescript', name: 'getValue', qualifiedName: 'getValue', filePath,
      startLine: 1, startColumn: 0, endLine: 2, endColumn: 1, updatedAt: 3 });
  }
  db.exec(`
    INSERT INTO edges(source,target,kind,line,col,provenance) VALUES ('a','b','calls',3,4,'test'), ('a','b','calls',NULL,NULL,NULL);
    INSERT INTO unresolved_refs(from_node_id,reference_name,reference_kind,line,col,file_path,status,name_tail)
      VALUES ('a','x.y','call',8,6,'a.ts','failed','y'), ('a','x.y','call',8,6,'a.ts','failed','y');`);
  const store = new Map<string, string>();
  const encode = segmentEncoder(db, obj => {
    const data = JSON.stringify(obj), key = hash(data);
    store.set(key, data);
    return key;
  });
  const get = (k: string) => JSON.parse(store.get(k)!);
  return { db, qb, encode, get, a: encode('a.ts', 'a'), b: encode('b.ts') };
}

it('restores cross-file relationships, exact search ties, duplicate failures and verified bodies into a pinned snapshot', async () => {
  const { db, qb, a, b, get } = fixture();
  const snap = hydrateSegments([a, b], { head: '1' }, get);
  close.push(snap);
  expect(await snap.getMetadata('head')).toBe('1');
  expect(await snap.getUnresolvedReferencesCount()).toBe(0); // both failures remain available to retry
  expect(await snap.getFileContents(['a.ts', 'b.ts'])).toEqual(new Map([['a.ts', 'a']]));
  expect(await snap.searchNodes('getValue')).toEqual(qb.searchNodes('getValue'));
  expect(await snap.findNodesByExactName(['getValue'])).toEqual(qb.findNodesByExactName(['getValue']));
  expect(await snap.getOutgoingEdges('a')).toEqual(qb.getOutgoingEdges('a'));
  expect(await snap.getIncomingEdges('b')).toEqual(qb.getIncomingEdges('b'));
  for (const table of ['nodes','files','unresolved_refs','name_segment_vocab']) {
    const sql = 'SELECT * FROM ' + table;
    expect(snap.db.prepare(sql).all()).toEqual(db.prepare(sql).all());
  }
  await expect(snap.setMetadata('head','2')).rejects.toThrow(/readonly/);
});

it('preserves non-lexical manifest order when an exact or ranked result limit cuts a tie', async () => {
  const { a, b, get } = fixture();
  const snap = hydrateSegments([b, a], {}, get);
  close.push(snap);
  expect((await snap.findNodesByExactName(['getValue'], { limit: 1 }))[0]?.node.id).toBe('b');
  expect((await snap.searchNodes('getValue', { limit: 1 }))[0]?.node.id).toBe('b');
});

it('reuses graph bytes after a relocation and site bytes after an edge-only change', () => {
  const { db, a, encode } = fixture();
  db.exec(`UPDATE nodes SET start_line=start_line+2,end_line=end_line+2,updated_at=50;
    UPDATE edges SET line=line+2; UPDATE unresolved_refs SET line=line+2`);
  const shifted = encode('a.ts', 'a');
  expect(shifted.graph).toBe(a.graph);
  expect(shifted.sites).not.toBe(a.sites);
  db.exec("UPDATE edges SET provenance='compiler'");
  const changed = encode('a.ts', 'a');
  expect(changed.sites).toBe(shifted.sites);
  expect(changed.graph).not.toBe(a.graph);
});

it('rejects corrupt source, mismatched cardinality, duplicate owners and absent endpoints', () => {
  const { encode, a, b, get } = fixture();
  expect(() => encode('a.ts', 'b')).toThrow(/hash/);
  expect(() => hydrateSegments([{ ...a, contentHash: hash('x') }, b], {}, get)).toThrow(/hash/);
  expect(() => hydrateSegments([{ ...a, sites: b.sites }, b], {}, get)).toThrow(/sites/);
  expect(() => hydrateSegments([a, b, a], {}, get)).toThrow(/UNIQUE/);
  const broken = get(a.graph);
  broken[2][0].pop();
  expect(() => hydrateSegments([a, b], {}, k => k === a.graph ? broken : get(k))).toThrow(/Malformed segment row/);
  expect(() => hydrateSegments([a], {}, get)).toThrow(/FOREIGN KEY/);
});

it('reuses suffix fragments across insertions while enforcing the combined expansion limit', async () => {
  vi.stubEnv('SPANNERCG_BLOCK_KIB','0');
  const { fragment } = await import('../src/db/segment-fragments');
  const { unpack } = await import('../src/db/graph-segments');
  const { deflateRawSync } = await import('node:zlib');
  const objects = new Map<string,string>();
  const put = (bytes: Buffer) => {
    const payload = deflateRawSync(bytes).toString('base64');
    const key = hash(payload);
    objects.set(key, payload);
    return key;
  };
  const source = Array.from({length:4000}, (_,i) => 'π𐀀' + hash(String(i))).join('\n');
  const first = fragment(source,false,put);
  const second = fragment('inserted\n' + source,false,put);
  expect(first).not.toBe(second);
  expect(first.split(':').length).toBeGreaterThan(3);
  expect(first.split(':').slice(1)).toEqual(second.split(':').slice(1));
  const bytes = Buffer.byteLength(JSON.stringify(source));
  expect(unpack(objects,first,bytes).value).toBe(source);
  expect(unpack(objects,second,bytes+100).value).toBe('inserted\n' + source);
  expect(() => unpack(objects,first,bytes-1)).toThrow();
  objects.delete(first.split(':')[1]!);
  expect(() => unpack(objects,first,bytes)).toThrow(/Missing/);
});

it.each([64,256,1024])('reassembles deterministic %i KiB target blocks with no natural cuts', async kib => {
  vi.stubEnv('SPANNERCG_BLOCK_KIB',String(kib));
  const {fragment,assemble} = await import('../src/db/segment-fragments');
  const source = 'x'.repeat(4*kib*1024) + 'λ';
  const blocks = new Map<string,Buffer>();
  const encode = () => fragment(source,false,b => {
    const key = createHash('sha256').update(b).digest('hex');
    blocks.set(key,b);
    return key;
  });
  const ref = encode();
  expect(ref).toContain(':');
  expect(encode()).toBe(ref);
  expect(assemble(ref,id=>blocks.get(id)!)).toBe(source);
  vi.stubEnv('SPANNERCG_BLOCK_KIB','typo');
  expect(encode).toThrow(/block size/);
});

it('keeps retry order and checks dangling targets beyond a full batch', () => {
  const { db, encode, get, b } = fixture();
  const insert = db.prepare("INSERT INTO unresolved_refs(from_node_id,reference_name,reference_kind,line,col,file_path) VALUES ('a',?,'call',1,2,'a.ts')");
  for (let i = 0; i < 257; i++) insert.run('symbol' + i);
  const a = encode('a.ts');
  const snap = hydrateSegments([a, b], {}, get);
  close.push(snap);
  const sql = 'SELECT * FROM unresolved_refs ORDER BY id';
  expect(snap.db.prepare(sql).all()).toEqual(db.prepare(sql).all());
  expect(snap.db.pragma('foreign_keys', {simple: true})).toBe(1);
  expect(() => hydrateSegments([a], {}, get)).toThrow(/FOREIGN KEY/);
});
