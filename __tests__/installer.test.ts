/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Installer Tests
 *
 * Tests for installer config-writer fixes:
 * - readJsonFile error handling
 *
 * (The CLAUDE.md instructions block is no longer written — see issue
 * #529. The marker-based install/uninstall self-heal is covered in
 * `installer-targets.test.ts`.)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// We test the exported functions from config-writer
import {
  writeMcpConfig,
} from '../src/installer/config-writer';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-installer-test-'));
}

function cleanupTempDir(dir: string): void {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('Installer Config Writer', () => {
  let origCwd: string;
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
    origCwd = process.cwd();
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    cleanupTempDir(tempDir);
  });

  describe('readJsonFile error handling', () => {
    it('should return empty object for non-existent file', () => {
      // writeMcpConfig reads .mcp.json - if it doesn't exist, it should create it
      writeMcpConfig('local');

      const mcpJson = path.join(tempDir, '.mcp.json');
      expect(fs.existsSync(mcpJson)).toBe(true);

      const content = JSON.parse(fs.readFileSync(mcpJson, 'utf-8'));
      expect(content.mcpServers).toBeDefined();
      expect(content.mcpServers.spannercg).toBeDefined();
    });

    it('should handle corrupted JSON by creating backup', () => {
      // Create a corrupted .mcp.json
      const mcpJson = path.join(tempDir, '.mcp.json');
      fs.writeFileSync(mcpJson, '{ this is not valid json !!!');

      // Suppress console.warn during test
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Should not throw - gracefully handles corruption
      writeMcpConfig('local');

      // Should have warned
      expect(warnSpy).toHaveBeenCalled();
      const warnMsg = warnSpy.mock.calls[0][0];
      expect(warnMsg).toContain('Warning');

      // Backup should exist
      expect(fs.existsSync(mcpJson + '.backup')).toBe(true);
      // Original backup content should be the corrupted content
      const backup = fs.readFileSync(mcpJson + '.backup', 'utf-8');
      expect(backup).toContain('this is not valid json');

      // New file should be valid JSON with spannercg config
      const content = JSON.parse(fs.readFileSync(mcpJson, 'utf-8'));
      expect(content.mcpServers.spannercg).toBeDefined();

      warnSpy.mockRestore();
    });

    it('should preserve existing valid config when adding spannercg', () => {
      const mcpJson = path.join(tempDir, '.mcp.json');
      fs.writeFileSync(mcpJson, JSON.stringify({
        mcpServers: { other: { command: 'other-tool' } },
        customField: 'preserved',
      }, null, 2));

      writeMcpConfig('local');

      const content = JSON.parse(fs.readFileSync(mcpJson, 'utf-8'));
      expect(content.mcpServers.spannercg).toBeDefined();
      expect(content.mcpServers.other).toBeDefined();
      expect(content.customField).toBe('preserved');
    });
  });
});

describe('install --yes without spannercg on PATH (#41)', () => {
  const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
  const WARNING = 'not on your PATH';
  let home: string;

  beforeEach(() => {
    home = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(home);
  });

  /** Create a directory under `home` that holds a runnable `spannercg`. */
  function binDir(...segments: string[]): string {
    const dir = path.join(home, ...segments);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, process.platform === 'win32' ? 'spannercg.cmd' : 'spannercg');
    fs.writeFileSync(file, '', { mode: 0o755 });
    return dir;
  }

  /** Run `install --target cursor --yes` with exactly `dirs` on PATH. */
  function install(...dirs: string[]): string {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    // Windows spells the variable `Path`; drop every spelling before setting it.
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'PATH') delete env[key];
    }
    env.PATH = dirs.join(path.delimiter);
    const res = spawnSync(process.execPath, [BIN, 'install', '--target', 'cursor', '--yes'], {
      cwd: home,
      env,
      input: '',
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(home, '.cursor', 'mcp.json'))).toBe(true);
    return res.stdout + res.stderr;
  }

  it('warns and names the install command', () => {
    const out = install(path.join(home, 'empty'));
    expect(out).toContain(WARNING);
    expect(out).toContain('npm install -g @google-cloud/spannercg');
  });

  it('warns when only a temporary npx directory provides the command', () => {
    expect(install(binDir('.npm', '_npx', 'abc123', 'node_modules', '.bin'))).toContain(WARNING);
  });

  it('stays quiet when a permanent directory provides the command', () => {
    const npx = binDir('.npm', '_npx', 'abc123', 'node_modules', '.bin');
    expect(install(npx, binDir('bin'))).not.toContain(WARNING);
  });
});
