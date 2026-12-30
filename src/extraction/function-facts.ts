/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { CodeGraphPackageVersion } from '../mcp/version';

const limit = 8 << 20;
const digest = (key: string, bytes: Uint8Array) => createHash('sha256').update(key).update(bytes).digest('hex');

// Private to the local index. Never include compiler caches in project metadata
// or exported graph data. Evict by insertion order and treat failures as misses.
export function functionFacts(db?: SqliteDatabase) {
  if (!db || process.env.SPANNERCG_FUNCTIONS !== '1' || process.env.SPANNERCG_PERSIST_FUNCTIONS !== '1' ||
      CodeGraphPackageVersion === '0.0.0-unknown') return;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS function_facts(key TEXT UNIQUE, data BLOB, checksum TEXT);
      CREATE TRIGGER IF NOT EXISTS trim_function_facts AFTER INSERT ON function_facts BEGIN
        DELETE FROM function_facts WHERE rowid <= NEW.rowid - 9;
      END;`);
    const read = db.prepare('SELECT data,checksum FROM function_facts WHERE key=? AND length(data)<=?');
    const write = db.prepare('INSERT OR REPLACE INTO function_facts VALUES(?,?,?)');
    return {
      read(key: string) {
        try {
          const row = read.get(key,limit);
          if (row && row.checksum === digest(key,row.data))
            return inflateRawSync(row.data,{maxOutputLength:limit}).toString();
        } catch { /* recompute */ }
        return undefined;
      },
      write(key: string, text: string) {
        if (Buffer.byteLength(text) > limit) return;
        try {
          const bytes = deflateRawSync(text,{level:1});
          if (bytes.length <= limit) write.run(key,bytes,digest(key,bytes));
        } catch { /* optional cache */ }
      },
    };
  } catch { return; }
}
