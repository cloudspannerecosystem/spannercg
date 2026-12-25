/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { Node } from '../src/types';

function makeNode(id: string, name: string): Node {
  return {
    id,
    kind: 'module',
    name,
    qualifiedName: name,
    filePath: 'CommonModules/лксОбщегоНазначения/Module.bsl',
    language: 'bsl',
    startLine: 1,
    endLine: 10,
    startColumn: 0,
    endColumn: 0,
    updatedAt: Date.now(),
  };
}

describe('SQLite Cyrillic case-insensitive lookup', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function openDb(): { conn: DatabaseConnection; q: QueryBuilder } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cyr-sqlite-'));
    const conn = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    cleanups.push(() => {
      conn.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const q = new QueryBuilder(conn.getDb());
    q.insertNode(makeNode('mod-1', 'лксОбщегоНазначения'));
    q.insertNode(makeNode('fn-1', 'РезультатЗапросаВМассивСтруктур'));
    return { conn, q };
  }

  it('finds a mixed-case Cyrillic name from a lowercase query', () => {
    const { q } = openDb();
    expect(q.getNodesByLowerName('лксобщегоназначения').map((n) => n.name)).toEqual([
      'лксОбщегоНазначения',
    ]);
    expect(q.findNodesByExactName(['лксобщегоназначения']).map((r) => r.node.name)).toContain(
      'лксОбщегоНазначения',
    );
  });

  it('matches a lowercase Cyrillic substring inside a mixed-case name', () => {
    const { q } = openDb();
    expect(q.findNodesByNameSubstring('общего').map((r) => r.node.name)).toContain(
      'лксОбщегоНазначения',
    );
    expect(q.searchNodes('лксобщегоназначения').map((r) => r.node.name)).toContain(
      'лксОбщегоНазначения',
    );
  });

  it('creates the unicode_lower index on initialize', () => {
    const { conn } = openDb();
    const idx = conn
      .getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_nodes_unicode_lower'")
      .get() as { name: string } | undefined;
    expect(idx?.name).toBe('idx_nodes_unicode_lower');
  });
});
