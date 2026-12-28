/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Fork entry for multi-process push workers (spanner-push-auto.ts). A
 * worker opens its OWN SQLite handle (read-only) and Spanner client, builds
 * the local slab context once, then pulls buckets — explicit path lists —
 * from the parent over IPC and streams each through pushFileSlabs. Workers
 * never diff, delete, pre-split, restore, or stamp: those are the parent's
 * singleton duties. Any error → nonzero exit; the parent fails the push and
 * a re-run self-heals via the per-slab fingerprint markers.
 */
import { createDatabase } from './sqlite-adapter';
import { QueryBuilder } from './queries';
import { openGraphStore } from '../storage/factory';
import { parsePgWorkerProfile } from './pg-config';
import { localSlabContext, pushFileSlabs } from './spanner-push';
import { fromConnectionProfile, parsePushWorkerProfile } from './connection-profile';

function main(): void {
  if (!process.send) {
    console.error('spanner-push-worker must be forked with an IPC channel');
    process.exit(2);
  }
  const dbPath = process.env.SPANNERCG_PUSHW_DB;
  const database = process.env.SPANNERCG_PUSHW_DATABASE;
  const rawProfile = process.env.SPANNERCG_PUSHW_PROFILE;
  if (!dbPath || !database || !rawProfile) {
    console.error('spanner-push-worker: missing SPANNERCG_PUSHW_* env');
    process.exit(2);
  }
  // PostgreSQL workers say so explicitly; the default (unset) is the Spanner protocol, unchanged.
  const engine = process.env.SPANNERCG_PUSHW_ENGINE;
  let target: Parameters<typeof openGraphStore>[0];
  try {
    if (engine === 'postgres') {
      target = { engine: 'postgres', conn: parsePgWorkerProfile(rawProfile), schema: database };
    } else {
      target = { ...fromConnectionProfile(parsePushWorkerProfile(rawProfile)), database };
    }
  } catch (err) {
    console.error(`spanner-push-worker: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  const workerIndex = Number(process.env.SPANNERCG_PUSHW_INDEX ?? 0);
  const { db } = createDatabase(dbPath, { readOnly: true });
  const queries = new QueryBuilder(db);
  const raw = db as unknown as Parameters<typeof pushFileSlabs>[0];
  const ctx = localSlabContext(raw, queries);
  const store = openGraphStore(target);

  let busy = Promise.resolve();
  process.on('message', (m: { t: string; paths?: string[] }) => {
    if (m.t === 'bucket') {
      // Deterministic failure injection for the E2E crash-recovery tests:
      // a comma list of worker indexes that die on their first bucket
      // (replacement workers get fresh indexes, so they succeed — the
      // transient-failure case), or 'all' (every worker dies — the
      // permanent-failure case that must exhaust the respawn budget).
      const inject = process.env.SPANNERCG_TEST_WORKER_FAIL;
      if (inject !== undefined &&
          (inject === 'all' || inject.split(',').some((s) => Number(s) === workerIndex))) {
        process.exit(3);
      }
      busy = busy
        .then(() => pushFileSlabs(raw, store, m.paths ?? [], ctx))
        .then(() => { process.send!({ t: 'done', n: m.paths?.length ?? 0 }); })
        .catch((e: Error) => {
          console.error(`[push worker ${workerIndex}] ${e.message}`);
          process.exit(1);
        });
    } else if (m.t === 'stop') {
      // No graceful client close: every write is idempotent at-least-once,
      // and a wedged gRPC channel drain here would hang the worker — and
      // with it the parent's completion wait. Exit as soon as work drains.
      void busy.then(() => process.exit(0));
    }
  });
  process.send({ t: 'ready' });
}

main();
