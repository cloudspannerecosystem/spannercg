/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Store worker — dedicated writer thread for the bulk-index store phase.
 *
 * During a fresh full index the main thread's biggest serial cost is executing
 * the per-file INSERT batches. This worker owns that work on its own SQLite
 * connection: the orchestrator posts one message per file (in file order) and
 * the worker applies them in arrival order, which preserves the #1015
 * insertion-order determinism exactly as if the main thread had run the same
 * calls. The main thread performs NO database access while the writer is
 * active (fresh-DB path only), so there is no cross-connection contention.
 *
 * Protocol (main → worker):
 *   {type:'open', dbPath, fastInit}  → open connection, reply {type:'ready'}
 *   {type:'bundle', bundle}          → apply one file's store bundle
 *   {type:'drain', id}               → reply {type:'drained', id} (in-order ⇒ all prior bundles applied)
 *   {type:'close'}                   → close DB and exit
 * Worker → main: {type:'ready'} | {type:'drained', id} | {type:'error', message}
 *
 * A bundle failure does not kill the worker; the first error is reported and
 * the client surfaces it at drain(), matching the main-thread path where a
 * store exception propagates out of the ordered-flush chain.
 */

// Compile cache FIRST — same worker-boot rationale as parse-worker.ts.
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require('node:module') as { enableCompileCache?: () => void }).enableCompileCache?.();
} catch { /* cache is best-effort */ }

import { parentPort } from 'worker_threads';
import { QueryBuilder } from '../db/queries';
import { createDatabase, SqliteDatabase } from '../db/sqlite-adapter';
import { finalizeStoreBundle, type KernelStoreBundle, type StoreBundle } from './store-writer';
import { decodeExtractBuffers } from './kernel/decode';

if (!parentPort) {
  throw new Error('store-worker must be run as a worker thread');
}
const port = parentPort;

let db: SqliteDatabase | null = null;
let queries: QueryBuilder | null = null;

/**
 * Batched commits: one SQLite transaction per file was the mega-repo consumer
 * bottleneck (279K commits; the repo's own note: "dubbo's parse-loop wall is
 * 94% store-writer busy"). Bundles are applied in arrival order inside one
 * transaction per batch — identical insertion sequence, so every rowid (and
 * the #1015 insertion-order determinism) is preserved exactly. The client's
 * per-bundle ack protocol is unchanged: acks are simply deferred to the
 * batch commit.
 */
const STORE_BATCH_SIZE = 64;
let pending: StoreBundle[] = [];

function flushPending(): void {
  if (!queries || !db || pending.length === 0) return;
  const batch = pending;
  pending = [];
  const t1 = STORE_TIMINGS ? process.hrtime.bigint() : 0n;
  try {
    db.transaction(() => {
      for (const b of batch) queries!.storeFileBundle(b);
    })();
    for (let i = 0; i < batch.length; i++) port.postMessage({ type: 'ack' });
  } catch {
    // Batch commit failed — replay serially in the same order so each bundle
    // gets its own ack/error and the ones before the bad bundle still land.
    for (const b of batch) {
      try {
        queries!.storeFileBundle(b);
        port.postMessage({ type: 'ack' });
      } catch (err) {
        port.postMessage({
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    if (STORE_TIMINGS) storeNs += process.hrtime.bigint() - t1;
  }
}

// SPANNERCG_SYNTH_TIMINGS: split the writer lane's busy time into its two
// halves — kernel-buffer decode+finalize (JS-object materialization, the §4d
// buffer→bind candidate) vs the SQL bundle store — printed once at close.
const STORE_TIMINGS = !!process.env.SPANNERCG_SYNTH_TIMINGS;
let decodeNs = 0n;
let storeNs = 0n;
let bundleCount = 0;
let kernelBundleCount = 0;

type InMessage =
  | { type: 'open'; dbPath: string; fastInit: boolean }
  | { type: 'bundle'; bundle: StoreBundle | KernelStoreBundle }
  | { type: 'drain'; id: number }
  | { type: 'close' };

/** Decode a kernel bundle's buffers into the standard pre-filtered StoreBundle. */
function decodeKernelBundle(bundle: KernelStoreBundle): StoreBundle {
  const asBuf = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength);
  const decoded = decodeExtractBuffers(
    {
      meta: asBuf(bundle.buffers.meta),
      nodes: asBuf(bundle.buffers.nodes),
      edges: asBuf(bundle.buffers.edges),
      refs: asBuf(bundle.buffers.refs),
      arena: asBuf(bundle.buffers.arena),
    },
    bundle.filePath,
    bundle.language
  );
  return finalizeStoreBundle(decoded, bundle.filePath, bundle.language, bundle.file);
}

port.on('message', (msg: InMessage) => {
  try {
    switch (msg.type) {
      case 'open': {
        const created = createDatabase(msg.dbPath);
        db = created.db;
        // Mirrors db/index.ts configureConnection, with the same fast-init
        // durability trade the main connection applies for fresh builds.
        db.pragma('busy_timeout = 5000');
        db.pragma('foreign_keys = ON');
        if (msg.fastInit) {
          db.pragma('journal_mode = MEMORY');
          db.pragma('synchronous = OFF');
        } else {
          db.pragma('synchronous = NORMAL');
        }
        // 512MB: the nodes-id autoindex + edge-identity index are random-key
        // btrees that outgrow 64MB within the first ~20K files of a mega-repo,
        // after which every commit re-reads and rewrites interior pages the
        // next files would have touched again (measured: parse throughput
        // decayed ~5x on intellij-community).
        db.pragma(`cache_size = -${Number(process.env.SPANNERCG_STORE_CACHE_KB ?? 524288)}`);
        db.pragma('temp_store = MEMORY');
        queries = new QueryBuilder(db);
        port.postMessage({ type: 'ready' });
        break;
      }
      case 'bundle': {
        if (!queries) throw new Error('store-worker: bundle before open');
        bundleCount++;
        const t0 = STORE_TIMINGS ? process.hrtime.bigint() : 0n;
        let bundle: StoreBundle;
        if ('kernel' in msg.bundle) {
          kernelBundleCount++;
          bundle = decodeKernelBundle(msg.bundle);
        } else {
          bundle = msg.bundle;
        }
        if (STORE_TIMINGS) decodeNs += process.hrtime.bigint() - t0;
        pending.push(bundle);
        if (pending.length >= STORE_BATCH_SIZE) flushPending();
        break;
      }
      case 'drain': {
        // In-order guarantee: everything posted before the drain must be
        // applied before the reply — flush the open batch first.
        flushPending();
        port.postMessage({ type: 'drained', id: msg.id });
        break;
      }
      case 'close': {
        flushPending();
        if (STORE_TIMINGS && bundleCount > 0) {
          console.error(
            `[store-timing] bundles=${bundleCount} (kernel=${kernelBundleCount}) decode=${(Number(decodeNs / 1_000_000n) / 1000).toFixed(2)}s store=${(Number(storeNs / 1_000_000n) / 1000).toFixed(2)}s`
          );
        }
        try {
          db?.close();
        } catch {
          /* already closed */
        }
        process.exit(0);
        break;
      }
    }
  } catch (err) {
    // The error reply doubles as the bundle's ack so the client's outstanding
    // counter still drains after a failure.
    port.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
});
