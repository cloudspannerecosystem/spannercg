/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { SqliteDatabase } from './sqlite-adapter';
import { computeFingerprint, extractorVersion, MAX_MANIFEST_PATHS } from './spanner-push';
import { tlog } from '../ui/timing-log';

interface Publication {
  target: string;
  jobId: string;
  epoch: number;
  targetSha: string | null;
  priorSha: string | null;
  priorJob: string | null;
}

/**
 * Journal SQLite changes. Sync can edit the same HEAD, omit
 * ignored files, or replace just a SCIP document. A missing checkpoint,
 * unknown ancestry, another writer or an interrupted push means full diff.
 * The empty path (never a file) holds the checkpoint for this clone only.
 */
export function beginPushManifest(db: SqliteDatabase, pub: Publication): {
  paths?: string[];
  commit?: () => void;
} {
  const version = extractorVersion();
  // A receipt format upgrade must also invalidate the local checkpoint.
  const format = computeFingerprint('', version, 'scip');
  const key = (epoch: number, sha: string | null, job: string | null) =>
    JSON.stringify([pub.target, format, epoch, sha, job]);
  try {
    return db.transaction(() => {
      const ready = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE
        (type='trigger' AND tbl_name='files' AND name IN ('push_insert','push_delete','push_update'))
        OR (type='table' AND name='push_manifest')`).get().n === 4;
      if (!ready) db.exec(`
        SELECT scip_doc_hash FROM files LIMIT 0;
        CREATE TABLE IF NOT EXISTS push_manifest(path TEXT PRIMARY KEY, token TEXT) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS push_insert AFTER INSERT ON files BEGIN
          INSERT INTO push_manifest(path) VALUES(NEW.path) ON CONFLICT DO NOTHING;
        END;
        CREATE TRIGGER IF NOT EXISTS push_delete AFTER DELETE ON files BEGIN
          INSERT INTO push_manifest(path) VALUES(OLD.path) ON CONFLICT DO NOTHING;
        END;
        CREATE TRIGGER IF NOT EXISTS push_update AFTER UPDATE ON files
          WHEN NEW.path IS NOT OLD.path OR NEW.content_hash IS NOT OLD.content_hash
            OR NEW.scip_doc_hash IS NOT OLD.scip_doc_hash BEGIN
          INSERT INTO push_manifest(path) VALUES(OLD.path),(NEW.path) ON CONFLICT DO NOTHING;
        END;
      `);
      const prior = db.prepare("SELECT token FROM push_manifest WHERE path=''").get()?.token;
      let paths: string[] | undefined;
      if (ready && version && pub.priorSha && pub.targetSha && pub.priorJob &&
          prior === key(pub.epoch - 1, pub.priorSha, pub.priorJob)) {
        const rows = db.prepare("SELECT path FROM push_manifest WHERE path<>'' LIMIT ?").all(MAX_MANIFEST_PATHS + 1);
        if (rows.length <= MAX_MANIFEST_PATHS) paths = rows.map((r) => r.path);
      }
      // Rotate before the first RPC. Writes during publication belong to the
      // next diff. Never promote an abandoned job or overwrite a successor.
      db.exec('DELETE FROM push_manifest');
      db.prepare("INSERT INTO push_manifest VALUES('', ?)").run(pub.jobId);
      const commit = () => {
        try {
          db.prepare("UPDATE push_manifest SET token=? WHERE path='' AND token=?")
            .run(key(pub.epoch, pub.targetSha, pub.jobId), pub.jobId);
        } catch { tlog('[push-timing] local checkpoint unavailable; next push will reconcile'); }
      };
      return { paths, commit };
    })();
  } catch {
    tlog('[push-timing] change journal unavailable; using full reconciliation');
    return {};
  }
}
