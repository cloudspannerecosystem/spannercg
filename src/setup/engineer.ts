/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg setup` — engineer mode (CUJ J3: "a single engineer's day").
 *
 * Connects THIS MACHINE to an existing shared instance for reading. Provisions
 * nothing (the platform wizard owns instance creation): ask where the shared
 * registry lives, verify the operator's credentials can actually read it, and
 * persist the coordinates in the machine config. From then on, any repo that
 * commits just its `repoId` (or has a matching git origin) attaches
 * automatically — no per-repo setup, ever.
 *
 * Design rules (engineer-attach-journey.md):
 *  - IDEMPOTENT: a machine that already resolves is confirmed, not re-asked.
 *  - The probe exercises the REAL read path (registry listRepos), so green
 *    means the exact thing `serve` will do works — and each failure mode maps
 *    to one precise remediation.
 *  - The machine config stores COORDINATES ONLY; credentials stay in ADC.
 *
 * All effects are injected so tests drive the whole flow with fakes.
 */

import type { GlobalSpannerConfig } from './global-config';
import { REGISTRY_DEFAULT_DATABASE, type RegistryConfig, type RegistryRepoRow } from '../registry/registry-store';
import { formatSpannerBackendLabel, isOmniConfig } from '../db/connection-profile';

export const ENGINEER_CANCEL = Symbol('engineer-setup-cancel');

/** Minimal prompt surface (clack-shaped; tests script it). */
export interface EngineerPrompter {
  intro(msg: string): void;
  outro(msg: string): void;
  info(msg: string): void;
  error(msg: string): void;
  text(opts: { message: string; initialValue?: string; placeholder?: string }): Promise<string | symbol>;
  confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  task<T>(start: string, work: () => Promise<T>): Promise<T>;
}

export type ProbeResult =
  | { ok: true; repoCount: number }
  | { ok: false; code: 'UNAUTHENTICATED' | 'PERMISSION_DENIED' | 'NOT_FOUND' | 'UNAVAILABLE' | 'UNKNOWN'; message: string };

export interface EngineerSetupDeps {
  prompt: EngineerPrompter;
  readConfig(): GlobalSpannerConfig;
  writeConfig(next: GlobalSpannerConfig): string;
  /** Active gcloud accounts (auth preflight). Skipped for local endpoints. */
  activeAccounts(): Promise<string[]>;
  /** The credential probe — real impl reads the registry (see probeRegistry). */
  probe(coords: RegistryConfig): Promise<ProbeResult>;
  /** Post-setup agent install ("add the MCP server to your coding agents"). */
  installAgents?: () => Promise<void>;
  /** Force re-asking even when a config already resolves (`--reconfigure`). */
  reconfigure?: boolean;
  /** Optional CLI-supplied coordinates (`--project`, `--instance`, `--registry-db`). */
  project?: string;
  instance?: string;
  registryDatabase?: string;
  nonInteractive?: boolean;
}

export type EngineerSetupStatus = 'complete' | 'cancelled' | 'missing-coordinates' | 'auth-required' | 'probe-failed';

export interface EngineerSetupResult {
  status: EngineerSetupStatus;
  config?: GlobalSpannerConfig;
}

/** Map a probe failure to the one next step that fixes it. */
export function probeRemedy(r: Extract<ProbeResult, { ok: false }>, coords: RegistryConfig): string {
  switch (r.code) {
    case 'UNAUTHENTICATED':
      return 'Your Google Cloud credentials are missing or expired. Run:\n' +
        '  gcloud auth application-default login';
    case 'PERMISSION_DENIED':
      return `Your account can't read "${coords.database ?? REGISTRY_DEFAULT_DATABASE}" on instance ` +
        `"${coords.instance}". Ask your platform team for the Spanner database reader role there.`;
    case 'NOT_FOUND': {
      const omni = isOmniConfig(coords);
      if (omni) {
        return `Database "${coords.database ?? REGISTRY_DEFAULT_DATABASE}" is missing on local Spanner Omni (${formatSpannerBackendLabel(coords)}) — local Omni storage may have been reset if run without a \`-v\` volume; re-run \`spannercg setup\` and \`spannercg index\`.`;
      }
      return `No registry database "${coords.database ?? REGISTRY_DEFAULT_DATABASE}" exists on instance ` +
        `"${coords.instance}" — check the instance and registry-database names with your platform team.`;
    }
    case 'UNAVAILABLE': {
      const omni = isOmniConfig(coords);
      return `Could not reach ${omni ? `local Spanner Omni (${formatSpannerBackendLabel(coords)})` : `instance "${coords.instance}"`} — ` +
        'check your network/VPN' + (omni ? ' and that the local Spanner Omni container is running.' : '.');
    }
    default:
      return `The check failed: ${r.message}`;
  }
}

