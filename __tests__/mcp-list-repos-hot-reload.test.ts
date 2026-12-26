/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { getStaticTools } from '../src/mcp/tools';
import { clearAttachCaches } from '../src/db/attach-resolver';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

const ENV_KEYS_TO_ISOLATE = [
  'XDG_CONFIG_HOME',
  'APPDATA',
  'SPANNERCG_MCP_TOOLS',
  'SPANNERCG_SPANNER_BACKEND',
  'SPANNERCG_SPANNER_PROJECT',
  'SPANNERCG_SPANNER_INSTANCE',
  'SPANNERCG_SPANNER_DATABASE',
  'SPANNERCG_OMNI_ENDPOINT',
  'SPANNERCG_REGISTRY_DATABASE',
];

function writeOmniConfig(xdgConfigHome: string): string {
  const dir = path.join(xdgConfigHome, 'spannercg');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, backend: 'omni', endpoint: 'localhost:15000' }) + '\n',
    'utf-8',
  );
  return file;
}

function createLineCollector(child: ChildProcessWithoutNullStreams) {
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        messages.push(JSON.parse(line) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()!();
      } catch {
        /* ignore non-JSON */
      }
    }
  });

  async function waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = messages.find(predicate);
      if (found) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for MCP message. Received: ${JSON.stringify(messages)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 250));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  return { messages, waitFor };
}

function cleanSpawnEnv(xdgConfigHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ENV_KEYS_TO_ISOLATE) delete env[k];
  env.XDG_CONFIG_HOME = xdgConfigHome;
  env.APPDATA = xdgConfigHome;
  env.SPANNERCG_NO_UPDATE_CHECK = '1';
  return { ...env, ...extra };
}

