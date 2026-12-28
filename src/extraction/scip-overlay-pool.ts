/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Main-thread side of the parallel SCIP overlay: spawns worker threads,
 * distributes document byte-slices round-robin, merges results back IN
 * DOCUMENT ORDER (never completion order — first-definition-wins and
 * aggregation semantics depend on it), and encodes the shared phonebook.
 *
 * Workers are read-only; every database write stays on the main thread.
 * An error in any worker rejects the phase — the overlay then fails as a
 * whole, which is safe: the corpus stamp is written marker-last by the
 * caller, so the next sync simply re-applies.
 */

import { Worker } from 'worker_threads';
import { encodePhonebook, type PhonebookEntry } from './scip-phonebook';
import type { ScipDocBoundary, ScipDocBindResult, ScipDefinition } from './scip-adapter';

interface DecodedMeta {
  docIndex: number;
  relPath: string;
  docHash: string;
  defCands: Array<[string, number, number | undefined]>;
}

export class OverlayWorkerPool {
  private workers: Worker[] = [];
  /** symbol → bound def node (id/kind/filePath) or null, computed by the
   *  worker owning the winner document; the main thread's persistence
   *  phase reads THIS instead of scanning node tables. */
  readonly defBinds = new Map<string, { id: string; kind: string; filePath: string } | null>();
  /** Display-only: decode+bind work-done ticks (each phase 0..total, so the
   *  combined bar is floor((decodeDone+bindDone)/2) of total) — decoupled
   *  from the in-document-order merge, which advances in bursts. */
  private decodeDone = 0;
  private bindDone = 0;
  /** Set when the LAST worker's decode reply arrives — lets the caller
   *  split worker-decode time from main-thread defs-merge time. */
  lastDecodeReplyAt = 0;
  private onProgressTick: ((current: number) => void) | null = null;

  private handleProgress(m: { type: string; phase?: string; done?: number }): boolean {
    if (m.type !== 'progress') return false;
    if (m.phase === 'decode') this.decodeDone += m.done ?? 0;
    else this.bindDone += m.done ?? 0;
    this.onProgressTick?.(Math.floor((this.decodeDone + this.bindDone) / 2));
    return true;
  }

  constructor(
    private readonly count: number,
    private readonly dbPath: string,
    private readonly workerPath: string,
    private readonly dbg?: string
  ) {}

  async start(): Promise<void> {
    const workerPath = this.workerPath;
    const ready: Array<Promise<void>> = [];
    for (let i = 0; i < this.count; i++) {
      const w = new Worker(workerPath, { workerData: { dbPath: this.dbPath, dbg: this.dbg } });
      this.workers.push(w);
      ready.push(
        new Promise<void>((resolve, reject) => {
          const onMsg = (m: { type: string; message?: string }) => {
            if (m.type === 'ready') { w.off('message', onMsg); resolve(); }
            else if (m.type === 'error') reject(new Error(m.message));
          };
          w.on('message', onMsg);
          w.once('error', reject);
        })
      );
    }
    await Promise.all(ready);
  }

  /** Round-robin split by document index — balances the wildly varying
   *  document sizes better than contiguous chunks. */
  private assignment(boundaries: ScipDocBoundary[]): Array<Array<ScipDocBoundary & { docIndex: number }>> {
    const perWorker: Array<Array<ScipDocBoundary & { docIndex: number }>> = this.workers.map(() => []);
    boundaries.forEach((b, docIndex) => {
      perWorker[docIndex % this.workers.length]!.push({ ...b, docIndex });
    });
    return perWorker;
  }

