/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_OMNI_IMAGE_TAG,
  formatOmniDockerRunCommand,
  runOmniSetup,
  validateSetupFlags,
  type OmniPrompter,
  type OmniSetupDeps,
} from '../src/setup/omni';
import {
  globalConfigPath,
  readGlobalConfig,
  writeConnectionProfile,
  type GlobalSpannerConfig,
} from '../src/setup/global-config';
import type { OmniHealthResult } from '../src/db/spanner-client';

const CANCEL = Symbol('omni-cancel');

function makePrompter(script: Array<string | boolean | typeof CANCEL>) {
  const log: string[] = [];
  const notes: Array<{ body: string; title?: string }> = [];
  const errors: string[] = [];
  const answers = [...script];
  const next = () => {
    if (answers.length === 0) throw new Error(`prompter script exhausted (log: ${log.join(' | ')})`);
    return answers.shift()!;
  };
  const prompt: OmniPrompter = {
    intro: (m) => log.push(`intro:${m}`),
    outro: (m) => log.push(`outro:${m}`),
    info: (m) => log.push(`info:${m}`),
    error: (m) => {
      log.push(`error:${m}`);
      errors.push(m);
    },
    note: (body, title) => {
      log.push(`note:${title ?? ''}:${body}`);
      notes.push({ body, title });
    },
    text: async (o) => {
      log.push(`text:${o.message}`);
      return next() as string | symbol;
    },
    confirm: async (o) => {
      log.push(`confirm:${o.message}`);
      return next() as boolean | symbol;
    },
    task: async (_s, work) => work(),
  };
  return { prompt, log, notes, errors };
}

describe('validateSetupFlags', () => {
  it('accepts valid interactive and non-interactive flag combinations', () => {
    expect(validateSetupFlags({})).toEqual({ ok: true });
    expect(validateSetupFlags({ backend: 'omni' })).toEqual({ ok: true, mode: 'omni' });
    expect(validateSetupFlags({ endpoint: '127.0.0.1:15000' })).toEqual({ ok: true, mode: 'omni' });
    expect(validateSetupFlags({ backend: 'omni', endpoint: '[::1]:15000', registryDb: 'reg' })).toEqual({
      ok: true,
      mode: 'omni',
    });
    expect(validateSetupFlags({ backend: 'cloud', project: 'p', instance: 'i' })).toEqual({
      ok: true,
      mode: 'connect',
    });
    expect(validateSetupFlags({ provision: true })).toEqual({ ok: true, mode: 'provision' });
  });

  it('rejects conflicting Cloud and Omni flags with actionable errors', () => {
    const r1 = validateSetupFlags({ backend: 'omni', project: 'my-proj' });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toMatch(/Cannot combine --backend omni with Cloud flags/);

    const r2 = validateSetupFlags({ backend: 'omni', instance: 'my-inst' });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toMatch(/Cannot combine --backend omni with Cloud flags/);

    const r3 = validateSetupFlags({ backend: 'cloud', endpoint: 'localhost:15000' });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).toMatch(/Cannot combine --backend cloud with --endpoint/);

    const r4 = validateSetupFlags({ endpoint: 'localhost:15000', instance: 'my-inst' });
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.error).toMatch(/Cannot combine --endpoint with Cloud flags/);

    const r5 = validateSetupFlags({ backend: 'emulator' });
    expect(r5.ok).toBe(false);
    if (!r5.ok) expect(r5.error).toMatch(/Invalid --backend="emulator"/);

    const r6 = validateSetupFlags({ backend: 'omni', endpoint: '10.0.0.5:15000' });
    expect(r6.ok).toBe(false);
    if (!r6.ok) expect(r6.error).toMatch(/loopback/i);
  });
});

