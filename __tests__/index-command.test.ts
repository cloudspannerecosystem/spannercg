/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Regression coverage for issue #874: `spannercg index` produced 0 nodes / 0
 * edges while `spannercg init` worked, and appeared to wipe the graph.
 *
 * Root cause: `index` ran a full extraction against the already-populated DB
 * without clearing it first. Every file's content hash still matched, so the
 * orchestrator skipped re-inserting all of them, and the run reported its delta
 * (after - before = 0) as "0 nodes, 0 edges". The fix makes `index` a true full
 * rebuild — clear, then re-index — so it produces the same complete result as a
 * fresh `init`.
 *
 * Exercised end-to-end against the built binary so the CLI wiring (not just the
 * library) is covered.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { DatabaseConnection } from '../src/db';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

/** Normalize a PRAGMA read across return shapes (array | object | scalar). */
function pragmaValue(raw: unknown, key: string): unknown {
  const row = Array.isArray(raw) ? raw[0] : raw;
  if (row !== null && typeof row === 'object') return (row as Record<string, unknown>)[key];
  return row;
}

function runCodegraph(args: string[], cwd: string): string {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, SPANNERCG_NO_DAEMON: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function graphCounts(dir: string): Promise<{ nodes: number; edges: number }> {
  const cg = await CodeGraph.openForQueries(dir);
  try {
    const stats = (await cg.getStats());
    return { nodes: stats.nodeCount, edges: stats.edgeCount };
  } finally {
    cg.close();
  }
}

describe('mixed-language caller coverage (#82)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-callers-'));
    fs.writeFileSync(path.join(dir, 'control.py'), 'def hello():\n    return "ok"\ndef run():\n    return hello()\n');
    fs.writeFileSync(path.join(dir, 'demo.sh'), [
      '#!/usr/bin/env bash',
      'say_hello() { echo ok; }',
      'greet() { say_hello; }',
      'say_hello',
    ].join('\n'));
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('distinguishes missing symbols from functions with no callers in JSON', () => {
    fs.writeFileSync(path.join(dir, 'worker.py'), [
      'class Worker:', '    def execute(self): pass', '    def start(self): self.execute()',
    ].join('\n'));
    runCodegraph(['index', '--no-store-source'], dir);
    const query = (name: string) => JSON.parse(runCodegraph(['callers', name, '-j'], dir));
    expect(query('hello').callers).toMatchObject([{ name: 'run' }]);
    expect(query('Worker.execute').callers).toMatchObject([{ name: 'start' }]);
    expect(query('Worker::execute').callers).toMatchObject([{ name: 'start' }]);
    expect(query('run')).toEqual({ symbol: 'run', callers: [] });
    expect(query('absent_symbol')).toEqual({ symbol: 'absent_symbol', found: false, callers: [] });
    for (const symbol of ['say_hell', 'SAY_HELLO']) {
      expect(query(symbol)).toEqual({ symbol, found: false, callers: [] });
    }
    expect(runCodegraph(['callers', 'say_hell'], dir)).toContain('greet');
    expect(runCodegraph(['callers', 'absent_symbol'], dir)).toContain('Symbol "absent_symbol" not found');
  }, 30_000);

  it('looks up exact names independently of search ranking and filename suffixes', () => {
    fs.writeFileSync(path.join(dir, 'Bar.java'), [
      'package com.example.foo;',
      'class Bar { void greet() {} void start() { greet(); } }',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'busy.py'), [
      ...Array.from({ length: 80 }, (_, i) => `def worker_execute_${i}(): pass`),
      'class Worker:', '    def execute(self): pass', '    def dispatch(self): self.execute()',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'short.sh'), '_() { :; }\n_\n');
    runCodegraph(['index', '--no-store-source'], dir);
    const query = (name: string) => JSON.parse(runCodegraph(['callers', name, '-j'], dir));
    for (const symbol of ['com.example.foo::Bar::greet', 'com.example.foo.Bar.greet']) {
      expect.soft(query(symbol).callers).toMatchObject([{ name: 'start' }]);
    }
    expect.soft(query('Worker.execute').callers).toMatchObject([{ name: 'dispatch' }]);
    expect.soft(query('_').callers).toMatchObject([{ name: 'short.sh', callLine: 2 }]);
    expect.soft(query('py')).toEqual({ symbol: 'py', found: false, callers: [] });
  }, 30_000);

  it('ignores shell filenames and function names when resolving Python receivers', () => {
    fs.writeFileSync(path.join(dir, 'tools.sh'), 'Config() { :; }\n');
    fs.writeFileSync(path.join(dir, 'app.py'), [
      'class Tools:', '    def sh(self): pass',
      'class DB:', '    def get(self): pass',
      'def invoke(tools): tools.sh()',
      'def read(config): return config.get("key")',
    ].join('\n'));
    runCodegraph(['index', '--no-store-source'], dir);
    const query = (name: string) => JSON.parse(runCodegraph(['callers', name, '-j'], dir));
    expect.soft(query('sh').callers).toMatchObject([{ name: 'invoke', filePath: 'app.py' }]);
    expect.soft(query('get')).toEqual({ symbol: 'get', callers: [] });
  }, 30_000);

  it('reports both function and file callers without storing source', () => {
    fs.writeFileSync(path.join(dir, 'other.bash'), 'say_hello\nhello\n');
    fs.appendFileSync(path.join(dir, 'control.py'), 'def unrelated():\n    say_hello()\n    SAY_HELLO()\n');
    runCodegraph(['index', '--no-store-source'], dir);
    const { callers } = JSON.parse(runCodegraph(['callers', 'say_hello', '--json'], dir));
    expect(callers).toHaveLength(2);
    expect(callers).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'greet', kind: 'function', callLine: 3 }),
      expect.objectContaining({ name: 'demo.sh', kind: 'file', callLine: 4 }),
    ]));
  }, 30_000);

  it('keeps shell functions out of qualified and framework lookups', () => {
    fs.writeFileSync(path.join(dir, 'requirements.txt'), 'fastapi\n');
    fs.writeFileSync(path.join(dir, 'main.py'), [
      'from external import get_token',
      'def api(): return get_token()',
      'def release(lib): lib.deploy()',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'tools.sh'), [
      'get_token() { :; }', 'lib.deploy() { :; }', 'get_token', 'lib.deploy',
    ].join('\n'));
    runCodegraph(['index', '--no-store-source'], dir);
    for (const symbol of ['get_token', 'lib.deploy']) {
      const result = JSON.parse(runCodegraph(['callers', symbol, '-j'], dir));
      expect(result.callers).toMatchObject([{ name: 'tools.sh' }]);
    }
  }, 30_000);

  it('includes rare unsupported extensions beyond the ten most common', () => {
    for (let i = 0; i < 11; i++) fs.writeFileSync(path.join(dir, 'file.ext' + i), '');
    fs.writeFileSync(path.join(dir, 'script.fish'), '');
    expect(runCodegraph(['index'], dir)).toContain('.fish (1)');
  }, 30_000);

  it.each([false, true])('counts skipped files with and without extensions (git=%s)', git => {
    if (git) execFileSync('git', ['init', '-q'], { cwd: dir });
    fs.writeFileSync(path.join(dir, '.gitignore'), '.gitignore\nignored.xyz\nignored\n');
    for (const file of ['one.xyz', 'two.XYZ', 'ignored.xyz', 'ignored']) fs.writeFileSync(path.join(dir, file), '');
    fs.writeFileSync(path.join(dir, 'tool'), '#!/usr/bin/env bash\nlaunch() { :; }\n');
    fs.mkdirSync(path.join(dir, 'conf'));
    fs.writeFileSync(path.join(dir, 'conf', 'routes'), '# Play routes\n');
    const output = runCodegraph(['index'], dir);
    expect(output).toContain('Indexed 3 files');
    expect(output).toContain('.xyz (2)');
    expect(output).toContain('(no extension) (1)');
    expect(output).not.toContain('PARTIAL');
  }, 30_000);
});

