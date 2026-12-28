/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Worker thread for the parallel SCIP overlay. Two phases, driven by the
 * pool (scip-overlay-pool.ts):
 *
 *  1. decode — read this worker's document byte-slices straight from the
 *     .scip files, decode them (held in worker memory for phase 2), and
 *     return each document's first-per-symbol Definition candidates so the
 *     main thread can build the global first-wins defs map.
 *  2. bind — receive the shared phonebook (ONE SharedArrayBuffer for all
 *     workers) and bind the held documents with the SAME bindScipDoc core
 *     the sequential path uses, streaming results back in batches.
 *
 * Workers never write to the database: they open their own READ-ONLY
 * connection (WAL supports concurrent readers; the main thread does not
 * write during the bind phase). The two queries below are exact mirrors of
 * QueryBuilder.getNodesByFile / findFileBySuffix, restricted to the fields
 * binding reads — kept in lockstep by the forced-parallel oracle test
 * (sequential output must be byte-identical to parallel).
 */

import { parentPort, workerData } from 'worker_threads';
import * as fs from 'fs';
import {
  decodeScipDocSlice,
  bindScipDoc,
  createFileNodes,
  createNodeAtDef,
  type ScipBindCtx,
  type ScipDefinition,
} from './scip-adapter';
import { PhonebookReader } from './scip-phonebook';
import type { Node } from '../types';

interface DecodeMsg {
  type: 'decode';
  docs: Array<{ file: string; offset: number; length: number; docIndex: number }>;
}
interface BindMsg {
  type: 'bind';
  sab: SharedArrayBuffer;
  relPathTable: string[];
}
interface ExitMsg { type: 'exit' }

const { dbPath, dbg } = workerData as { dbPath: string; dbg?: string };
// Raw byte slices, NOT decoded documents: retaining 3K+ decoded docs per
// worker (~0.5-1GB of JS objects, in a worker heap that does NOT inherit
// the main process's --max-old-space-size) kept every worker under GC
// pressure for the whole overlay — the ~200s unaccounted decode window at
// IntelliJ scale. Slices are ~25KB each (~80MB/worker); decode is cheap
// and simply runs twice (defs pass, bind pass).
const held = new Map<number, Buffer>();

// Untyped on purpose — same pattern as sqlite-adapter.ts: node:sqlite ships
// no type declarations, and the bundled runtime always has it.
interface RawStatement { all(...args: unknown[]): unknown[] }
interface RawDb { prepare(sql: string): RawStatement; close(): void }
let db: RawDb | null = null;

function rawDb(): RawDb {
  if (!db) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true }) as RawDb;
  }
  return db;
}

// Mirror of QueryBuilder.getNodesByFile — ORDER BY start_line is
// semantics-critical (it fixes tie-breaking order in enclosingContainer
// and nodeAtDef), and only the fields binding reads are materialized.
function getNodesByFile(filePath: string): Node[] {
  const rows = rawDb()
    .prepare('SELECT id, kind, name, qualified_name, file_path, start_line, end_line, start_column, end_column FROM nodes WHERE file_path = ? ORDER BY start_line')
    .all(filePath) as Array<{ id: string; kind: string; name: string; qualified_name: string; file_path: string; start_line: number; end_line: number; start_column: number; end_column: number }>;
  return rows.map((r) => ({
    id: r.id, kind: r.kind, name: r.name,
    filePath: r.file_path, startLine: r.start_line, endLine: r.end_line,
    qualifiedName: r.qualified_name, startColumn: r.start_column, endColumn: r.end_column,
  })) as unknown as Node[];
}

// Mirror of QueryBuilder.findFileBySuffix (incl. backslash normalization
// and the unique-match rule).
function findFileBySuffix(relPath: string): string | null {
  const suffix = relPath.replace(/\\/g, '/');
  const rows = rawDb()
    .prepare("SELECT path FROM files WHERE path = ? OR path LIKE '%/' || ? LIMIT 2")
    .all(suffix, suffix) as Array<{ path: string }>;
  return rows.length === 1 ? rows[0]!.path : null;
}