describe('formatOmniDockerRunCommand', () => {
  it('includes --network host, --cpus=4, -v spannercg-omni:/spanner, and the pinned LTS image tag', () => {
    const cmd = formatOmniDockerRunCommand();
    expect(cmd).toContain('--network host');
    expect(cmd).not.toContain('-p ');
    expect(cmd).toContain('--cpus=4');
    expect(cmd).toContain('-v spannercg-omni:/spanner');
    expect(cmd).toContain(`us-docker.pkg.dev/spanner-omni/images/spanner-omni:${DEFAULT_OMNI_IMAGE_TAG}`);
    expect(cmd).toContain('start-single-server');
  });
});

describe('runOmniSetup', () => {
  it('fresh machine: validates loopback endpoint, probes health, bootstraps catalog, writes config, and reminds about -v volume', async () => {
    const { prompt, log, notes } = makePrompter(['localhost:15000', 'codegraph-registry', true]);
    const written: Array<{ profile: unknown; opts: unknown }> = [];
    const bootstrapped: unknown[] = [];
    let installed = false;

    const res = await runOmniSetup({
      prompt,
      readConfig: () => ({}),
      writeProfile: (profile, opts) => {
        written.push({ profile, opts });
        return '/tmp/cfg/config.json';
      },
      checkHealth: async (ep) => ({ ok: true, status: 'SERVING', endpoint: ep }),
      bootstrapRegistry: async (coords) => {
        bootstrapped.push(coords);
        return { repoCount: 2 };
      },
      installAgents: async () => {
        installed = true;
      },
    });

    expect(res.status).toBe('complete');
    expect(res.endpoint).toBe('localhost:15000');
    expect(res.repoCount).toBe(2);
    expect(written).toEqual([
      {
        profile: { backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' },
        opts: { registryDatabase: 'codegraph-registry' },
      },
    ]);
    expect(bootstrapped).toEqual([
      {
        backend: 'omni',
        instance: 'default',
        database: 'codegraph-registry',
        endpoint: 'localhost:15000',
      },
    ]);
    expect(installed).toBe(true);
    expect(notes.some((n) => n.body.includes('-v spannercg-omni:/spanner'))).toBe(true);
    expect(log.some((l) => l.includes('omni @ localhost:15000'))).toBe(true);
  });

  it('polls every 1s on NOT_SERVING during container warmup and succeeds once SERVING', async () => {
    const { prompt } = makePrompter(['localhost:15000', 'codegraph-registry', false]);
    const sleeps: number[] = [];
    let attempts = 0;

    const res = await runOmniSetup({
      prompt,
      readConfig: () => ({}),
      writeProfile: () => '/tmp/cfg/config.json',
      checkHealth: async (ep): Promise<OmniHealthResult> => {
        attempts++;
        if (attempts < 4) {
          return {
            ok: false,
            status: 'NOT_SERVING',
            endpoint: ep,
            code: 'NOT_SERVING',
            message: 'Container warming up (NOT_SERVING)',
          };
        }
        return { ok: true, status: 'SERVING', endpoint: ep };
      },
      bootstrapRegistry: async () => ({ repoCount: 0 }),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      installAgents: async () => {},
    });

    expect(res.status).toBe('complete');
    expect(attempts).toBe(4);
    expect(sleeps).toEqual([1000, 1000, 1000]);
  });

  it('on unreachable ECONNREFUSED: prints copy-pastable docker run snippet (--cpus=4, -v) and writes no config', async () => {
    const { prompt, errors } = makePrompter(['127.0.0.1:15000', 'codegraph-registry']);
    const written: unknown[] = [];
    const sleeps: number[] = [];

    const res = await runOmniSetup({
      prompt,
      readConfig: () => ({}),
      writeProfile: (p) => {
        written.push(p);
        return '/tmp/cfg/config.json';
      },
      checkHealth: async (ep) => ({
        ok: false,
        status: 'ERROR',
        endpoint: ep,
        code: 'ECONNREFUSED',
        message: `Local Spanner Omni is not listening on ${ep} (ECONNREFUSED).`,
      }),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(res.status).toBe('unreachable');
    expect(sleeps).toHaveLength(0); // ECONNREFUSED does not spin in NOT_SERVING poll
    expect(written).toHaveLength(0);
    expect(res.dockerCommand).toContain('docker run -d --name spannercg-omni');
    expect(res.dockerCommand).toContain('--cpus=4');
    expect(res.dockerCommand).toContain('-v spannercg-omni:/spanner');
    expect(errors.join('\n')).toContain('docker run -d --name spannercg-omni');
  });

  it('rejects non-loopback endpoint before calling checkHealth or writing config', async () => {
    const { prompt, errors } = makePrompter(['192.168.1.50:15000', 'codegraph-registry']);
    let healthCalled = false;
    const written: unknown[] = [];

    const res = await runOmniSetup({
      prompt,
      readConfig: () => ({}),
      writeProfile: (p) => {
        written.push(p);
        return '/tmp/cfg/config.json';
      },
      checkHealth: async () => {
        healthCalled = true;
        return { ok: true, status: 'SERVING', endpoint: '192.168.1.50:15000' };
      },
    });

    expect(res.status).toBe('invalid-endpoint');
    expect(healthCalled).toBe(false);
    expect(written).toHaveLength(0);
    expect(errors.join('\n')).toMatch(/loopback/i);
  });

  it('when currently configured for Cloud Spanner: asks to switch, keeps Cloud if declined, and clears project/instance on disk if accepted', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-omni-switch-'));
    const env = { ...process.env, XDG_CONFIG_HOME: tmpDir, APPDATA: tmpDir };
    try {
      writeConnectionProfile(
        { backend: 'cloud', project: 'acme-prod', instance: 'cg-shared' },
        { registryDatabase: 'codegraph-registry' },
        env
      );

      // 1. Decline switch -> keeps Cloud config intact:
      const declined = makePrompter([false]);
      const r1 = await runOmniSetup({
        prompt: declined.prompt,
        readConfig: () => readGlobalConfig(env),
        writeProfile: (p, o) => writeConnectionProfile(p, o, env),
      });
      expect(r1.status).toBe('complete');
      expect(readGlobalConfig(env)).toEqual({
        backend: 'cloud',
        project: 'acme-prod',
        instance: 'cg-shared',
        registryDatabase: 'codegraph-registry',
      });

      // 2. Accept switch -> overwrites with Omni config and strips project/instance:
      const accepted = makePrompter([true, 'localhost:15000', 'codegraph-registry']);
      const r2 = await runOmniSetup({
        prompt: accepted.prompt,
        readConfig: () => readGlobalConfig(env),
        writeProfile: (p, o) => writeConnectionProfile(p, o, env),
        checkHealth: async (ep) => ({ ok: true, status: 'SERVING', endpoint: ep }),
        bootstrapRegistry: async () => ({ repoCount: 1 }),
      });
      expect(r2.status).toBe('complete');
      const rawDisk = JSON.parse(fs.readFileSync(globalConfigPath(env), 'utf-8')) as GlobalSpannerConfig;
      expect(rawDisk).toEqual({
        backend: 'omni',
        endpoint: 'localhost:15000',
        registryDatabase: 'codegraph-registry',
      });
      expect(rawDisk).not.toHaveProperty('project');
      expect(rawDisk).not.toHaveProperty('instance');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('nonInteractive mode (--backend omni): asks zero prompts and skips agent installer prompt', async () => {
    const { prompt, log } = makePrompter([]);
    let installerCalled = false;
    const written: unknown[] = [];

    const d: OmniSetupDeps = {
      prompt,
      readConfig: () => ({}),
      writeProfile: (p, o) => {
        written.push({ p, o });
        return '/tmp/cfg/config.json';
      },
      checkHealth: async (ep) => ({ ok: true, status: 'SERVING', endpoint: ep }),
      bootstrapRegistry: async () => ({ repoCount: 0 }),
      installAgents: async () => {
        installerCalled = true;
      },
      endpoint: '[::1]:15000',
      registryDatabase: 'custom-reg',
      nonInteractive: true,
    };

    const res = await runOmniSetup(d);
    expect(res.status).toBe('complete');
    expect(installerCalled).toBe(false);
    expect(log.filter((l) => l.startsWith('text:') || l.startsWith('confirm:'))).toHaveLength(0);
    expect(written).toEqual([
      {
        p: { backend: 'omni', endpoint: '[::1]:15000', project: 'default', instance: 'default' },
        o: { registryDatabase: 'custom-reg' },
      },
    ]);
  });

  it('on NOT_SERVING timeout after maxAttempts: returns status not-serving and advises docker logs instead of docker run', async () => {
    const { prompt, errors } = makePrompter(['localhost:15000', 'codegraph-registry']);
    const written: unknown[] = [];

    const res = await runOmniSetup({
      prompt,
      readConfig: () => ({}),
      writeProfile: (p) => {
        written.push(p);
        return '/tmp/cfg/config.json';
      },
      checkHealth: async (ep) => ({
        ok: false,
        status: 'NOT_SERVING',
        endpoint: ep,
        code: 'NOT_SERVING',
        message: `Local Spanner Omni (omni @ ${ep}) is still starting up (NOT_SERVING).`,
      }),
      sleep: async () => {},
      maxPollAttempts: 3,
      pollIntervalMs: 10,
    });

    expect(res.status).toBe('not-serving');
    expect(res.dockerCommand).toBeUndefined();
    expect(written).toHaveLength(0);
    expect(errors.join('\n')).toContain('docker logs spannercg-omni');
    expect(errors.join('\n')).not.toContain('docker run -d');
  });

  it('on bootstrapRegistry failure: returns status bootstrap-failed without writing config.json', async () => {
    const { prompt, errors } = makePrompter(['localhost:15000', 'codegraph-registry']);
    const written: unknown[] = [];

    const res = await runOmniSetup({
      prompt,
      readConfig: () => ({}),
      writeProfile: (p) => {
        written.push(p);
        return '/tmp/cfg/config.json';
      },
      checkHealth: async (ep) => ({ ok: true, status: 'SERVING', endpoint: ep, portWarning: 'Non-default port' }),
      bootstrapRegistry: async () => {
        throw new Error('DDL execution timed out');
      },
    });

    expect(res.status).toBe('bootstrap-failed');
    expect(written).toHaveLength(0);
    expect(errors.join('\n')).toContain('DDL execution timed out');
  });

  it('covers existing-Omni re-run prompt, cancellation paths, non-interactive Cloud->Omni notice, and custom port note', async () => {
    const noopWrite = () => '/tmp/cfg/config.json';
    // 1. Existing Omni config -> decline "Change these settings?" -> keeps existing coords and completes:
    const keepExisting = makePrompter([false, false]);
    const rKeep = await runOmniSetup({
      prompt: keepExisting.prompt,
      readConfig: () => ({ backend: 'omni', endpoint: 'localhost:15000', registryDatabase: 'codegraph-registry' }),
      writeProfile: noopWrite,
      checkHealth: async (ep) => ({ ok: true, status: 'SERVING', endpoint: ep }),
      bootstrapRegistry: async () => ({ repoCount: 0 }),
    });
    expect(rKeep.status).toBe('complete');

    // 2. Existing Omni config -> cancel "Change these settings?" -> returns cancelled:
    const cancelExisting = makePrompter([CANCEL]);
    const rCancelExisting = await runOmniSetup({
      prompt: cancelExisting.prompt,
      readConfig: () => ({ backend: 'omni', endpoint: 'localhost:15000' }),
      writeProfile: noopWrite,
    });
    expect(rCancelExisting.status).toBe('cancelled');

    // 3. Existing Cloud config -> cancel switch confirm -> returns cancelled:
    const cancelSwitch = makePrompter([CANCEL]);
    const rCancelSwitch = await runOmniSetup({
      prompt: cancelSwitch.prompt,
      readConfig: () => ({ backend: 'cloud', project: 'p', instance: 'i' }),
      writeProfile: noopWrite,
    });
    expect(rCancelSwitch.status).toBe('cancelled');

    // 4. Cancel at endpoint prompt and at catalog DB prompt:
    const cancelEp = makePrompter([CANCEL]);
    expect(
      (await runOmniSetup({ prompt: cancelEp.prompt, readConfig: () => ({}), writeProfile: noopWrite })).status
    ).toBe('cancelled');

    const cancelReg = makePrompter(['localhost:15000', CANCEL]);
    expect(
      (await runOmniSetup({ prompt: cancelReg.prompt, readConfig: () => ({}), writeProfile: noopWrite })).status
    ).toBe('cancelled');

    // 5. Non-interactive switch from Cloud logs notice + custom port unreachable note:
    const nonInteractiveSwitch = makePrompter([]);
    const rUnreachPort = await runOmniSetup({
      prompt: nonInteractiveSwitch.prompt,
      readConfig: () => ({ backend: 'cloud', project: 'acme-p', instance: 'acme-i' }),
      writeProfile: noopWrite,
      endpoint: 'localhost:15432',
      nonInteractive: true,
      checkHealth: async (ep) => ({
        ok: false,
        status: 'ERROR',
        endpoint: ep,
        code: 'ECONNREFUSED',
        message: 'ECONNREFUSED',
      }),
    });
    expect(rUnreachPort.status).toBe('unreachable');
    expect(nonInteractiveSwitch.log.join('\n')).toContain('Switching machine configuration from Google Cloud Spanner');
    expect(nonInteractiveSwitch.errors.join('\n')).toContain('listens on localhost:15000');
  });

  it('requires writeProfile/writeConfig in setup flows and defaults globalConfigPath() to hermetic temp XDG dir under Vitest (R4-1b/d/e)', async () => {
    // R4-1(b): Vitest setupFiles/globalSetup points XDG_CONFIG_HOME & APPDATA at os.tmpdir():
    const defaultCfgPath = globalConfigPath();
    const realHomeConfig = path.join(os.homedir(), '.config', 'spannercg', 'config.json');
    expect(defaultCfgPath).not.toBe(realHomeConfig);
    expect(defaultCfgPath.startsWith(os.tmpdir())).toBe(true);

    // R4-1(d): runOmniSetup, runSetup, and runEngineerSetup refuse missing writer callbacks at runtime:
    const { prompt } = makePrompter([]);
    await expect(
      runOmniSetup({
        prompt,
        readConfig: () => ({}),
        writeProfile: undefined as unknown as OmniSetupDeps['writeProfile'],
      })
    ).rejects.toThrow(/writeProfile is required/);

    const { runSetup } = await import('../src/setup/wizard');
    await expect(
      runSetup({
        gcloud: {} as never,
        prompt: prompt as never,
        readDefault: () => ({}),
        writeConfig: undefined as unknown as (next: GlobalSpannerConfig) => string,
      })
    ).rejects.toThrow(/writeConfig is required/);

    const { runEngineerSetup } = await import('../src/setup/engineer');
    await expect(
      runEngineerSetup({
        prompt,
        readConfig: () => ({}),
        writeConfig: undefined as unknown as (next: GlobalSpannerConfig) => string,
        activeAccounts: async () => [],
        probe: async () => ({ ok: true, repoCount: 0 }),
      })
    ).rejects.toThrow(/writeConfig is required/);
  });

  it('validateSetupFlags covers remaining conflict branches (--provision/--backend/--endpoint)', () => {
    expect(validateSetupFlags({ backend: 'omni', provision: true }).ok).toBe(false);
    expect(validateSetupFlags({ backend: 'cloud', endpoint: 'localhost:15000' }).ok).toBe(false);
    expect(validateSetupFlags({ provision: true, endpoint: 'localhost:15000' }).ok).toBe(false);
    expect(validateSetupFlags({ backend: 'cloud' })).toEqual({ ok: true, mode: 'connect' });
    expect(validateSetupFlags({ provision: true })).toEqual({ ok: true, mode: 'provision' });
  });
});
