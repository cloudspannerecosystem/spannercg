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

// Edges serialize seven fields, unresolved references nine. Any non-edge
// or pre-existing journal marker disqualifies the entire caller.
export type FanInDelta = { path: string; n: number; fields: number; id: string; target: string | null };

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
  owners?: string[];
  fanIn?: FanInDelta[];
  commit?: () => void;
} {
  const version = extractorVersion();
  // A receipt format upgrade must also invalidate the local checkpoint.
  const format = computeFingerprint('', version, 'scip');
  const key = (epoch: number, sha: string | null, job: string | null) =>
    JSON.stringify([pub.target, format, epoch, sha, job]);
  try {
    return db.transaction(() => {
      // A changed target can alter edges and retry rows owned by unchanged
      // source files. Keep those owners until the job actually commits.
      // The resolver may remove and then exactly reinsert an edge. Journal
      // signed multiplicities so a cancelled change never uploads its owner.
      const triggers = [`CREATE TRIGGER IF NOT EXISTS push_net_files_metadata AFTER UPDATE ON files
        WHEN NEW.language IS NOT OLD.language OR NEW.size IS NOT OLD.size OR NEW.errors IS NOT OLD.errors
        BEGIN INSERT INTO push_manifest(path,token) VALUES(NEW.path,'dirty')
          ON CONFLICT(path) DO UPDATE SET token='dirty'; END;`];
      const columns = {
        edges: 'source target kind line col provenance metadata',
        unresolved_refs: 'from_node_id reference_name reference_kind line col candidates language status name_tail',
        nodes: '',
      };
      for (const [table, fields] of Object.entries(columns)) {
        for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
          const rows = op === 'UPDATE' ? ['OLD', 'NEW'] : [op === 'DELETE' ? 'OLD' : 'NEW'];
          const changes = rows.map(r => {
            if (table === 'nodes') return `INSERT INTO push_manifest(path,token) SELECT ${r}.file_path,'dirty' WHERE ${r}.file_path<>''
              ON CONFLICT(path) DO UPDATE SET token='dirty';`;
            const owner = table === 'edges' ? `(SELECT file_path FROM nodes WHERE id=${r}.source)` : `${r}.file_path`;
            const values = fields.split(' ').map(f => `${r}.${f}`).join(',');
            return `INSERT INTO push_net(path,item,n)
              SELECT ${owner},json_array(${values}),${r === 'OLD' ? -1 : 1}
              WHERE ${owner}<>'' AND NOT EXISTS(SELECT 1 FROM push_manifest WHERE path=${owner} AND token='dirty')
              ON CONFLICT(path,item) DO UPDATE SET n=n+excluded.n;`;
          });
          triggers.push(`CREATE TRIGGER IF NOT EXISTS push_net_${table}_${op}
            AFTER ${op} ON ${table} BEGIN ${changes.join(' ')} END;`);
        }
      }
      // Preserve an in-flight owner if the same file changes after rotation.
      const retain = "ON CONFLICT(path) DO UPDATE SET token='dirty' WHERE token IS NOT NULL";
      const state = db.prepare(`SELECT count(*) AS n, count(*) FILTER (WHERE name GLOB 'push_net_*') AS tracked,
        count(*) FILTER (WHERE name='push_manifest') AS installed FROM sqlite_master WHERE
        (type='trigger' AND tbl_name='files' AND name IN ('push_insert','push_delete','push_update')
          AND instr(sql, ?) > 0)
        OR (type='trigger' AND name GLOB 'push_net_*')
        OR (type='table' AND name IN ('push_manifest','push_net'))`).get(retain);
      const ready = state.n === 5 + triggers.length;
      if (!ready) db.exec(`
        SELECT scip_doc_hash FROM files LIMIT 0;
        CREATE TABLE IF NOT EXISTS push_manifest(path TEXT PRIMARY KEY, token TEXT) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS push_net(path TEXT,item TEXT,n INTEGER,PRIMARY KEY(path,item)) WITHOUT ROWID;
        DROP TRIGGER IF EXISTS push_insert;
        DROP TRIGGER IF EXISTS push_delete;
        DROP TRIGGER IF EXISTS push_update;
        CREATE TRIGGER push_insert AFTER INSERT ON files BEGIN
          INSERT INTO push_manifest(path) VALUES(NEW.path) ${retain};
        END;
        CREATE TRIGGER push_delete AFTER DELETE ON files BEGIN
          INSERT INTO push_manifest(path) VALUES(OLD.path) ${retain};
        END;
        CREATE TRIGGER push_update AFTER UPDATE ON files
          WHEN NEW.path IS NOT OLD.path OR NEW.content_hash IS NOT OLD.content_hash
            OR NEW.scip_doc_hash IS NOT OLD.scip_doc_hash BEGIN
          INSERT INTO push_manifest(path) VALUES(OLD.path),(NEW.path) ${retain};
        END;
        ${triggers.join('\n')}
      `);
      // A missing graph trigger can lose changes with identical source hashes.
      // Re-emit all owners once, also on upgrade from the file-only journal.
      if (state.installed && state.tracked !== triggers.length) db.exec(`
        INSERT INTO push_manifest(path,token) SELECT path,'dirty' FROM files WHERE path<>''
        ON CONFLICT(path) DO UPDATE SET token='dirty';`);
      const fanIn = ready ? db.prepare(`SELECT d.path, d.n, json_array_length(item) fields,
          json_extract(item,'$[1]') id, t.file_path target
        FROM push_net d LEFT JOIN nodes t ON t.id=json_extract(item,'$[1]')
        WHERE n<>0 AND NOT EXISTS (SELECT 1 FROM push_manifest m WHERE m.path=d.path)
        LIMIT ?`).all(MAX_MANIFEST_PATHS + 1) as FanInDelta[] : [];
      db.exec(`INSERT INTO push_manifest(path,token)
        SELECT DISTINCT path,'dirty' FROM push_net WHERE n<>0
        ON CONFLICT(path) DO UPDATE SET token='dirty';
        DELETE FROM push_net;`);
      const prior = db.prepare("SELECT token FROM push_manifest WHERE path=''").get()?.token;
      let paths: string[] | undefined;
      if (ready && version && pub.priorSha && pub.targetSha && pub.priorJob &&
          prior === key(pub.epoch - 1, pub.priorSha, pub.priorJob)) {
        const rows = db.prepare("SELECT path FROM push_manifest WHERE path<>'' LIMIT ?").all(MAX_MANIFEST_PATHS + 1);
        if (rows.length <= MAX_MANIFEST_PATHS) paths = rows.map((r) => r.path);
      }
      // Rotate before the first RPC. Writes during publication belong to the
      // next diff. Never promote an abandoned job or overwrite a successor.
      const owners = db.prepare("SELECT path FROM push_manifest WHERE path<>'' AND token IS NOT NULL").all().map(r => r.path);
      db.prepare("UPDATE push_manifest SET token=? WHERE path<>'' AND token IS NOT NULL").run(pub.jobId);
      db.exec("DELETE FROM push_manifest WHERE path='' OR token IS NULL");
      db.prepare("INSERT INTO push_manifest VALUES('', ?)").run(pub.jobId);
      const commit = () => {
        try {
          db.transaction(() => {
            // A concurrent change and revert can sum to zero even when the
            // publisher saw the intermediate value. Replay all such owners.
            const saved = db.prepare("UPDATE push_manifest SET token=? WHERE path='' AND token=?")
              .run(key(pub.epoch, pub.targetSha, pub.jobId), pub.jobId);
            if (!saved.changes) return;
            db.exec(`INSERT INTO push_manifest(path,token) SELECT DISTINCT path,'dirty' FROM push_net WHERE true
              ON CONFLICT(path) DO UPDATE SET token='dirty';`);
            db.prepare("DELETE FROM push_manifest WHERE path<>'' AND token=?").run(pub.jobId);
          })();
        } catch { tlog('[push-timing] local checkpoint unavailable; next push will reconcile'); }
      };
      return { paths, owners, commit, fanIn: paths && fanIn.length <= MAX_MANIFEST_PATHS ? fanIn : undefined };
    })();
  } catch {
    tlog('[push-timing] change journal unavailable; using full reconciliation');
    return {};
  }
}
