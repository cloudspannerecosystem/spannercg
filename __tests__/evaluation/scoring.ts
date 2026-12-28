/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { createHash } from 'node:crypto';
import type { Edge, Node, Subgraph } from '../../src/types.js';
import { isTestSource } from '../../src/search/query-utils.js';
import { testCases } from './test-cases.js';
import type { EvalResult, ExpectedPath } from './types.js';

export const PASS_THRESHOLD = 0.5;

export function scoreSearchNodes(
  caseId: string,
  expectedSymbols: string[],
  results: Array<{ node: { name: string }; score: number }>,
  latencyMs: number
): EvalResult {
  const expected = new Set(expectedSymbols.map(s => s.toLowerCase()));
  const first = results.findIndex(r => expected.has(r.node.name.toLowerCase()));
  const names = new Set(results.map(r => r.node.name.toLowerCase()));
  const found = expectedSymbols.filter(s => names.has(s.toLowerCase()));
  const missed = expectedSymbols.filter(s => !names.has(s.toLowerCase()));
  const recall = expectedSymbols.length ? found.length / expectedSymbols.length : 0;
  const mrr = first < 0 ? 0 : 1 / (first + 1);

  return {
    caseId,
    pass: recall >= PASS_THRESHOLD,
    outcome: recall >= PASS_THRESHOLD ? 'pass' : 'fail',
    recall,
    mrr,
    foundSymbols: found,
    missedSymbols: missed,
    latencyMs,
  };
}

/** Source bytes come from one pinned Git revision, never the working tree. */
export interface PinnedSources {
  revision: string;
  files: ReadonlyMap<string, { text: string; indexedHash: string }>;
}

type PathVerdict = Pick<EvalResult, 'outcome' | 'path' | 'reason'>;

// Match an entire source identifier. For example, a citation of persistLater
// cannot establish that the caller references persist.
function cites(line: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return !!escaped && new RegExp('(?<![\\p{ID_Continue}$])' + escaped + '(?![\\p{ID_Continue}$])', 'u').test(line);
}

function verifyPath(graph: Subgraph, expected: ExpectedPath, sources?: PinnedSources): PathVerdict {
  const nodes = [...graph.nodes.values()];
  const starts = nodes.filter(n => n.qualifiedName === expected.from);
  const ends = nodes.filter(n => n.qualifiedName === expected.to);
  if (starts.length !== 1 || ends.length !== 1 || starts[0]!.id === ends[0]!.id) {
    return { outcome: 'fail', reason: 'Missing or ambiguous qualified endpoints' };
  }
  const from = starts[0]!, to = ends[0]!;
  const cache = new Map<string, string[]>();
  let unavailable = false;
  function validatedLines(node: Node): string[] | undefined {
    let lines = cache.get(node.filePath);
    if (!lines) {
      const file = sources?.files.get(node.filePath);
      if (!file || !sources?.revision) { unavailable = true; return; }
      if (createHash('sha256').update(file.text).digest('hex') !== file.indexedHash) return;
      lines = file.text.split('\n');
      cache.set(node.filePath, lines);
    }
    if (!Number.isInteger(node.startLine) || !Number.isInteger(node.endLine) ||
        node.startLine < 1 || node.startLine > node.endLine || node.endLine > lines.length) return;
    if (!lines.slice(node.startLine - 1, node.endLine).some(l => cites(l, node.name))) return;
    return lines;
  }

  // Independently validate only the answer's edges. Asking the full graph
  // for a path here could repair an incomplete answer and falsely pass it.
  const queue = [from];
  const parent = new Map<string, Edge>();
  for (const caller of queue) {
    for (const edge of graph.edges) {
      if (edge.source !== caller.id || !expected.kinds.includes(edge.kind) ||
          edge.target === from.id || parent.has(edge.target)) continue;
      const callee = graph.nodes.get(edge.target);
      if (!callee) continue;
      const lines = validatedLines(caller);
      if (!lines || !validatedLines(callee)) continue;
      if (edge.kind === 'contains') {
        if (caller.filePath !== callee.filePath || caller.startLine > callee.startLine || caller.endLine < callee.endLine) continue;
      } else {
        if (!edge.line || !Number.isInteger(edge.line) || edge.line < caller.startLine || edge.line > caller.endLine ||
            !cites(lines[edge.line - 1]!, callee.name)) continue;
      }

      parent.set(callee.id, edge);
      if (callee.id !== to.id) { queue.push(callee); continue; }
      const path: NonNullable<EvalResult['path']> = [];
      let step = to;
      while (true) {
        const { qualifiedName, filePath, startLine, endLine } = step;
        const via = parent.get(step.id);
        path.unshift({ qualifiedName, filePath, startLine, endLine, viaLine: via?.line });
        if (!via) break;
        step = graph.nodes.get(via.source)!;
      }
      return { outcome: 'pass', path };
    }
  }
  return unavailable
    ? { outcome: 'unknown', reason: 'Pinned source unavailable' }
    : { outcome: 'fail', reason: 'No directed path with valid source citations' };
}

function classifyFiles(graph: Subgraph): NonNullable<EvalResult['evidence']> {
  const evidence: NonNullable<EvalResult['evidence']> = {
    testCandidates: [], fixtures: [], examples: [], benchmarks: [], executedTests: null,
  };
  for (const file of new Set([...graph.nodes.values()].map(n => n.filePath).filter(Boolean))) {
    const path = file.replace(/\\/g, '/');
    if (/(^|\/)(__fixtures__|fixtures?|testdata)\//i.test(path)) evidence.fixtures.push(file);
    else if (/(^|\/)(benchmarks?|benches)\//i.test(path)) evidence.benchmarks.push(file);
    else if (isTestSource(path)) evidence.testCandidates.push(file);
    else if (/(^|\/)(examples?|samples?|demos?)\//i.test(path)) evidence.examples.push(file);
  }
  return evidence;
}

export function scoreFindRelevantContext(
  caseId: string,
  expectedSymbols: string[],
  subgraph: Subgraph,
  latencyMs: number,
  sources?: PinnedSources,
  expectedPath = testCases.find(tc => tc.id === caseId)?.expectedPath,
): EvalResult {
  const names = new Set([...subgraph.nodes.values()].map(n => n.name.toLowerCase()));
  const found = expectedSymbols.filter(s => names.has(s.toLowerCase()));
  const missed = expectedSymbols.filter(s => !names.has(s.toLowerCase()));
  const recall = expectedSymbols.length ? found.length / expectedSymbols.length : 0;
  const nodeCount = subgraph.nodes.size;
  const edgeCount = subgraph.edges.length;
  let verdict: PathVerdict;
  if (subgraph.truncated) {
    // A returned path can still be checked without claiming complete retrieval.
    const path = expectedPath && verifyPath(subgraph, expectedPath, sources).path;
    verdict = { outcome: 'unknown', reason: 'Retrieval budget reached', ...(path && { path }) };
  } else if (expectedPath) verdict = verifyPath(subgraph, expectedPath, sources);
  else verdict = { outcome: recall >= PASS_THRESHOLD ? 'pass' : 'fail' };

  return {
    caseId, ...verdict, pass: verdict.outcome === 'pass',
    recall, mrr: 0, foundSymbols: found, missedSymbols: missed,
    nodeCount, edgeCount, edgeDensity: nodeCount ? edgeCount / nodeCount : 0,
    evidence: classifyFiles(subgraph), latencyMs,
  };
}