function handleDecode(msg: DecodeMsg): void {
  const byFile = new Map<string, DecodeMsg['docs']>();
  for (const d of msg.docs) {
    let list = byFile.get(d.file);
    if (!list) byFile.set(d.file, (list = []));
    list.push(d);
  }
  const results: Array<{ docIndex: number; relPath: string; docHash: string; defCands: Array<[string, number, number | undefined]> }> = [];
  let decoded = 0;
  for (const [file, list] of byFile) {
    const fd = fs.openSync(file, 'r');
    try {
      for (const d of list) {
        const slice = Buffer.allocUnsafe(d.length);
        fs.readSync(fd, slice, 0, d.length, d.offset);
        const doc = decodeScipDocSlice(slice);
        held.set(d.docIndex, slice);
        // First Definition occurrence per symbol IN LIST ORDER — must match
        // the sequential defs.set semantics exactly.
        const seenSym = new Set<string>();
        const defCands: Array<[string, number, number | undefined]> = [];
        for (const occ of doc.occurrences) {
          if ((occ.roles & 1) !== 0 && occ.line >= 0 && !seenSym.has(occ.symbol)) {
            seenSym.add(occ.symbol);
            defCands.push([occ.symbol, occ.line, occ.column]);
          }
        }
        results.push({ docIndex: d.docIndex, relPath: doc.relativePath, docHash: doc.docHash, defCands });
        // Display-only progress: raw work-done ticks, decoupled from the
        // main thread's in-document-order merge (which advances in bursts).
        if (++decoded % 256 === 0) parentPort!.postMessage({ type: 'progress', phase: 'decode', done: 256 });
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  if (decoded % 256 !== 0) parentPort!.postMessage({ type: 'progress', phase: 'decode', done: decoded % 256 });
  parentPort!.postMessage({ type: 'decoded', results });
}

function handleBind(msg: BindMsg): void {
  const reader = new PhonebookReader(msg.sab);
  const fileNodes = createFileNodes(getNodesByFile, findFileBySuffix);
  const defLookup = (symbol: string): ScipDefinition | null => {
    const hit = reader.lookup(symbol);
    return hit ? { relPath: msg.relPathTable[hit.relPathIdx]!, line: hit.line, column: hit.column } : null;
  };
  const ctx: ScipBindCtx = {
    fileNodes,
    nodeAtDef: createNodeAtDef(defLookup, fileNodes),
    defsHas: (s) => reader.has(s),
    defsGet: defLookup,
    dbg,
  };

  // Pre-bind the definitions whose WINNER document this worker owns
  // (relPathTable is docIndex-ordered, so relPathIdx === docIndex): the
  // main thread's persistence phase then needs zero node-table access —
  // v1 made it re-scan nodes for ~600K symbols serially.
  const owned = new Set(held.keys());
  const defBinds: Array<[string, string | null, string | null, string | null]> = [];
  for (let i = 0; i < reader.size; i++) {
    const e = reader.entryAt(i);
    if (!owned.has(e.relPathIdx)) continue;
    const node = ctx.nodeAtDef(e.symbol);
    defBinds.push(node ? [e.symbol, node.id, node.kind, node.filePath] : [e.symbol, null, null, null]);
    if (defBinds.length >= 50_000) {
      parentPort!.postMessage({ type: 'defbinds', binds: defBinds.splice(0) });
    }
  }
  if (defBinds.length > 0) parentPort!.postMessage({ type: 'defbinds', binds: defBinds.splice(0) });

  const indexes = [...held.keys()].sort((a, b) => a - b);
  const BATCH = 128;
  let batch: Array<{ docIndex: number; result: ReturnType<typeof bindScipDoc> }> = [];
  let bound = 0;
  for (const docIndex of indexes) {
    batch.push({ docIndex, result: bindScipDoc(decodeScipDocSlice(held.get(docIndex)!), ctx) });
    if (++bound % 64 === 0) parentPort!.postMessage({ type: 'progress', phase: 'bind', done: 64 });
    if (batch.length >= BATCH) {
      parentPort!.postMessage({ type: 'bound', results: batch });
      batch = [];
    }
  }
  if (bound % 64 !== 0) parentPort!.postMessage({ type: 'progress', phase: 'bind', done: bound % 64 });
  if (batch.length > 0) parentPort!.postMessage({ type: 'bound', results: batch });
  held.clear();
  parentPort!.postMessage({ type: 'bind-done' });
}

parentPort!.on('message', (msg: DecodeMsg | BindMsg | ExitMsg) => {
  try {
    if (msg.type === 'decode') handleDecode(msg);
    else if (msg.type === 'bind') handleBind(msg);
    else if (msg.type === 'exit') {
      try { db?.close(); } catch { /* already closed */ }
      process.exit(0);
    }
  } catch (err) {
    parentPort!.postMessage({ type: 'error', message: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  }
});

parentPort!.postMessage({ type: 'ready' });
