/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { createHash } from 'node:crypto';
import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { CodeGraphPackageVersion } from '../mcp/version';
import { LRUCache } from '../resolution/lru-cache';
import type { ExtractionResult, Language } from '../types';
import { EXTRACTION_VERSION, symbolIdentity } from './extraction-version';
import { functionFacts } from './function-facts';
import { readGrammarWasmBytes } from './grammars';
import { getKernel, kernelRoutes, materializeKernelResult } from './kernel';

const CAPACITY = 512, MAX_BYTES = 128 * 1024;
const grammars = new Map<Language, Promise<string>>();
function grammarKey(language: Language): Promise<string> {
  if (!grammars.has(language)) grammars.set(language, readGrammarWasmBytes([language]).then(bytes => {
    const hash = createHash('sha256');
    for (const [lang, data] of Object.entries(bytes)) hash.update(lang).update(data);
    return hash.digest('hex');
  }));
  return grammars.get(language)!;
}

/** Local, pre-resolution facts only. Paths are significant because they enter node IDs.
 * Serialize before returning to isolate the cache from mutations during graph assembly. */
export class ExtractionFacts {
  readonly stats = { hits: 0, memoryHits: 0, diskHits: 0, misses: 0 };
  // Retain at most eight 2 MiB pre-resolution payloads for verified Git cuts.
  private readonly parents = new LRUCache<string, string>(8);
  private readonly memory = new LRUCache<string, string>(CAPACITY);
  private readonly saved?: ReturnType<typeof functionFacts>;
  private disk?: { read: SqliteStatement; write: SqliteStatement };

  constructor(db?: SqliteDatabase) {
    if (!db || CodeGraphPackageVersion === '0.0.0-unknown') return;
    this.saved = functionFacts(db);
    try {
      // Persist across graph clears. Evict oldest insertions in the same transaction.
      db.exec(`CREATE TABLE IF NOT EXISTS extraction_facts(key TEXT UNIQUE, payload TEXT, checksum TEXT);
        CREATE TRIGGER IF NOT EXISTS trim_extraction_facts AFTER INSERT ON extraction_facts BEGIN
          DELETE FROM extraction_facts WHERE rowid <= NEW.rowid - ${CAPACITY};
        END;`);
      this.disk = {
        read: db.prepare(`SELECT payload,checksum FROM extraction_facts WHERE key=?
          AND length(CAST(payload AS BLOB)) <= ${MAX_BYTES}`),
        write: db.prepare('INSERT OR REPLACE INTO extraction_facts(key,payload,checksum) VALUES(?,?,?)'),
      };
    } catch { /* a read-only or incompatible cache cannot block extraction */ }
  }

  async parse(file: string, hash: string, language: Language, frameworks: string[],
    parse: () => ExtractionResult | Promise<ExtractionResult>,
    patch?: { hash: string; apply(parent: ExtractionResult): ExtractionResult | undefined }): Promise<ExtractionResult> {
    const env = process.env;
    const kernel = kernelRoutes(language) ? getKernel()?.contractInfo() : undefined;
    const grammar = await grammarKey(language);
    const keyFor = (hash: string) => createHash('sha256').update(JSON.stringify([
      CodeGraphPackageVersion, symbolIdentity() ? [EXTRACTION_VERSION, symbolIdentity()] : EXTRACTION_VERSION, grammar, kernel?.abiVersion, kernel?.kernelVersion,
      file, hash, language, frameworks, env.SPANNERCG_KERNEL, env.SPANNERCG_KERNEL_PATH, env.SPANNERCG_KERNEL_LANGS,
      env.SPANNERCG_VALUE_REFS, env.CODEGRAPH_VALUE_REFS,
      env.SPANNERCG_KERNEL_CCPP_ERROR_EXTRACT, env.CODEGRAPH_KERNEL_CCPP_ERROR_EXTRACT,
    ])).digest('hex');
    const key = keyFor(hash);
    const retain = env.SPANNERCG_FUNCTIONS === '1' && language === 'typescript' && !kernel;
    const checksum = (s: string) => createHash('sha256').update(key).update(s).digest('hex');
    try {
      const memo = this.memory.get(key);
      const row = !memo && this.disk?.read.get(key);
      const text = memo ?? (row && row.checksum === checksum(row.payload) && row.payload);
      if (text) {
        const result: ExtractionResult = JSON.parse(text);
        if (!result.kernelBuffers && Array.isArray(result.nodes) && Array.isArray(result.edges)
          && Array.isArray(result.unresolvedReferences) && Array.isArray(result.errors) && !result.errors.length
          && result.nodes.every(n => n.filePath === file)) {
          const now = Date.now();
          for (const node of result.nodes) node.updatedAt = now;
          result.durationMs = 0;
          if (!memo) this.memory.set(key, text);
          if (retain) this.parents.set(key, text);
          this.stats[memo ? 'memoryHits' : 'diskHits']++;
          this.stats.hits++;
          return result;
        }
      }
    } catch { /* corrupt or unavailable row: recompute and replace */ }
    this.stats.misses++;
    const parent = retain && patch && keyFor(patch.hash);
    const prior = parent && (this.parents.get(parent) ?? this.saved?.read(parent));
    const fragment = prior && patch ? patch.apply(JSON.parse(prior)) : undefined;
    const result = fragment ?? await parse();
    if (!result.errors.length) {
      try {
        const text = JSON.stringify(materializeKernelResult(result, file, language));
        const bytes = Buffer.byteLength(text);
        if (retain && bytes <= 2 << 20) {
          this.parents.set(key, text);
          this.saved?.write(key, text);
        }
        if (!fragment && bytes <= MAX_BYTES) {
          this.memory.set(key, text);
          this.disk?.write.run(key, text, checksum(text));
        }
      } catch { /* optional persistence must not fail ingestion */ }
    }
    return result;
  }
}
