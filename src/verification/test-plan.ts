/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDatabasePath } from '../db';
import { QueryBuilder } from '../db/queries';
import { createDatabase } from '../db/sqlite-adapter';
import { hashContent } from '../extraction';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { affectedTests } from '../graph/affected';
import { isTestFile } from '../search/query-utils';
import { validatePathWithinRoot } from '../utils';
import type { ConsumerCheck } from './typescript';

export interface TestEvidence {
  test: string;
  covers: string[];
  failed?: boolean;
}

/** A CI export keyed by the project argument. Only accept project-relative paths. */
export function readEvidence(filename: string): Map<string, TestEvidence[]> {
  const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const valid = (p: unknown) => typeof p === 'string' && !/[\\:\x00-\x1f]/.test(p) &&
    p.split('/').every(part => part && part !== '.' && part !== '..');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a project map');
  const records = new Map<string, TestEvidence[]>();
  for (const [project, rows] of Object.entries(data)) {
    if (!Array.isArray(rows) || rows.some(r => !r || !valid(r.test) || !Array.isArray(r.covers) ||
        !r.covers.every(valid) || (r.failed !== undefined && typeof r.failed !== 'boolean'))) {
      throw new Error('Invalid test evidence for ' + project);
    }
    records.set(project, rows);
  }
  return records;
}

const depth = 5;
const priority = ['covers-diagnostic', 'depends-on-diagnostic', 'covers-import', 'depends-on-import', 'previous-failure'];

/** Order suggestions only. Neither graph reachability nor past coverage justifies skipping CI. */
export async function planTests(root: string, consumer: ConsumerCheck, evidence: TestEvidence[] = []) {
  const diagnostics = new Set<string>();
  if (consumer.status === 'regression') {
    for (const { file } of consumer.diagnostics) {
      if (file && !file.startsWith('../') && !file.split('/').includes('node_modules')) diagnostics.add(file);
    }
  }
  const imports = new Set(consumer.imports);
  const reasons = new Map<string, Set<string>>();
  function add(file: string, reason: string) {
    if (!reasons.has(file)) reasons.set(file, new Set());
    reasons.get(file)!.add(reason);
  }
  for (const { test, covers, failed } of evidence) {
    if (covers.some(f => diagnostics.has(f))) add(test, 'covers-diagnostic');
    if (covers.some(f => imports.has(f))) add(test, 'covers-import');
    if (failed) add(test, 'previous-failure');
  }

  let graph: 'available' | 'missing' | 'unavailable' | 'stale' = 'missing';
  const dbPath = getDatabasePath(path.resolve(root));
  if (fs.existsSync(dbPath)) {
    try {
      // Avoid CodeGraph.open(), which can migrate a checkout's database.
      const local = validatePathWithinRoot(root, dbPath);
      if (!local) throw new Error('Index outside checkout');
      const { db } = createDatabase(local, { readOnly: true });
      try {
        db.exec('BEGIN');
        const q = new QueryBuilder(db);
        const edges = new Map<string, string[]>();
        const dependents = async (file: string) => {
          if (!edges.has(file)) edges.set(file, q.getDependentFilePaths(file));
          return edges.get(file)!;
        };
        const visited = new Set<string>();
        for (const [roots, reason] of [[diagnostics, 'depends-on-diagnostic'], [imports, 'depends-on-import']] as const) {
          const result = await affectedTests([...roots], depth, isTestFile, dependents);
          for (const file of result.affectedTests) {
            visited.add(file);
            add(file, reason);
          }
        }
        // Check only the paths used by this walk. New unindexed files can still be missed.
        for (const file of edges.keys()) visited.add(file);
        const stale = q.getMetadata('index_state') !== 'complete' ||
          Number(q.getMetadata('indexed_with_extraction_version')) !== EXTRACTION_VERSION ||
          [...visited].some(file => {
            const record = q.getFileByPath(file);
            const abs = validatePathWithinRoot(root, file);
            const stat = abs && fs.statSync(abs, { throwIfNoEntry: false });
            return !record || !stat || !stat.isFile() || stat.size !== record.size ||
              hashContent(fs.readFileSync(abs, 'utf8')) !== record.contentHash;
          });
        graph = stale ? 'stale' : 'available';
      } finally {
        db.close();
      }
    } catch {
      graph = 'unavailable';
    }
  }

  const tests = [...reasons].map(([file, set]) => ({ file, reasons: priority.filter(r => set.has(r)) }));
  tests.sort((a, b) => priority.indexOf(a.reasons[0]!) - priority.indexOf(b.reasons[0]!) ||
    Number(b.reasons.includes('previous-failure')) - Number(a.reasons.includes('previous-failure')) ||
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return { graph, depth, fullCI: true, tests };
}
