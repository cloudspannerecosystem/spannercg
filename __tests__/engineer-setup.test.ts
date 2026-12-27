/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg setup` engineer mode — the once-per-machine connect flow (CUJ J3).
 * Fully fake-driven: scripted prompter, injected config read/write, fake auth
 * and probe. Pins the idempotence gate, the coordinate prompts, the
 * local-endpoint auth skip, the probe failure remediations, and that the
 * machine config stores coordinates only.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  runEngineerSetup,
  probeRemedy,
  ENGINEER_CANCEL,
  type EngineerPrompter,
  type EngineerSetupDeps,
  type ProbeResult,
} from '../src/setup/engineer';
import type { GlobalSpannerConfig } from '../src/setup/global-config';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

/** Scripted prompter: answers pop in order; records everything said to it. */
function makePrompter(script: Array<string | boolean | typeof ENGINEER_CANCEL>) {
  const log: string[] = [];
  const answers = [...script];
  const next = () => {
    if (answers.length === 0) throw new Error('prompter script exhausted');
    return answers.shift()!;
  };
  const prompt: EngineerPrompter = {
    intro: (m) => log.push(`intro:${m}`),
    outro: (m) => log.push(`outro:${m}`),
    info: (m) => log.push(`info:${m}`),
    error: (m) => log.push(`error:${m}`),
    text: async (o) => { log.push(`text:${o.message}`); return next() as string; },
    confirm: async (o) => { log.push(`confirm:${o.message}`); return next() as boolean; },
    task: async (_s, work) => work(),
  };
  return { prompt, log };
}

function deps(over: Partial<EngineerSetupDeps> & { prompt: EngineerPrompter }): EngineerSetupDeps & { written: GlobalSpannerConfig[] } {
  const written: GlobalSpannerConfig[] = [];
  return {
    readConfig: () => ({}),
    writeConfig: (c) => { written.push(c); return '/tmp/fake/config.json'; },
    activeAccounts: async () => ['dev@acme.com'],
    probe: async () => ({ ok: true, repoCount: 3 }),
    ...over,
    written,
  };
}

describe('runEngineerSetup', () => {
  it('fresh machine: asks coords, probes, writes coordinates only', async () => {
    // project → instance → registryDb ; install? no (endpoint prompt is
    // internal-only — see the dedicated test below)
    const { prompt, log } = makePrompter(['acme-prod', 'cg-omni-1', 'spannercg-reg', false]);
    const d = deps({ prompt, installAgents: async () => { throw new Error('must not run — declined'); } });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('complete');
    expect(d.written).toHaveLength(1);
    expect(d.written[0]).toEqual({
      backend: 'cloud',
      project: 'acme-prod',
      instance: 'cg-omni-1',
      registryDatabase: 'spannercg-reg',
      endpoint: undefined,
    });
    // Nothing credential-shaped ever lands in the machine config.
    expect(JSON.stringify(d.written[0])).not.toMatch(/token|password|key|credential/i);
    expect(log.some((l) => l.startsWith('info:Connected — 3 repositories'))).toBe(true);
  });

  it('when currently configured for local Spanner Omni: asks to switch to Cloud Spanner, and keeps Omni if declined', async () => {
    const { prompt, log } = makePrompter([false]);
    const d = deps({
      prompt,
      readConfig: () => ({ backend: 'omni', endpoint: 'localhost:15000', registryDatabase: 'spannercg-registry' }),
      activeAccounts: async () => { throw new Error('must not run when switch is declined'); },
    });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('complete');
    expect(d.written).toHaveLength(0);
    expect(log.some((l) => l.includes('Currently configured for local Spanner Omni (omni @ localhost:15000)'))).toBe(true);
    expect(log.some((l) => l.includes('Keeping local Spanner Omni configuration'))).toBe(true);
  });

  it('when currently configured for local Spanner Omni: switches to Cloud Spanner and clears endpoint when confirmed', async () => {
    // Switch? yes → project → instance → registryDb → install? no
    const { prompt, log } = makePrompter([true, 'acme-prod', 'cg-shared-1', 'spannercg-reg', false]);
    const d = deps({
      prompt,
      readConfig: () => ({ backend: 'omni', endpoint: 'localhost:15000', registryDatabase: 'spannercg-registry' }),
    });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('complete');
    expect(d.written).toHaveLength(1);
    expect(d.written[0]).toEqual({
      backend: 'cloud',
      project: 'acme-prod',
      instance: 'cg-shared-1',
      registryDatabase: 'spannercg-reg',
      endpoint: undefined,
    });
    expect(log.filter((l) => l.startsWith('text:')).some((l) => /endpoint/i.test(l))).toBe(false);
  });

  it('already configured: confirms instead of re-asking, still probes + installs', async () => {
    let installed = false;
    // "Change these settings?" no → install? yes
    const { prompt, log } = makePrompter([false, true]);
    const d = deps({
      prompt,
      readConfig: () => ({ project: 'p', instance: 'i-existing', registryDatabase: 'reg' }),
      installAgents: async () => { installed = true; },
    });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('complete');
    expect(installed).toBe(true);
    // No coordinate prompts fired.
    expect(log.filter((l) => l.startsWith('text:'))).toHaveLength(0);
    expect(log.some((l) => l.includes('Already configured: instance "i-existing"'))).toBe(true);
  });

  it('--reconfigure forces the questions even when configured', async () => {
    const { prompt, log } = makePrompter(['p2', 'i2', 'reg2', false]);
    const d = deps({
      prompt,
      readConfig: () => ({ project: 'p1', instance: 'i1' }),
      reconfigure: true,
    });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('complete');
    expect(d.written[0]).toMatchObject({ instance: 'i2', project: 'p2' });
    expect(log.filter((l) => l.startsWith('text:')).length).toBeGreaterThan(0);
  });

  it('no gcloud credentials → auth-required with both login commands', async () => {
    const { prompt, log } = makePrompter(['p', 'i', 'reg']);
    const d = deps({ prompt, activeAccounts: async () => [] });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('auth-required');
    const err = log.find((l) => l.startsWith('error:'))!;
    expect(err).toContain('gcloud auth login');
    expect(err).toContain('gcloud auth application-default login');
    expect(d.written).toHaveLength(0); // nothing persisted on failure
  });

  it('probe failure → probe-failed with the mapped remediation, nothing written', async () => {
    const { prompt, log } = makePrompter(['p', 'i', 'reg']);
    const d = deps({
      prompt,
      probe: async () => ({ ok: false, code: 'PERMISSION_DENIED', message: '7 PERMISSION_DENIED' }),
    });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('probe-failed');
    expect(log.find((l) => l.startsWith('error:'))).toContain('reader role');
    expect(d.written).toHaveLength(0);
  });

  it('cancel at any prompt → cancelled, nothing written', async () => {
    const { prompt } = makePrompter([ENGINEER_CANCEL]);
    const d = deps({ prompt });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('cancelled');
    expect(d.written).toHaveLength(0);
  });
});

describe('non-interactive connect without coordinates (#41)', () => {
  it('names the required flags and writes nothing', async () => {
    const { prompt, log } = makePrompter([]);
    const d = deps({ prompt, nonInteractive: true });
    const res = await runEngineerSetup(d);
    expect(res.status).toBe('missing-coordinates');
    expect(log.find((l) => l.startsWith('error:'))).toContain('--project <id> --instance <id>');
    expect(d.written).toHaveLength(0);
  });

  it('still succeeds when the machine is already configured', async () => {
    const { prompt } = makePrompter([]);
    const d = deps({ prompt, nonInteractive: true, readConfig: () => ({ backend: 'cloud', project: 'p', instance: 'i' }) });
    expect((await runEngineerSetup(d)).status).toBe('complete');
  });

  it('exits 1 from the CLI', () => {
    const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-connect-'));
    try {
      const env = { ...process.env, XDG_CONFIG_HOME: xdg, APPDATA: xdg };
      const res = spawnSync(process.execPath, [BIN, 'connect'], { env, input: '', encoding: 'utf8' });
      expect(res.stdout + res.stderr).toContain('--instance');
      expect(res.status).toBe(1);
      expect(fs.readdirSync(xdg)).toEqual([]);
    } finally {
      fs.rmSync(xdg, { recursive: true, force: true });
    }
  });
});

describe('probeRemedy', () => {
  const coords = { backend: 'cloud' as const, instance: 'cg-omni-1', database: 'spannercg-reg' };
  const cases: Array<[ProbeResult & { ok: false }, string]> = [
    [{ ok: false, code: 'UNAUTHENTICATED', message: 'x' }, 'gcloud auth application-default login'],
    [{ ok: false, code: 'PERMISSION_DENIED', message: 'x' }, 'reader role'],
    [{ ok: false, code: 'NOT_FOUND', message: 'x' }, 'check the instance and registry-database names'],
    [{ ok: false, code: 'UNAVAILABLE', message: 'x' }, 'network/VPN'],
    [{ ok: false, code: 'UNKNOWN', message: 'weird' }, 'weird'],
  ];
  for (const [failure, expected] of cases) {
    it(`${failure.code} → "${expected}"`, () => {
      expect(probeRemedy(failure, coords)).toContain(expected);
    });
  }
});
