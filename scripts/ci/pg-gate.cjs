/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

'use strict';

// Anti-false-green gate for the *-pg.test.ts suites: every expected suite file
// must be present in the report, passed, and ran at least one assertion (so a
// skipped suite, or one that never connected, fails CI instead of passing).

const fs = require('fs');
const path = require('path');

const reportPath = process.argv[2] || 'pg-results.json';
const mode = process.argv[3] || 'deterministic';

const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

if (
  report.success !== true ||
  report.numFailedTests !== 0 ||
  report.numPendingTests !== 0 ||
  report.numTodoTests !== 0 ||
  report.numPassedTests < 1
) {
  throw new Error(
    `Top-level gate failed (${reportPath}): success=${report.success} passed=${report.numPassedTests} ` +
      `failed=${report.numFailedTests} pending=${report.numPendingTests} todo=${report.numTodoTests}`
  );
}

const all = fs
  .readdirSync(path.join(process.cwd(), '__tests__'))
  .filter((f) => f.endsWith('-pg.test.ts'))
  .sort();
// Chaos suites (slow, seeded) run in their own job step; every other *-pg suite is deterministic.
const isChaos = (f) => /chaos/.test(f);
const expectedFiles = mode === 'chaos' ? all.filter(isChaos) : all.filter((f) => !isChaos(f));

if (expectedFiles.length < 1) {
  throw new Error(`No expected *-pg.test.ts files found for mode '${mode}'`);
}

const byBase = new Map((report.testResults || []).map((r) => [path.basename(r.name), r]));

for (const file of expectedFiles) {
  const res = byBase.get(file);
  if (!res) throw new Error(`Missing expected PostgreSQL suite in ${reportPath}: ${file}`);
  const assertions = res.assertionResults || [];
  if (
    res.status !== 'passed' ||
    assertions.length < 1 ||
    assertions.some((a) => a.status !== 'passed')
  ) {
    throw new Error(`PostgreSQL suite did not fully pass: ${file} (status=${res.status}, assertions=${assertions.length})`);
  }
}

console.log(`PostgreSQL gate passed (${mode}): ${expectedFiles.length} suite file(s), ${report.numPassedTests} tests.`);
