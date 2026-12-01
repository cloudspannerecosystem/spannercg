/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * CLI explore via the warm daemon (task #67): `spannercg explore` routes
 * through the project's shared daemon — spawning one when absent — so the
 * open graph + built search index survive between invocations instead of
 * being rebuilt per call.
 *
 * Proof points pinned here (real spawned CLI, real daemon, tiny fixture):
 *  1. First call answers correctly AND leaves a daemon behind (daemon.pid).
 *  2. Second call reuses the SAME daemon (pid-stable — the reuse proof that
 *     doesn't flake the way timing assertions do).
 *  3. --no-daemon serves in-process and leaves no daemon behind.
 *  4. SPANNERCG_NO_DAEMON=1 behaves like --no-daemon.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getDaemonPidPath, getDaemonRuntimeDir } from '../src/mcp/daemon-paths';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

function canonicalRoot(root: string): string {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}

function readDaemonPid(root: string): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(getDaemonPidPath(canonicalRoot(root)), 'utf8')) as { pid?: number };
    return typeof raw.pid === 'number' ? raw.pid : null;
  } catch {
    return null;
  }
}

function runExplore(root: string, query: string, extraArgs: string[] = [], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync(process.execPath, [CLI, 'explore', query, '-p', root, ...extraArgs], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, SPANNERCG_TELEMETRY: '0', ...env },
  });
}

describe.runIf(fs.existsSync(CLI))('CLI explore via daemon', () => {
  let dir: string;
  const daemonPids: number[] = [];

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-daemon-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'orders.ts'),
      'export function cancelOrder(orderId: string): void {\n  releaseStock(orderId);\n}\n' +
      'export function releaseStock(orderId: string): void {\n  console.log(orderId);\n}\n');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture'], { cwd: dir });
    execFileSync(process.execPath, [CLI, 'index', dir, '--quiet'], {
      timeout: 120_000, stdio: 'pipe',
      env: { ...process.env, SPANNERCG_TELEMETRY: '0', SPANNERCG_NO_WATCH: '1' },
    });
  }, 150_000);

  afterAll(() => {
    // Reap every daemon the tests spawned; best-effort (idle timeout would
    // get them eventually, but tests must not leak processes).
    for (const pid of daemonPids) {
      try { process.kill(pid); } catch { /* already gone */ }
    }
    fs.rmSync(getDaemonRuntimeDir(canonicalRoot(dir)), { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('first call answers and leaves a warm daemon behind', () => {
    expect(readDaemonPid(dir)).toBeNull(); // clean slate
    const out = runExplore(dir, 'how does cancelOrder release stock? cancelOrder releaseStock');
    expect(out).toContain('cancelOrder');
    expect(out).toContain('releaseStock');
    const pid = readDaemonPid(dir);
    expect(pid).not.toBeNull();
    daemonPids.push(pid!);
    // The daemon is a real live process.
    expect(() => process.kill(pid!, 0)).not.toThrow();
  }, 90_000);

  it('second call reuses the SAME daemon (pid-stable)', () => {
    const before = readDaemonPid(dir);
    expect(before).not.toBeNull();
    const out = runExplore(dir, 'releaseStock');
    expect(out).toContain('releaseStock');
    expect(readDaemonPid(dir)).toBe(before);
  }, 60_000);

  it('--no-daemon serves in-process; SPANNERCG_NO_DAEMON=1 too', () => {
    // Kill the running daemon so "no new daemon appears" is provable.
    const pid = readDaemonPid(dir);
    if (pid) { try { process.kill(pid); } catch { /* gone */ } }
    fs.rmSync(getDaemonPidPath(canonicalRoot(dir)), { force: true });

    const flagOut = runExplore(dir, 'releaseStock', ['--no-daemon']);
    expect(flagOut).toContain('releaseStock');
    expect(readDaemonPid(dir)).toBeNull();

    const envOut = runExplore(dir, 'cancelOrder', [], { SPANNERCG_NO_DAEMON: '1' });
    expect(envOut).toContain('cancelOrder');
    expect(readDaemonPid(dir)).toBeNull();
  }, 90_000);
});
