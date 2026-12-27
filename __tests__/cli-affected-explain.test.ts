/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg affected --json --explain` selection metadata (#37).
 *
 * The affected-test list is selected from the indexed graph alone, so a
 * runtime-only dependency can be missing from it. `--explain` adds a
 * `selection` object saying so (basis/completeness/depth/filter) for both
 * empty and nonempty lists, while plain `--json` and `--quiet` output stay
 * exactly as before.
 *
 * Exercised end-to-end against the built binary.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

function runAffected(cwd: string, args: string[]): string {
  return execFileSync(process.execPath, [BIN, 'affected', ...args, '-p', cwd], {
    encoding: 'utf-8',
    env: { ...process.env, SPANNERCG_NO_DAEMON: '1', SPANNERCG_WASM_RELAUNCHED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('spannercg affected — --json --explain selection metadata (#37)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-affected-explain-'));
    fs.mkdirSync(path.join(tempDir, 'src'));
    // util.ts <- helper.ts <- helper.test.ts; orphan.ts has no dependents.
    fs.writeFileSync(path.join(tempDir, 'src/util.ts'), 'export function util(x: number){ return x + 1; }\n');
    fs.writeFileSync(
      path.join(tempDir, 'src/helper.ts'),
      "import { util } from './util';\nexport function helper(){ return util(1); }\n",
    );
    fs.writeFileSync(
      path.join(tempDir, 'src/helper.test.ts'),
      "import { helper } from './helper';\ntest('t', () => helper());\n",
    );
    fs.writeFileSync(path.join(tempDir, 'src/orphan.ts'), 'export const orphan = 1;\n');
    const cg = CodeGraph.initSync(tempDir);
    await cg.indexAll();
    cg.close();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('adds selection metadata alongside a nonempty affected list', () => {
    const out = JSON.parse(runAffected(tempDir, [
      'src/util.ts', '--json', '--explain', '--depth', '10', '--filter', 'src/*.test.ts',
    ]));
    expect(out.affectedTests).toEqual(['src/helper.test.ts']);
    expect(out.selection).toEqual({
      basis: 'indexed-graph',
      completeness: 'unknown',
      depth: 10,
      filter: 'src/*.test.ts',
    });
  });

  it('adds selection metadata alongside an empty affected list, filter null by default', () => {
    const out = JSON.parse(runAffected(tempDir, ['src/orphan.ts', '--json', '--explain']));
    expect(out.affectedTests).toEqual([]);
    expect(out.selection).toEqual({
      basis: 'indexed-graph',
      completeness: 'unknown',
      depth: 5,
      filter: null,
    });
  });

  it('plain --json output has no selection field', () => {
    const out = JSON.parse(runAffected(tempDir, ['src/util.ts', '--json']));
    expect(out.affectedTests).toEqual(['src/helper.test.ts']);
    expect(out).not.toHaveProperty('selection');
  });

  it.each(['abc', '-3', '0', '2.5'])(
    'rejects a --depth that is not a positive integer (%s)',
    (depth) => {
      const result = spawnSync(
        process.execPath,
        [BIN, 'affected', 'src/util.ts', '--json', '--explain', '--depth', depth, '-p', tempDir],
        {
          encoding: 'utf-8',
          env: { ...process.env, SPANNERCG_NO_DAEMON: '1', SPANNERCG_WASM_RELAUNCHED: '1' },
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Invalid --depth "${depth}"`);
      expect(result.stdout).toBe('');
    },
  );

  it('--quiet output is unchanged (file paths only)', () => {
    const out = runAffected(tempDir, ['src/util.ts', '--quiet', '--explain']);
    expect(out.split('\n').map((s) => s.trim()).filter(Boolean)).toEqual(['src/helper.test.ts']);
  });
});
