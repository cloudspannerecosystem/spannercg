/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Files the scanner admits (isSourceFile) but the indexer cannot turn into
 * graph data — unsupported language, oversized, parse-error-with-zero-nodes
 * — must still be TRACKED after their first sync. Pre-fix they got no files
 * row, so change detection re-"added" them on every sync forever. Observed
 * at IntelliJ scale: 12 such files (extensionless IDE templates, non-mapper
 * XML) made every sync report filesAdded=12, which re-triggered the full
 * SCIP overlay (~5.5 min) on otherwise no-change syncs.
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import type { QueryBuilder } from '../src/db/queries';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

describe('unindexable-file tracking (perpetual re-add fix)', () => {
  it('tracks scanner-admitted but unindexable files; later syncs see no changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-unindex-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'good.ts'), 'export function ok(): number { return 1; }\n');
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => cg.destroy());
    await cg.indexAll({});

    // Deterministic unindexable shape: scanner-admitted (.ts) but over the
    // 1MB MAX_FILE_SIZE cap — the size early-return skips the graph write.
    // (The IntelliJ 12 included multi-MB generated XML of exactly this
    // shape.) 1.5MB of comment padding keeps the fixture cheap.
    fs.writeFileSync(path.join(dir, 'huge.ts'), `// ${'x'.repeat(1024)}\n`.repeat(1500));
    const sync1 = await cg.sync();
    // Non-vacuousness guard: the scanner must actually have admitted it.
    expect(sync1.filesAdded).toBe(1);

    const q = (cg as unknown as { queries: QueryBuilder }).queries;
    const tracked = q.getFileByPath('huge.ts');
    expect(tracked).toBeTruthy();
    expect(tracked!.nodeCount).toBe(0);

    // THE regression: pre-fix every subsequent sync reported filesAdded=1.
    const sync2 = await cg.sync();
    expect(sync2.filesAdded).toBe(0);
    expect(sync2.filesModified).toBe(0);

    // Editing it re-detects exactly once, then converges again.
    fs.appendFileSync(path.join(dir, 'huge.ts'), '// edit\n');
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(dir, 'huge.ts'), later, later);
    const sync3 = await cg.sync();
    expect(sync3.filesModified).toBe(1);
    const sync4 = await cg.sync();
    expect(sync4.filesAdded).toBe(0);
    expect(sync4.filesModified).toBe(0);
  });
});
