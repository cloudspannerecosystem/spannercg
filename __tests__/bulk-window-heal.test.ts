/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * A killed run inside a bulk-load index window (beginBulkParseLoad /
 * beginBulkRefLoad / beginBulkEdgeLoad without the matching end) must be
 * healed by the next open(). The docstrings always claimed this healing
 * existed ("schema.sql re-applies on the next open") but open() never ran
 * schema.sql — only initialize() does — so the dropped indexes stayed
 * missing forever. Observed at IntelliJ scale: idx_unresolved_file_path
 * gone → the SCIP overlay's per-covered-file ref consumption full-scanned
 * a 1.62M-row table 48K times — hours pinned at 100% CPU under
 * "Applying SCIP overlay...".
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DatabaseConnection } from '../src/db';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function indexNames(conn: DatabaseConnection): Set<string> {
  const raw = (conn as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
  return new Set(
    (raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'").all() as Array<{ name: string }>)
      .map((r) => r.name)
  );
}

describe('bulk-load window self-heal on open()', () => {
  it('recreates indexes a killed bulk window left dropped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-heal-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'spannercg.db');

    const fresh = DatabaseConnection.initialize(dbPath);
    const healthy = indexNames(fresh);
    expect(healthy).toContain('idx_unresolved_file_path'); // the IntelliJ culprit
    expect(healthy).toContain('idx_edges_target_kind');
    expect(healthy).toContain('idx_nodes_file_path');

    // Simulate the kill: enter both bulk windows, never leave, close.
    fresh.beginBulkRefLoad();
    fresh.beginBulkParseLoad(); // also drops the edge indexes via beginBulkEdgeLoad
    const wounded = indexNames(fresh);
    expect(wounded).not.toContain('idx_unresolved_file_path');
    expect(wounded).not.toContain('idx_edges_target_kind');
    fresh.close();

    // The next open must heal every schema.sql index back into existence.
    const reopened = DatabaseConnection.open(dbPath);
    cleanups.push(() => reopened.close());
    const healed = indexNames(reopened);
    for (const name of healthy) expect(healed).toContain(name);
  });
});
