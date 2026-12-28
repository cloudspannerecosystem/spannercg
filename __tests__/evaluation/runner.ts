/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CodeGraph } from '../../src/index.js';
import { scoreSearchNodes, scoreFindRelevantContext, type PinnedSources } from './scoring.js';
import { testCases } from './test-cases.js';
import type { EvalReport, EvalResult } from './types.js';
import type { Subgraph } from '../../src/types.js';

const codebasePath = process.env.EVAL_CODEBASE || process.argv[2];
if (!codebasePath) {
  console.error('Usage: EVAL_CODEBASE=/path/to/codebase npx tsx __tests__/evaluation/runner.ts');
  console.error('   or: npx tsx __tests__/evaluation/runner.ts /path/to/codebase');
  process.exit(1);
}

const resolvedPath = path.resolve(codebasePath);
if (!fs.existsSync(path.join(resolvedPath, '.spannercg', 'spannercg.db'))) {
  console.error(`No .spannercg/spannercg.db found at ${resolvedPath}`);
  process.exit(1);
}

function revision(cwd: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch { return null; }
}

const codegraphSha = revision(__dirname) ?? 'unknown';
const codebaseSha = revision(resolvedPath);

async function pinnedSources(cg: CodeGraph, graph: Subgraph): Promise<PinnedSources | undefined> {
  if (!codebaseSha || graph.truncated) return;
  const files = new Map<string, { text: string; indexedHash: string }>();
  for (const filePath of new Set([...graph.nodes.values()].map(node => node.filePath))) {
    const record = await cg.getFile(filePath);
    if (!record) continue;
    try {
      const text = execFileSync('git', ['cat-file', 'blob', codebaseSha + ':./' + filePath], {
        cwd: resolvedPath, encoding: 'utf8', stdio: 'pipe', maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      });
      files.set(filePath, { text, indexedHash: record.contentHash });
    } catch { /* A missing pinned file is unknown, never replaced with working-tree bytes. */ }
  }
  return { revision: codebaseSha, files };
}

console.log(`\nCodeGraph Eval — ${path.basename(resolvedPath)}`);
console.log(`Codebase: ${resolvedPath}`);
console.log(`Evaluator commit: ${codegraphSha}`);
console.log(`Indexed repository commit: ${codebaseSha ?? 'unavailable'}`);
console.log(`Cases:    ${testCases.length}`);
console.log('');

async function run() {
  const cg = await CodeGraph.openForQueries(resolvedPath);
  const results: EvalResult[] = [];

  for (const tc of testCases) {
    const start = performance.now();

    try {
      if (tc.api === 'searchNodes') {
        const hits = await cg.searchNodes(tc.query, { limit: 10, kinds: tc.kinds, ...tc.options });
        results.push(scoreSearchNodes(tc.id, tc.expectedSymbols, hits, performance.now() - start));
      } else {
        const graph = await cg.findRelevantContext(tc.query, {
          searchLimit: 8, traversalDepth: 3, maxNodes: 80, minScore: 0.2, ...tc.options,
        });
        // Source validation is evaluator work. Exclude it from retrieval latency.
        const latency = performance.now() - start;
        const sources = tc.expectedPath ? await pinnedSources(cg, graph) : undefined;
        results.push(scoreFindRelevantContext(tc.id, tc.expectedSymbols, graph, latency, sources, tc.expectedPath));
      }
    } catch (err) {
      results.push({
        caseId: tc.id, pass: false, outcome: 'error', reason: String(err), recall: 0, mrr: 0,
        foundSymbols: [], missedSymbols: tc.expectedSymbols, latencyMs: performance.now() - start,
      });
    }
  }

  cg.close();

  // Print results table
  const maxIdLen = Math.max(...results.map((r) => r.caseId.length));

  for (const r of results) {
    const status = r.outcome.toUpperCase().padEnd(7);
    if (r.reason) console.log(`  ${r.caseId}: ${r.reason}`);
    const id = r.caseId.padEnd(maxIdLen);
    const recall = `recall=${r.recall.toFixed(2)}`;
    const extra =
      r.edgeDensity !== undefined
        ? `density=${r.edgeDensity.toFixed(2)}`
        : `mrr=${r.mrr.toFixed(2)}`;
    const latency = `${Math.round(r.latencyMs)}ms`;

    console.log(`  ${id}  ${status}  ${recall}  ${extra}  ${latency}`);

    if (r.missedSymbols.length > 0) {
      console.log(`  ${' '.repeat(maxIdLen)}        missed: ${r.missedSymbols.join(', ')}`);
    }
  }

  // Summary
  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter(r => r.outcome === 'fail').length;
  const unknown = results.filter(r => r.outcome === 'unknown').length;
  const errors = results.filter(r => r.outcome === 'error').length;
  const times = results.map(r => r.latencyMs).sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(p * times.length) - 1] ?? 0;
  const p50Ms = percentile(0.50), p95Ms = percentile(0.95);
  const meanRecall = results.reduce((s, r) => s + r.recall, 0) / results.length;
  const mrrResults = results.filter((_, i) => testCases[i]?.api === 'searchNodes');
  const meanMRR =
    mrrResults.length > 0 ? mrrResults.reduce((s, r) => s + r.mrr, 0) / mrrResults.length : 0;

  console.log('');
  const summaryColor = passed === results.length ? '\x1b[32m' : '\x1b[33m';
  console.log(
    `${summaryColor}SUMMARY: ${passed}/${results.length} passed | ${unknown} unknown | ${errors} errors | p50=${Math.round(p50Ms)}ms p95=${Math.round(p95Ms)}ms | recall=${meanRecall.toFixed(2)} | mrr=${meanMRR.toFixed(2)}\x1b[0m`
  );

  // Save JSON report
  const report: EvalReport = {
    timestamp: new Date().toISOString(),
    codebasePath: resolvedPath,
    codegraphSha,
    codebaseSha,
    summary: { total: results.length, passed, failed, unknown, errors, p50Ms, p95Ms, meanRecall, meanMRR },
    results,
  };

  const resultsDir = path.join(__dirname, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const reportFile = path.join(
    resultsDir,
    `${new Date().toISOString().replace(/[:.]/g, '-')}.json`
  );
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(`\nReport saved: ${reportFile}`);

  process.exit(passed === results.length ? 0 : 1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
