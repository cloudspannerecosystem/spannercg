/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg setup` wizard — driven entirely by fakes (no gcloud, no cloud, no
 * clack). Verifies the load-bearing branches: the auth preflight, the
 * Enterprise-edition gate (the hard block), the create-instance path, and that
 * a completed run caches the coordinates.
 */

import { describe, it, expect } from 'vitest';
import { Gcloud, type GcloudRunner } from '../src/setup/gcloud';
import {
  runSetup, CANCEL, DEFAULT_INSTANCE_NAME, type Prompter, type SelectOption, type SetupDeps,
} from '../src/setup/wizard';
import type { GlobalSpannerConfig } from '../src/setup/global-config';

/** A gcloud runner that matches on a prefix of the arg list. */
function fakeRunner(routes: Array<{ match: string[]; code?: number; stdout?: string; stderr?: string }>): GcloudRunner {
  return {
    async run(args) {
      for (const r of routes) {
        if (r.match.every((m, i) => args[i] === m)) {
          return { code: r.code ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
        }
      }
      return { code: 1, stdout: '', stderr: `unmatched: ${args.join(' ')}` };
    },
  };
}

/** A scripted prompter: `answers` are consumed in order by select/text/confirm.
 *  Records every error/note so tests can assert the gate messaging. */
function scriptedPrompter(answers: Array<string | boolean | typeof CANCEL>) {
  const errors: string[] = [];
  const notes: string[] = [];
  let i = 0;
  const next = () => answers[i++];
  const prompter: Prompter = {
    intro() {}, outro() {}, info() {},
    note(m) { notes.push(m); },
    error(m) { errors.push(m); },
    async select(_o: { message: string; options: SelectOption[] }) { return next() as string | typeof CANCEL; },
    async text() { return next() as string | typeof CANCEL; },
    async confirm() { return next() as boolean | typeof CANCEL; },
    async task<T>(_s: string, work: () => Promise<T>) { return work(); },
  };
  return { prompter, errors, notes };
}

function deps(runner: GcloudRunner, answers: Array<string | boolean | typeof CANCEL>): {
  d: SetupDeps; written: GlobalSpannerConfig[]; errors: string[]; notes: string[];
} {
  const { prompter, errors, notes } = scriptedPrompter(answers);
  const written: GlobalSpannerConfig[] = [];
  return {
    written, errors, notes,
    d: {
      gcloud: new Gcloud(runner),
      prompt: prompter,
      readDefault: () => ({}),
      writeConfig: (c) => { written.push(c); return '/tmp/spannercg/config.json'; },
    },
  };
}

const AUTH_OK = { match: ['auth', 'list'], stdout: 'alice@example.com\n' };
const PROJECTS = { match: ['projects', 'list'], stdout: 'my-proj\tMy Project\nother\tOther\n' };

describe('setup wizard', () => {
  it('blocks with auth-required when no active credentials', async () => {
    const { d, errors } = deps(fakeRunner([{ match: ['auth', 'list'], stdout: '' }]), []);
    const r = await runSetup(d);
    expect(r.status).toBe('auth-required');
    expect(errors.join(' ')).toMatch(/no active gcloud credentials/i);
  });

  it('creates the default Enterprise instance and caches coordinates', async () => {
    const runner = fakeRunner([
      AUTH_OK, PROJECTS,
      { match: ['spanner', 'instances', 'create'], code: 0 },
    ]);
    // answers: pick project "my-proj" → instance choice "__new__" → region text → confirm true
    const { d, written } = deps(runner, ['my-proj', '__new__', 'regional-us-central1', true]);
    const r = await runSetup(d);
    expect(r.status).toBe('complete');
    expect(r.instance).toBe(DEFAULT_INSTANCE_NAME);
    expect(r.project).toBe('my-proj');
    expect(written).toEqual([{ backend: 'cloud', project: 'my-proj', instance: DEFAULT_INSTANCE_NAME, registryDatabase: 'codegraph-registry' }]);
  });

  it('HARD-BLOCKS a non-Enterprise existing instance', async () => {
    const runner = fakeRunner([
      AUTH_OK, PROJECTS,
      { match: ['spanner', 'instances', 'list'], stdout: 'legacy\tregional-us-west1\tSTANDARD\t100\n' },
      { match: ['spanner', 'instances', 'describe'], stdout: 'STANDARD\n' },
    ]);
    // pick project → "__existing__" → pick "legacy"
    const { d, written, errors } = deps(runner, ['my-proj', '__existing__', 'legacy']);
    const r = await runSetup(d);
    expect(r.status).toBe('blocked');
    expect(errors.join(' ')).toMatch(/STANDARD edition.*requires Enterprise/is);
    expect(written).toEqual([]); // nothing cached on a block
  });

  it('accepts an existing Enterprise instance', async () => {
    const runner = fakeRunner([
      AUTH_OK, PROJECTS,
      { match: ['spanner', 'instances', 'list'], stdout: 'prod\tregional-us-central1\tENTERPRISE\t1000\n' },
      { match: ['spanner', 'instances', 'describe'], stdout: 'ENTERPRISE\n' },
    ]);
    const { d, written } = deps(runner, ['my-proj', '__existing__', 'prod']);
    const r = await runSetup(d);
    expect(r.status).toBe('complete');
    expect(r.instance).toBe('prod');
    expect(written[0]!.instance).toBe('prod');
  });

  it('surfaces a create failure without caching', async () => {
    const runner = fakeRunner([
      AUTH_OK, PROJECTS,
      { match: ['spanner', 'instances', 'create'], code: 1, stderr: 'PERMISSION_DENIED: spanner.instances.create' },
    ]);
    const { d, written, errors } = deps(runner, ['my-proj', '__new__', 'regional-us-central1', true]);
    const r = await runSetup(d);
    expect(r.status).toBe('error');
    expect(errors.join(' ')).toMatch(/PERMISSION_DENIED/);
    expect(written).toEqual([]);
  });

  it('cancelling the project step creates nothing', async () => {
    const runner = fakeRunner([AUTH_OK, PROJECTS]);
    const { d, written } = deps(runner, [CANCEL]);
    const r = await runSetup(d);
    expect(r.status).toBe('cancelled');
    expect(written).toEqual([]);
  });
});

describe('createEnterpriseInstance gcloud args', () => {
  it("passes --edition=ENTERPRISE (the enum value; 'Enterprise' is rejected by gcloud)", async () => {
    const calls: string[][] = [];
    const runner: GcloudRunner = {
      run: async (args: string[]) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; },
    };
    const g = new Gcloud(runner);
    const res = await g.createEnterpriseInstance({
      projectId: 'p', instance: 'i', regionConfig: 'regional-us-central1',
      minNodes: 1, maxNodes: 3, description: 'd',
    });
    expect(res.ok).toBe(true);
    const createArgs = calls.find((a) => a.includes('create'))!;
    expect(createArgs).toContain('--edition=ENTERPRISE');
    expect(createArgs).toContain('--labels=goog-packaged-solution=spannercg');
    // The exact failure from the field: gcloud rejects mixed case.
    expect(createArgs).not.toContain('--edition=Enterprise');
  });
});

describe('setup wizard catalog bootstrap & CI note', () => {
  it('calls bootstrapRegistry after caching coordinates, treats ALREADY_EXISTS (code 6) as idempotent, and frames env exports for headless CI runners', async () => {
    const runner = fakeRunner([
      AUTH_OK, PROJECTS,
      { match: ['spanner', 'instances', 'create'], code: 0 },
    ]);
    const { d, written, notes } = deps(runner, ['my-proj', '__new__', 'regional-us-central1', true]);
    const bootstrapped: unknown[] = [];
    d.bootstrapRegistry = async (coords) => {
      bootstrapped.push(coords);
      throw Object.assign(new Error('6 ALREADY_EXISTS: Database already exists'), { code: 6 });
    };
    const r = await runSetup(d);
    expect(r.status).toBe('complete');
    expect(written).toHaveLength(1);
    expect(bootstrapped).toEqual([
      {
        backend: 'cloud',
        gcpProjectId: 'my-proj',
        instance: DEFAULT_INSTANCE_NAME,
        database: 'codegraph-registry',
      },
    ]);
    expect(notes.join('\n')).toContain('headless CI runners');
  });

  it('degrades PERMISSION_DENIED (code 7) during bootstrapRegistry to an actionable gcloud databases create note while keeping saved coordinates', async () => {
    const runner = fakeRunner([
      AUTH_OK, PROJECTS,
      { match: ['spanner', 'instances', 'list'], stdout: 'prod\tregional-us-central1\tENTERPRISE\t1000\n' },
      { match: ['spanner', 'instances', 'describe'], stdout: 'ENTERPRISE\n' },
    ]);
    const { d, written, notes } = deps(runner, ['my-proj', '__existing__', 'prod']);
    d.bootstrapRegistry = async () => {
      throw Object.assign(new Error('7 PERMISSION_DENIED: spanner.databases.create'), { code: 7 });
    };
    const r = await runSetup(d);
    expect(r.status).toBe('complete');
    expect(written).toEqual([{ backend: 'cloud', project: 'my-proj', instance: 'prod', registryDatabase: 'codegraph-registry' }]);
    expect(notes.join('\n')).toContain('gcloud spanner databases create codegraph-registry --instance=prod --project=my-proj --ddl-file=');
  });

  it('logs "Catalog database ... is ready ✓" when bootstrapRegistry succeeds cleanly and supports CLI-supplied project/instance and Omni->Cloud switch', async () => {
    const runner = fakeRunner([
      AUTH_OK, PROJECTS,
      { match: ['projects', 'describe'], stdout: 'my-proj\n' },
      { match: ['spanner', 'instances', 'list'], stdout: 'prod\tregional-us-central1\tENTERPRISE\t1000\n' },
      { match: ['spanner', 'instances', 'describe'], stdout: 'ENTERPRISE\n' },
    ]);
    const infos: string[] = [];
    const { d, written } = deps(runner, []);
    d.prompt.info = (m) => infos.push(m);
    d.readDefault = () => ({ backend: 'omni', endpoint: 'localhost:15000', registryDatabase: 'codegraph-registry' });
    d.project = 'my-proj';
    d.instance = 'prod';
    d.nonInteractive = true;
    d.bootstrapRegistry = async () => {};

    const r = await runSetup(d);
    expect(r.status).toBe('complete');
    expect(written).toEqual([{ backend: 'cloud', project: 'my-proj', instance: 'prod', registryDatabase: 'codegraph-registry' }]);
    expect(infos.some((m) => m.includes('Switching machine configuration from local Spanner Omni'))).toBe(true);
    expect(infos.some((m) => m.includes('Catalog database "codegraph-registry" is ready ✓'))).toBe(true);
  });

  it('routes setup --backend cloud --project --instance to connect and ensures --provision with --instance never calls createEnterpriseInstance (R4-2)', async () => {
    const { validateSetupFlags } = await import('../src/setup/omni');
    expect(validateSetupFlags({ backend: 'cloud', project: 'my-proj', instance: 'prod' })).toEqual({
      ok: true,
      mode: 'connect',
    });
    expect(validateSetupFlags({ project: 'my-proj', instance: 'prod' })).toEqual({
      ok: true,
      mode: 'connect',
    });
    expect(validateSetupFlags({ provision: true, project: 'my-proj', instance: 'prod' })).toEqual({
      ok: true,
      mode: 'provision',
    });

    const createCalls: string[][] = [];
    const runner: GcloudRunner = {
      async run(args) {
        if (args[0] === 'spanner' && args[1] === 'instances' && args[2] === 'create') {
          createCalls.push(args);
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'auth' && args[1] === 'list') {
          return { code: 0, stdout: 'alice@example.com\n', stderr: '' };
        }
        if (args[0] === 'projects' && args[1] === 'describe') {
          return { code: 0, stdout: 'my-proj\n', stderr: '' };
        }
        if (args[0] === 'spanner' && args[1] === 'instances' && args[2] === 'describe') {
          const instName = args[3];
          if (instName === 'prod') {
            return { code: 0, stdout: 'ENTERPRISE\n', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: 'NOT_FOUND: Instance not found' };
        }
        return { code: 1, stdout: '', stderr: `unmatched: ${args.join(' ')}` };
      },
    };

    // 1. Existing Enterprise instance with --provision --instance: verifies and bootstraps without creating an instance
    const { d: dOk, written: writtenOk } = deps(runner, []);
    dOk.project = 'my-proj';
    dOk.instance = 'prod';
    dOk.nonInteractive = true;
    dOk.bootstrapRegistry = async () => {};
    const rOk = await runSetup(dOk);
    expect(rOk.status).toBe('complete');
    expect(writtenOk).toHaveLength(1);
    expect(createCalls).toEqual([]);

    // 2. Absent instance with --provision --instance: blocks cleanly without creating an instance
    const { d: dMissing, written: writtenMissing } = deps(runner, []);
    dMissing.project = 'my-proj';
    dMissing.instance = 'nonexistent-inst';
    dMissing.nonInteractive = true;
    const rMissing = await runSetup(dMissing);
    expect(rMissing.status).toBe('blocked');
    expect(writtenMissing).toEqual([]);
    expect(createCalls).toEqual([]);
  });
});