  /** Phase 1: decode all documents in parallel; merge the global
   *  first-definition-wins map in docIndex order. */
  async decodePhase(boundaries: ScipDocBoundary[], onDoc?: (current: number, total: number) => void): Promise<Map<string, ScipDefinition>> {
    const total = boundaries.length;
    if (onDoc) {
      let lastEmit = 0;
      this.onProgressTick = (current) => {
        if (current - lastEmit >= 64 || current >= total) { lastEmit = current; onDoc(Math.min(current, total), total); }
      };
    }
    const perWorker = this.assignment(boundaries);
    const metas: DecodedMeta[] = [];
    await Promise.all(
      this.workers.map(
        (w, i) =>
          new Promise<void>((resolve, reject) => {
            const onMsg = (m: { type: string; results?: DecodedMeta[]; message?: string }) => {
              if (this.handleProgress(m)) return;
              if (m.type === 'decoded') { metas.push(...m.results!); w.off('message', onMsg); resolve(); }
              else if (m.type === 'error') { w.off('message', onMsg); reject(new Error(m.message)); }
            };
            w.on('message', onMsg);
            w.once('error', reject);
            w.postMessage({ type: 'decode', docs: perWorker[i]!.map((d) => ({ file: d.file, offset: d.offset, length: d.length, docIndex: d.docIndex })) });
          })
      )
    );
    this.lastDecodeReplyAt = Date.now();
    metas.sort((a, b) => a.docIndex - b.docIndex);
    const defs = new Map<string, ScipDefinition>();
    for (const m of metas) {
      for (const [symbol, line, column] of m.defCands) {
        if (!defs.has(symbol)) defs.set(symbol, { relPath: m.relPath, line, column });
      }
    }
    return defs;
  }

  /** Phase 2: broadcast the shared phonebook, bind everywhere, merge each
   *  document's result IN DOCUMENT ORDER via `mergeDoc`. */
  async bindPhase(
    defs: Map<string, ScipDefinition>,
    boundaries: ScipDocBoundary[],
    mergeDoc: (r: ScipDocBindResult) => void,
    onDoc?: (current: number, total: number) => void
  ): Promise<void> {
    const relPathTable = boundaries.map((b) => b.relPath);
    const idxByRelPath = new Map<string, number>();
    relPathTable.forEach((p, i) => idxByRelPath.set(p, i));
    const entries: PhonebookEntry[] = [];
    for (const [symbol, def] of defs) {
      const relPathIdx = idxByRelPath.get(def.relPath);
      if (relPathIdx === undefined) continue; // def site outside kept docs — cannot happen, but never crash
      entries.push({ symbol, relPathIdx, line: def.line, column: def.column });
    }
    const sab = encodePhonebook(entries);

    const total = boundaries.length;
    if (onDoc) {
      let lastEmit = -1;
      this.onProgressTick = (current) => {
        if (current - lastEmit >= 64 || current >= total) { lastEmit = current; onDoc(Math.min(current, total), total); }
      };
    }
    const buffered = new Map<number, ScipDocBindResult>();
    let cursor = 0;
    const drain = () => {
      while (buffered.has(cursor)) {
        mergeDoc(buffered.get(cursor)!);
        buffered.delete(cursor);
        cursor++;
      }
    };

    await Promise.all(
      this.workers.map(
        (w) =>
          new Promise<void>((resolve, reject) => {
            const onMsg = (m: { type: string; results?: Array<{ docIndex: number; result: ScipDocBindResult }>; binds?: Array<[string, string | null, string | null, string | null]>; message?: string }) => {
              if (this.handleProgress(m)) return;
              if (m.type === 'defbinds') {
                for (const [sym, id, kind, filePath] of m.binds!) {
                  this.defBinds.set(sym, id ? { id, kind: kind!, filePath: filePath! } : null);
                }
                return;
              }
              if (m.type === 'bound') {
                for (const r of m.results!) buffered.set(r.docIndex, r.result);
                drain();
              } else if (m.type === 'bind-done') { w.off('message', onMsg); resolve(); }
              else if (m.type === 'error') { w.off('message', onMsg); reject(new Error(m.message)); }
            };
            w.on('message', onMsg);
            w.once('error', reject);
            w.postMessage({ type: 'bind', sab, relPathTable });
          })
      )
    );
    drain();
    if (cursor !== total) {
      throw new Error(`scip-overlay-pool: merged ${cursor}/${total} documents — a worker dropped results`);
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all(
      this.workers.map(async (w) => {
        w.postMessage({ type: 'exit' });
        const exited = new Promise<void>((resolve) => w.once('exit', () => resolve()));
        const timeout = new Promise<void>((resolve) => setTimeout(resolve, 2000).unref());
        await Promise.race([exited, timeout]);
        await w.terminate();
      })
    );
    this.workers = [];
  }
}
