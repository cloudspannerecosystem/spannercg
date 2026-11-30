/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Vitest globalSetup / globalTeardown:
 *  1. Canary (`R4-1c`): snapshots the real `~/.config/spannercg/config.json`
 *     (sha256, mtimeMs, mode, raw bytes) before any test runs. In teardown,
 *     verifies neither sha256 nor mtimeMs changed; if mutated or deleted,
 *     restores the file byte-for-byte from the in-memory copy and fails the run.
 *  2. Suite-wide hermetic XDG_CONFIG_HOME / APPDATA (`R4-1b`): points the
 *     coordinator and inherited worker environments at a per-run temp directory
 *     so neither in-process tests nor spawned CLI/daemon children ever resolve
 *     the real user config.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { globalConfigPath } from '../../src/setup/global-config';

export interface ConfigCanarySnapshot {
  readonly filePath: string;
  readonly existed: boolean;
  readonly rawBytes: Buffer | null;
  readonly sha256: string | null;
  readonly mtimeMs: number | null;
  readonly atime: Date | null;
  readonly mtime: Date | null;
  readonly mode: number | null;
}

export function resolveRealUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return globalConfigPath(env);
}

export function takeConfigCanarySnapshot(filePath = resolveRealUserConfigPath()): ConfigCanarySnapshot {
  if (!fs.existsSync(filePath)) {
    return {
      filePath,
      existed: false,
      rawBytes: null,
      sha256: null,
      mtimeMs: null,
      atime: null,
      mtime: null,
      mode: null,
    };
  }
  const rawBytes = fs.readFileSync(filePath);
  const stat = fs.statSync(filePath);
  const sha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
  return {
    filePath,
    existed: true,
    rawBytes,
    sha256,
    mtimeMs: stat.mtimeMs,
    atime: stat.atime,
    mtime: stat.mtime,
    mode: stat.mode & 0o777,
  };
}

function formatBackupPath(filePath: string, isoTimestamp: string): string {
  const safeTs = process.platform === 'win32' ? isoTimestamp.replace(/:/g, '-') : isoTimestamp;
  return `${filePath}.hermeticity-${safeTs}.bak`;
}

export function verifyAndRestoreConfigCanary(
  snapshot: ConfigCanarySnapshot,
  isoTimestamp: string = new Date().toISOString()
): void {
  const { filePath, existed, rawBytes, sha256, mtimeMs, atime, mtime, mode } = snapshot;
  const existsNow = fs.existsSync(filePath);

  if (!existed) {
    if (existsNow) {
      const afterBytes = fs.readFileSync(filePath);
      const afterSha256 = crypto.createHash('sha256').update(afterBytes).digest('hex');
      const backupPath = formatBackupPath(filePath, isoTimestamp);
      fs.writeFileSync(backupPath, afterBytes, { mode: 0o600 });
      fs.rmSync(filePath, { force: true });
      throw new Error(
        `[HERMETICITY VIOLATION] Real user config at ${filePath} did not exist before the test run ` +
          `but was created during tests (before sha256=null, after sha256=${afterSha256}). ` +
          `Saved current bytes to backup=${backupPath} and removed the stray file.`
      );
    }
    return;
  }

  let afterBytes: Buffer | null = null;
  let afterSha256: string | null = null;
  let afterMtimeMs: number | null = null;
  if (existsNow) {
    afterBytes = fs.readFileSync(filePath);
    const afterStat = fs.statSync(filePath);
    afterSha256 = crypto.createHash('sha256').update(afterBytes).digest('hex');
    afterMtimeMs = afterStat.mtimeMs;
  }

  if (!existsNow || afterSha256 !== sha256 || afterMtimeMs !== mtimeMs) {
    let backupNote = 'backup=none (file was deleted)';
    if (existsNow && afterBytes !== null) {
      const backupPath = formatBackupPath(filePath, isoTimestamp);
      fs.writeFileSync(backupPath, afterBytes, { mode: mode ?? 0o600 });
      backupNote = `backup=${backupPath}`;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, rawBytes!, { mode: mode ?? 0o640 });
    if (atime && mtime) {
      try {
        fs.utimesSync(filePath, atime, mtime);
      } catch {
        /* ignore utimes errors */
      }
    }
    throw new Error(
      `[HERMETICITY VIOLATION] Real user config at ${filePath} was modified or deleted during the test run ` +
        `(before sha256=${sha256} mtimeMs=${mtimeMs}, after exists=${existsNow} sha256=${afterSha256} mtimeMs=${afterMtimeMs}; ${backupNote}). ` +
        `Restored original file byte-for-byte from in-memory backup.`
    );
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  // Capture the real user config path via globalConfigPath(process.env) BEFORE overriding XDG_CONFIG_HOME / APPDATA:
  const realConfigPath = resolveRealUserConfigPath(process.env);
  const snapshot = takeConfigCanarySnapshot(realConfigPath);
  const runXdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-vitest-xdg-'));
  process.env.XDG_CONFIG_HOME = runXdgDir;
  process.env.APPDATA = runXdgDir;

  return async () => {
    try {
      fs.rmSync(runXdgDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
    verifyAndRestoreConfigCanary(snapshot);
  };
}