/** Real probe: open the registry and run one bounded read — exactly what
 *  attach/serve will do. gRPC codes: 16 UNAUTHENTICATED, 7 PERMISSION_DENIED,
 *  5 NOT_FOUND, 14 UNAVAILABLE, 4 DEADLINE_EXCEEDED. */
export async function probeRegistry(coords: RegistryConfig, timeoutMs = 10_000): Promise<ProbeResult> {
  const mod = await import('../registry/registry-store');
  let store: import('../registry/registry-store').RegistryStore | null = null;
  try {
    store = mod.RegistryStore.open(coords);
    const rows = await new Promise<RegistryRepoRow[]>((resolve, reject) => {
      const t = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 14 })), timeoutMs);
      store!.listRepos().then(
        (v: RegistryRepoRow[]) => { clearTimeout(t); resolve(v); },
        (e: unknown) => { clearTimeout(t); reject(e); },
      );
    });
    return { ok: true, repoCount: rows.length };
  } catch (err) {
    const code = (err as { code?: number }).code;
    const message = err instanceof Error ? err.message : String(err);
    const named =
      code === 16 ? 'UNAUTHENTICATED' :
      code === 7 ? 'PERMISSION_DENIED' :
      code === 5 ? 'NOT_FOUND' :
      code === 14 || code === 4 ? 'UNAVAILABLE' :
      /UNAUTHENTICATED|could not load the default credentials/i.test(message) ? 'UNAUTHENTICATED' :
      /PERMISSION_DENIED/i.test(message) ? 'PERMISSION_DENIED' :
      /NOT_FOUND|not found/i.test(message) ? 'NOT_FOUND' :
      /UNAVAILABLE|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|timed out|deadline/i.test(message) ? 'UNAVAILABLE' :
      'UNKNOWN';
    return { ok: false, code: named, message };
  } finally {
    await store?.close().catch(() => undefined);
  }
}

function coordsFrom(c: GlobalSpannerConfig): RegistryConfig | null {
  if (c.backend === 'omni' || !c.instance) return null;
  return {
    backend: 'cloud',
    gcpProjectId: c.project,
    instance: c.instance,
    database: c.registryDatabase ?? REGISTRY_DEFAULT_DATABASE,
  };
}