describe('MCP spannercg_list_repos in proxy mode & config.json hot-reload (#40)', () => {
  let savedEnv: Record<string, string | undefined>;
  let tmpDirs: string[] = [];
  let children: ChildProcessWithoutNullStreams[] = [];

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS_TO_ISOLATE) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    clearAttachCaches();
  });

  afterEach(() => {
    for (const c of children) {
      try { c.stdin.end(); } catch { /* ignore */ }
      try { c.kill('SIGKILL'); } catch { /* ignore */ }
    }
    children = [];
    for (const d of tmpDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    tmpDirs = [];
    for (const k of ENV_KEYS_TO_ISOLATE) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    clearAttachCaches();
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  it('getStaticTools omits spannercg_list_repos when no shared instance is configured', () => {
    const xdg = makeTempDir('spannercg-cfg-empty-');
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.APPDATA = xdg;
    clearAttachCaches();

    const names = getStaticTools().map((t) => t.name).sort();
    expect(names).toEqual(['spannercg_explore']);
  });

  it('getStaticTools includes spannercg_list_repos when config.json binds a shared instance', () => {
    const xdg = makeTempDir('spannercg-cfg-omni-');
    writeOmniConfig(xdg);
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.APPDATA = xdg;
    clearAttachCaches();

    const names = getStaticTools().map((t) => t.name).sort();
    expect(names).toEqual(['spannercg_explore', 'spannercg_list_repos']);
  });

  it('getStaticTools honors explicit SPANNERCG_MCP_TOOLS allowlist even when bound', () => {
    const xdg = makeTempDir('spannercg-cfg-allow-');
    writeOmniConfig(xdg);
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.APPDATA = xdg;
    process.env.SPANNERCG_MCP_TOOLS = 'explore';
    clearAttachCaches();

    const names = getStaticTools().map((t) => t.name).sort();
    expect(names).toEqual(['spannercg_explore']);
  });

  it('proxy mode exposes spannercg_list_repos and capabilities.tools.listChanged in an onboarded repo', async () => {
    const xdg = makeTempDir('spannercg-proxy-cfg-');
    const workspace = makeTempDir('spannercg-proxy-ws-');
    writeOmniConfig(xdg);
    fs.writeFileSync(path.join(workspace, 'spannercg.json'), JSON.stringify({ repoId: 'acme/demo' }), 'utf-8');

    const child = spawn(process.execPath, [BIN, 'serve', '--mcp'], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Allow proxy mode (do NOT set SPANNERCG_NO_DAEMON); disable auto-spawn
      // so the test does not leave a detached background daemon behind.
      env: cleanSpawnEnv(xdg, { SPANNERCG_NO_DAEMON_SPAWN: '1' }),
    }) as ChildProcessWithoutNullStreams;
    children.push(child);

    const { waitFor } = createLineCollector(child);
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test', version: '0.0.0' },
        rootUri: `file://${workspace}`,
      },
    }) + '\n');

    const initResp = await waitFor((m) => m.id === 1);
    const caps = (initResp.result as { capabilities?: { tools?: { listChanged?: boolean } } }).capabilities;
    expect(caps?.tools?.listChanged).toBe(true);

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const listResp = await waitFor((m) => m.id === 2);
    const toolNames = ((listResp.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name).sort();
    expect(toolNames).toEqual(['spannercg_explore', 'spannercg_list_repos']);
  }, 15_000);

  it('direct mode advertises listChanged and emits notifications/tools/list_changed when config.json appears mid-session', async () => {
    const xdg = makeTempDir('spannercg-hot-cfg-');
    const workspace = makeTempDir('spannercg-hot-ws-');

    const child = spawn(process.execPath, [BIN, 'serve', '--mcp'], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: cleanSpawnEnv(xdg, {
        SPANNERCG_NO_DAEMON: '1',
        SPANNERCG_CONFIG_WATCH_MS: '50',
      }),
    }) as ChildProcessWithoutNullStreams;
    children.push(child);

    const collector = createLineCollector(child);
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test', version: '0.0.0' },
        rootUri: `file://${workspace}`,
      },
    }) + '\n');

    const initResp = await collector.waitFor((m) => m.id === 1);
    const caps = (initResp.result as { capabilities?: { tools?: { listChanged?: boolean } } }).capabilities;
    expect(caps?.tools?.listChanged).toBe(true);

    // Initial tools/list before config.json exists: only explore, with projectPath required.
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const beforeList = await collector.waitFor((m) => m.id === 2);
    const beforeTools = (beforeList.result as { tools: Array<{ name: string; inputSchema?: { required?: string[] } }> }).tools;
    expect(beforeTools.map((t) => t.name)).toEqual(['spannercg_explore']);
    expect(beforeTools[0].inputSchema?.required ?? []).toContain('projectPath');

    // Write config.json mid-session (simulating `spannercg connect` / `spannercg setup --backend omni`).
    const cfgFile = writeOmniConfig(xdg);

    // Server must emit notifications/tools/list_changed automatically.
    const notif = await collector.waitFor((m) => m.method === 'notifications/tools/list_changed', 5_000);
    expect(notif.method).toBe('notifications/tools/list_changed');

    // Re-fetching tools/list now returns spannercg_list_repos and makes projectPath optional on explore.
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }) + '\n');
    const afterList = await collector.waitFor((m) => m.id === 3);
    const afterTools = (afterList.result as { tools: Array<{ name: string; inputSchema?: { required?: string[] } }> }).tools;
    expect(afterTools.map((t) => t.name).sort()).toEqual(['spannercg_explore', 'spannercg_list_repos']);
    const exploreAfter = afterTools.find((t) => t.name === 'spannercg_explore')!;
    expect(exploreAfter.inputSchema?.required ?? []).not.toContain('projectPath');

    // Removing config.json emits another tools/list_changed and hides spannercg_list_repos again.
    const prevNotifCount = collector.messages.filter((m) => m.method === 'notifications/tools/list_changed').length;
    fs.rmSync(cfgFile);
    await collector.waitFor(
      () => collector.messages.filter((m) => m.method === 'notifications/tools/list_changed').length > prevNotifCount,
      5_000,
    );

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }) + '\n');
    const revertedList = await collector.waitFor((m) => m.id === 4);
    const revertedTools = (revertedList.result as { tools: Array<{ name: string }> }).tools;
    expect(revertedTools.map((t) => t.name)).toEqual(['spannercg_explore']);
  }, 15_000);
});