describe('spannercg index — full re-index keeps the graph populated (#874)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-index-cmd-'));
    // A couple of files with a call edge so there is a non-trivial graph to
    // (fail to) reproduce.
    fs.writeFileSync(
      path.join(tempDir, 'a.ts'),
      `export function greet(name: string) { return hello(name); }\n` +
        `export function hello(n: string) { return 'hi ' + n; }\n`,
    );
    fs.writeFileSync(
      path.join(tempDir, 'b.ts'),
      `import { greet } from './a';\nexport function main() { return greet('world'); }\n`,
    );
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('reproduces init\'s node/edge counts instead of emptying the index', async () => {
    runCodegraph(['index'], tempDir);
    const afterInit = await graphCounts(tempDir);
    expect(afterInit.nodes).toBeGreaterThan(0);
    expect(afterInit.edges).toBeGreaterThan(0);

    const out = runCodegraph(['index'], tempDir);
    const afterIndex = await graphCounts(tempDir);

    // The graph is still fully populated — `index` rebuilt it, it did not wipe it.
    expect(afterIndex.nodes).toBe(afterInit.nodes);
    expect(afterIndex.edges).toBe(afterInit.edges);

    // ...and the CLI reported the real counts, never the misleading "0 nodes".
    expect(out).not.toMatch(/\b0 symbols, 0 relationships\b/);
    expect(out).toMatch(new RegExp(`\\b${afterInit.nodes} symbols\\b`));
  });

  it('is idempotent: a second index does not grow the graph', async () => {
    runCodegraph(['index'], tempDir);
    runCodegraph(['index'], tempDir);
    const first = await graphCounts(tempDir);
    runCodegraph(['index'], tempDir);
    const second = await graphCounts(tempDir);

    // A clean rebuild each time — no duplicate (re-resolved) edges accumulating
    // across runs (the C# "+18 edges" symptom in the report).
    expect(second.nodes).toBe(first.nodes);
    expect(second.edges).toBe(first.edges);
  });

  it('--quiet path also rebuilds a populated graph', async () => {
    runCodegraph(['index'], tempDir);
    const afterInit = await graphCounts(tempDir);

    runCodegraph(['index', '--quiet'], tempDir);
    const afterIndex = await graphCounts(tempDir);

    expect(afterIndex.nodes).toBe(afterInit.nodes);
    expect(afterIndex.edges).toBe(afterInit.edges);
  });
});

