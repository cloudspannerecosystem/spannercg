/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { EdgeKind, NodeKind } from '../../src/types.js';

export interface ExpectedPath {
  from: string;
  to: string;
  kinds: EdgeKind[];
}

export interface EvalTestCase {
  id: string;
  query: string;
  api: 'searchNodes' | 'findRelevantContext';
  expectedSymbols: string[];
  expectedPath?: ExpectedPath;
  kinds?: NodeKind[];
  options?: Record<string, unknown>;
}

export interface EvalResult {
  caseId: string;
  pass: boolean;
  outcome: 'pass' | 'fail' | 'unknown' | 'error';
  reason?: string;
  path?: Array<{ qualifiedName: string; filePath: string; startLine: number; endLine: number; viaLine?: number }>;
  evidence?: {
    testCandidates: string[];
    examples: string[];
    fixtures: string[];
    benchmarks: string[];
    // A static graph alone cannot establish execution.
    executedTests: string[] | null;
  };
  recall: number;
  mrr: number;
  foundSymbols: string[];
  missedSymbols: string[];
  nodeCount?: number;
  edgeCount?: number;
  edgeDensity?: number;
  latencyMs: number;
}

export interface EvalReport {
  timestamp: string;
  codebasePath: string;
  codegraphSha: string;
  codebaseSha: string | null;
  summary: {
    total: number;
    passed: number;
    failed: number;
    unknown: number;
    errors: number;
    p50Ms: number;
    p95Ms: number;
    meanRecall: number;
    meanMRR: number;
  };
  results: EvalResult[];
}
