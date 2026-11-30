/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Path admission budget (task #69, key-limit audit root cause 2).
 *
 * A file's repo-relative path is a PRIMARY KEY component in both databases
 * (graph files/file_contents; registry registry_files/symbol_defs/
 * symbol_refs). The registry columns were STRING(1024), so a longer path
 * pushed to the graph fine and then failed the registry write mid-pipeline.
 * Fix shape: over-budget paths are SKIPPED WHOLE at admission (never
 * truncated — stored paths must stay byte-identical to disk paths for
 * reads, sync diffs, and display), and the registry columns widened to
 * STRING(MAX) so both stores accept the same values.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExtractionOrchestrator, initGrammars, loadGrammarsForLanguages } from '../src/extraction';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createDirectory } from '../src/directory';

let dir: string;
let db: DatabaseConnection;
let orch: ExtractionOrchestrator;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pathbudget-'));
  createDirectory(dir);
  db = DatabaseConnection.initialize(getDatabasePath(dir));
  orch = new ExtractionOrchestrator(dir, new QueryBuilder(db.getDb()));
  await initGrammars();
  await loadGrammarsForLanguages(['typescript']);
});

afterAll(() => {
  try { db.close(); } catch { /* teardown */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('path admission budget', () => {
  it('skips a file whose repo-relative path exceeds 1,024 bytes — before touching disk', async () => {
    // macOS cannot even create such a path (PATH_MAX 1024), which is exactly
    // why the gate must fire before any filesystem access.
    const longPath = 'gen/' + 'deeply-nested-segment/'.repeat(60) + 'File.ts'; // ~1.3KB
    expect(Buffer.byteLength(longPath, 'utf8')).toBeGreaterThan(1024);
    const res = await orch.indexFileWithContent(longPath, 'export const x = 1;', {} as fs.Stats);
    expect(res.nodes).toHaveLength(0);
    expect(res.errors.some((e) => e.code === 'path_too_long' && e.severity === 'warning')).toBe(true);
  });

  it('admits a normal path unchanged (control)', async () => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const rel = 'src/ok.ts';
    fs.writeFileSync(path.join(dir, rel), 'export function ok(): number { return 1; }\n');
    const stats = fs.statSync(path.join(dir, rel));
    const res = await orch.indexFileWithContent(rel, fs.readFileSync(path.join(dir, rel), 'utf8'), stats);
    expect(res.errors.filter((e) => e.code === 'path_too_long')).toHaveLength(0);
    expect(res.nodes.length).toBeGreaterThan(0);
    // The admitted path is stored VERBATIM — no truncation ever.
    expect(res.nodes.every((n) => n.filePath === rel)).toBe(true);
  });

  it('registry schema no longer carries STRING(1024) path columns', () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'src', 'registry', 'schema.registry.sql'), 'utf8');
    expect(schema).not.toMatch(/STRING\(1024\)/);
    // Every admitted path (≤1,024 BYTES ⇒ ≤1,024 chars) also fits any legacy
    // STRING(1024) registry that predates the widening — the budget is chosen
    // to protect deployed schemas without migration.
  });
});