/**
 * Regression coverage for issue #1067: a full re-index must RECOVER an existing
 * oversized/stale index from earlier versions, not wedge on it.
 *
 * Root cause: `index` opened the old database and DELETE-d every row to clear
 * it. With FTS triggers firing per deleted node, a pre-fix poisoned graph (an
 * ignored gitlink corpus scanned into ~1.6M nodes + a multi-GB WAL, #1065) took
 * well over the 60s liveness-watchdog window to clear, so the process was
 * SIGKILLed before scanning even began and the bad state could never be rebuilt
 * away. The fix discards (unlinks) the database files and re-initializes a fresh
 * one — O(1) regardless of size — so `index` recovers any prior state.
 */
describe('spannercg index — recovers a stale/oversized prior index (#1067)', () => {
  let tempDir: string;
  const dbPath = (dir: string) => path.join(dir, '.spannercg', 'spannercg.db');

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-index-recover-'));
    fs.writeFileSync(
      path.join(tempDir, 'a.ts'),
      `export function greet(name: string) { return hello(name); }\n` +
        `export function hello(n: string) { return 'hi ' + n; }\n`,
    );
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('rebuilds to the current disk state, discarding content for files that no longer exist', async () => {
    // Stand in for the "old graph indexed an ignored corpus" shape: index a tree
    // that also has a junk/ directory, then delete junk/ from disk so the DB now
    // carries stale nodes for paths that should no longer be indexed.
    const junkDir = path.join(tempDir, 'junk');
    fs.mkdirSync(junkDir);
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(junkDir, `j${i}.ts`), `export function j${i}() { return ${i}; }\n`);
    }
    runCodegraph(['index'], tempDir);
    const withJunk = await graphCounts(tempDir);

    // Remove the corpus from disk. The DB still holds its nodes — the stale,
    // oversized prior state #1067 is about.
    fs.rmSync(junkDir, { recursive: true, force: true });

    runCodegraph(['index'], tempDir);
    const recovered = await graphCounts(tempDir);

    // The rebuild reflects only what's on disk now — the junk nodes are gone…
    expect(recovered.nodes).toBeLessThan(withJunk.nodes);

    // …and the result is identical to a fresh init of the same (now-smaller) tree.
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-index-fresh-'));
    try {
      fs.copyFileSync(path.join(tempDir, 'a.ts'), path.join(fresh, 'a.ts'));
      runCodegraph(['index'], fresh);
      const freshCounts = await graphCounts(fresh);
      expect(recovered.nodes).toBe(freshCounts.nodes);
      expect(recovered.edges).toBe(freshCounts.edges);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });

  // The fix rebuilds a fresh DB rather than DELETE-ing rows in place. Prove it
  // with a header sentinel: PRAGMA user_version survives an in-place clear but
  // not a from-scratch recreate. (An inode check is unreliable — ext4/overlayfs
  // recycle the inode number after unlink+recreate.)
  it('rebuilds a fresh database rather than clearing the old one in place', async () => {
    runCodegraph(['index'], tempDir);

    const stamp = DatabaseConnection.open(dbPath(tempDir));
    stamp.getDb().pragma('user_version = 4242');
    stamp.close();

    runCodegraph(['index'], tempDir);

    const check = DatabaseConnection.open(dbPath(tempDir));
    const userVersion = pragmaValue(check.getDb().pragma('user_version'), 'user_version');
    check.close();

    // Sentinel gone → `index` discarded the old DB and rebuilt it, the path that
    // avoids the per-row FTS delete wedge on a poisoned graph (#1067).
    expect(Number(userVersion)).not.toBe(4242);

    // …and the graph is intact afterwards.
    const counts = await graphCounts(tempDir);
    expect(counts.nodes).toBeGreaterThan(0);
    expect(counts.edges).toBeGreaterThan(0);
  });
});
