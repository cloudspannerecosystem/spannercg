/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { onTestFinished } from 'vitest';
import { CodeGraph } from '../../src';

/** A fresh local index per test, including cleanup on assertion failure. */
export function temporaryGraph(Graph = CodeGraph) {
  const dir = mkdtempSync(join(tmpdir(), 'cg-language-'));
  const graph = Graph.initSync(dir);
  onTestFinished(() => {
    graph.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { graph, dir };
}