/** The full interactive engineer flow. */
export async function runEngineerSetup(deps: EngineerSetupDeps): Promise<EngineerSetupResult> {
  if (typeof deps.writeConfig !== 'function') {
    throw new Error('EngineerSetupDeps.writeConfig is required');
  }
  const { prompt } = deps;
  prompt.intro('Connect this machine to your team’s remote codebase knowledge');

  // 1 · Idempotence / backend-switch gate.
  const existing = deps.readConfig();
  if (existing.backend === 'omni') {
    if (deps.nonInteractive) {
      prompt.info(
        `Switching machine configuration from local Spanner Omni (${formatSpannerBackendLabel(existing)}) to Google Cloud Spanner.`
      );
    } else {
      prompt.info(`Currently configured for local Spanner Omni (${formatSpannerBackendLabel(existing)}).`);
      const switchToCloud = await prompt.confirm({
        message: 'Switch this machine from local Spanner Omni to a shared Google Cloud Spanner instance?',
        initialValue: false,
      });
      if (typeof switchToCloud === 'symbol') {
        return { status: 'cancelled' };
      }
      if (switchToCloud !== true) {
        prompt.info('Keeping local Spanner Omni configuration.');
        return { status: 'complete', config: existing };
      }
    }
  }

  const config: GlobalSpannerConfig = existing.backend === 'omni'
    ? {
        backend: 'cloud',
        project: deps.project?.trim() || undefined,
        instance: deps.instance?.trim() || undefined,
        registryDatabase: deps.registryDatabase?.trim() || existing.registryDatabase,
      }
    : {
        ...existing,
        backend: 'cloud',
        project: deps.project?.trim() || existing.project,
        instance: deps.instance?.trim() || existing.instance,
        registryDatabase: deps.registryDatabase?.trim() || existing.registryDatabase,
        endpoint: undefined,
      };
  const resolvable = coordsFrom(existing) !== null;
  let ask =
    !deps.nonInteractive &&
    !deps.instance?.trim() &&
    (deps.reconfigure === true || !resolvable);
  if (resolvable && !deps.reconfigure && !deps.nonInteractive && !deps.instance?.trim()) {
    prompt.info(`Already configured: instance "${existing.instance}"` +
      (existing.project ? ` (project ${existing.project})` : '') + '.');
    const re = await prompt.confirm({ message: 'Change these settings?', initialValue: false });
    if (typeof re === 'symbol') return { status: 'cancelled' };
    ask = re === true;
  }

  // 2 · Coordinates (Cloud Spanner only).
  if (ask) {
    const project = await prompt.text({
      message: 'Google Cloud project id',
      initialValue: config.project ?? '',
    });
    if (typeof project === 'symbol') return { status: 'cancelled' };
    config.project = project.trim() || undefined;

    // Re-ask on blank rather than throwing away everything already typed.
    for (;;) {
      const instance = await prompt.text({
        message: 'Spanner instance id',
        initialValue: config.instance ?? '',
      });
      if (typeof instance === 'symbol') return { status: 'cancelled' };
      if (instance.trim()) { config.instance = instance.trim(); break; }
      prompt.error('An instance id is required.');
    }

    const registryDb = await prompt.text({
      message: 'Registry database name',
      initialValue: config.registryDatabase ?? REGISTRY_DEFAULT_DATABASE,
    });
    if (typeof registryDb === 'symbol') return { status: 'cancelled' };
    config.registryDatabase = registryDb.trim() || REGISTRY_DEFAULT_DATABASE;
  }

  const coords = coordsFrom(config);
  if (!coords) {
    // Only reachable non-interactively: the prompts above always yield an instance.
    prompt.error('No Spanner instance configured, and this session cannot prompt for one. Re-run with:\n' +
      '  spannercg connect --project <id> --instance <id> [--registry-db <name>]\n' +
      'or, for local Spanner Omni:\n  spannercg setup --backend omni');
    return { status: 'missing-coordinates' };
  }

  // 3 · Auth preflight — Cloud Spanner requires active Google Cloud credentials.
  const accounts = await prompt.task('Checking Google Cloud credentials…', () => deps.activeAccounts());
  if (accounts.length === 0) {
    prompt.error('No active Google Cloud credentials. Run both:\n' +
      '  gcloud auth login\n  gcloud auth application-default login\nthen re-run `spannercg setup`.');
    return { status: 'auth-required' };
  }

  // 4 · Credential probe — the real read path.
  const probe = await prompt.task('Checking access to the remote codebase knowledge…', () => deps.probe(coords));
  if (!probe.ok) {
    prompt.error(probeRemedy(probe, coords));
    return { status: 'probe-failed', config };
  }
  prompt.info(`Connected — ${probe.repoCount} ${probe.repoCount === 1 ? 'repository is' : 'repositories are'} served from this instance.`);

  // 5 · Persist (coordinates only — never credentials).
  const file = deps.writeConfig(config);
  prompt.info(`Saved to ${file}. Repos that commit a "repoId" now attach automatically.`);

  // 6 · Agent install.
  if (deps.installAgents && !deps.nonInteractive) {
    const doInstall = await prompt.confirm({
      message: 'Add the spannercg server to your coding agents now?',
      initialValue: true,
    });
    if (doInstall === true) await deps.installAgents();
  }

  prompt.outro('Done — open any onboarded repo in your agent and just ask.');
  return { status: 'complete', config };
}
