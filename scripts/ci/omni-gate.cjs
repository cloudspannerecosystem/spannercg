/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const reportPath = process.argv[2] || 'omni-results.json';
const mode = process.argv[3] || 'deterministic-19';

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

if (mode === 'chaos') {
  console.log(`Chaos soak passed (${report.numPassedTests} assertions, 0 pending/todo).`);
  process.exit(0);
}

const expectedFiles = fs
  .readdirSync(path.join(process.cwd(), '__tests__'))
  .filter((f) => f.endsWith('-omni.test.ts') && f !== 'registry-chaos-omni.test.ts')
  .sort();

if (expectedFiles.length < 19) {
  throw new Error(
    `Expected >= 19 deterministic *-omni.test.ts files, found ${expectedFiles.length}`
  );
}

const byBase = new Map(
  (report.testResults || []).map((r) => [path.basename(r.name), r])
);

for (const file of expectedFiles) {
  const res = byBase.get(file);
  if (!res) {
    throw new Error(`Missing expected Omni suite in ${reportPath}: ${file}`);
  }
  const assertions = res.assertionResults || [];
  if (
    res.status !== 'passed' ||
    assertions.length < 1 ||
    !assertions.every((a) => a.status === 'passed')
  ) {
    throw new Error(
      `Per-file gate failed for ${file}: status=${res.status}, assertions=${assertions.length}`
    );
  }
}

console.log(
  `Verified ${expectedFiles.length} Omni suites (${report.numPassedTests} assertions passed, 0 pending/todo).`
);
