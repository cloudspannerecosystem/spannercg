/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg setup` — the L0 platform onboarding wizard. Guides a from-zero
 * operator to an Enterprise Spanner instance and caches the coordinates.
 *
 * Orchestration only: it talks to `gcloud` (via Gcloud), to the operator (via
 * the small Prompter interface), and to the global-config cache. The CLI wires
 * real clack + gcloud; tests wire a scripted fake Prompter + fake GcloudRunner,
 * so the whole flow — including the Enterprise-edition gate and the
 * create-instance path — is verifiable with no cloud.
 */

import * as path from 'path';
import { Gcloud, isEnterpriseEdition, type GcpProject, type SpannerInstanceRow } from './gcloud';
import { formatSpannerBackendLabel } from '../db/connection-profile';
import { REGISTRY_DEFAULT_DATABASE, type RegistryConfig } from '../registry/registry-store';
import type { GlobalSpannerConfig } from './global-config';
import { CANCEL, type Prompter, type SelectOption } from './prompter';

export { CANCEL } from './prompter';
export type { Prompter, SelectOption } from './prompter';
export const DEFAULT_INSTANCE_NAME = 'spanner-code-knowledge';
export const DEFAULT_REGION_CONFIG = 'regional-us-central1';

export interface SetupDeps {
  gcloud: Gcloud;
  prompt: Prompter;
  readDefault(): GlobalSpannerConfig;
  writeConfig(next: GlobalSpannerConfig): string; // returns the file path
  /** Optional catalog bootstrap (`RegistryStore.openOrCreate`); idempotent on ALREADY_EXISTS. */
  bootstrapRegistry?: (coords: RegistryConfig) => Promise<void>;
  /** Optional CLI-supplied coordinates (`--project`, `--instance`, `--registry-db`). */
  project?: string;
  instance?: string;
  registryDatabase?: string;
  nonInteractive?: boolean;
}

export type SetupStatus = 'complete' | 'cancelled' | 'auth-required' | 'blocked' | 'error';

export interface SetupResult {
  status: SetupStatus;
  project?: string;
  instance?: string;
  configPath?: string;
  message?: string;
}

const OTHER = '__other__';
const NEW_INSTANCE = '__new__';
const EXISTING_INSTANCE = '__existing__';

export async function runSetup(deps: SetupDeps): Promise<SetupResult> {
  if (typeof deps.writeConfig !== 'function') {
    throw new Error('SetupDeps.writeConfig is required');
  }
  const { gcloud, prompt } = deps;
  const prior = deps.readDefault();
  prompt.intro('spannercg setup');

  if (prior.backend === 'omni') {
    if (deps.nonInteractive) {
      prompt.info(
        `Switching machine configuration from local Spanner Omni (${formatSpannerBackendLabel(prior)}) to Google Cloud Spanner.`
      );
    } else {
      prompt.info(`Currently configured for local Spanner Omni (${formatSpannerBackendLabel(prior)}).`);
      const switchToCloud = await prompt.confirm({
        message: 'Switch this machine from local Spanner Omni to Google Cloud Spanner?',
        initialValue: true,
      });
      if (switchToCloud === CANCEL) return cancelled(prompt);
      if (switchToCloud !== true) {
        prompt.info('Keeping local Spanner Omni configuration.');
        return { status: 'complete' };
      }
    }
  }

  // 0 · Auth preflight — the SDK uses Application Default Credentials, which is
  //     a SEPARATE login from `gcloud auth login`; call out both.
  const accounts = await prompt.task('Checking gcloud credentials…', () => gcloud.activeAccounts());
  if (accounts.length === 0) {
    prompt.error('No active gcloud credentials.');
    prompt.note(
      'Run both, then re-run setup:\n  gcloud auth login\n  gcloud auth application-default login',
      'Sign in first'
    );
    return { status: 'auth-required' };
  }
  prompt.info(`Signed in as ${accounts[0]}`);

  // 1 · Pick a project — use CLI flag if supplied, else list the first 10.
  let project: string | null | typeof CANCEL;
  if (deps.project?.trim()) {
    const id = deps.project.trim();
    const exists = await prompt.task(`Confirming project "${id}"…`, () => gcloud.projectExists(id));
    if (!exists) {
      prompt.error(`Project "${id}" not found or not accessible with your credentials.`);
      return { status: 'blocked', message: 'project not found' };
    }
    project = id;
  } else {
    const projects = await prompt.task('Listing projects…', () => gcloud.listProjects(10));
    project = await pickProject(deps, projects, prior.project);
  }
  if (project === CANCEL) return cancelled(prompt);
  if (project === null) return { status: 'blocked', message: 'project not found' };

  // 2 · Instance — use CLI flag if supplied, else default to creating the shared one.
  const instance = deps.instance?.trim()
    ? await verifyNamedInstance(deps, project, deps.instance.trim())
    : await pickOrCreateInstance(deps, project);
  if (instance === CANCEL) return cancelled(prompt);
  if (typeof instance !== 'string') return instance; // a blocked/error SetupResult

  // 3 · Cache the coordinates (convenience only — see global-config.ts).
  const registryDatabase =
    deps.registryDatabase?.trim() || prior.registryDatabase || REGISTRY_DEFAULT_DATABASE;
  const configPath = deps.writeConfig({
    backend: 'cloud',
    project,
    instance,
    registryDatabase,
  });

  // 3.5 · Ensure the shared catalog database exists (`codegraph-registry` by default).
  if (deps.bootstrapRegistry) {
    try {
      await prompt.task(`Ensuring catalog database "${registryDatabase}"…`, () =>
        deps.bootstrapRegistry!({
          backend: 'cloud',
          gcpProjectId: project,
          instance,
          database: registryDatabase,
        })
      );
      prompt.info(`Catalog database "${registryDatabase}" is ready ✓`);
    } catch (err) {
      const code = (err as { code?: number }).code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 6 || /ALREADY_EXISTS|already exists/i.test(msg)) {
        prompt.info(`Catalog database "${registryDatabase}" already exists ✓`);
      } else if (code === 7 || /PERMISSION_DENIED/i.test(msg)) {
        const ddlPath = path.resolve(__dirname, '..', 'registry', 'schema.registry.sql');
        prompt.note(
          `Your account lacks permission to access or auto-create the catalog database "${registryDatabase}" on instance "${instance}".\n` +
          `If the catalog already exists, ask a project admin for roles/spanner.databaseReader (or roles/spanner.databaseUser).\n` +
          `If it does not exist yet, ask an admin with roles/spanner.databaseAdmin to run \`spannercg setup --provision\`, or:\n` +
          `  gcloud spanner databases create ${registryDatabase} --instance=${instance} --project=${project} --ddl-file=${ddlPath}\n` +
          `Coordinates were still saved to ${configPath}.`,
          'Catalog database needs admin setup'
        );
      } else {
        prompt.note(
          `Could not verify catalog database "${registryDatabase}" (${msg}).\n` +
          `Coordinates were still saved to ${configPath}.`,
          'Catalog check warning'
        );
      }
    }
  }

  // 4 · Done — hand off to per-repo onboarding.
  prompt.note(
    `Saved to ${configPath}\n\n` +
    `For headless CI runners (do not set in your local interactive shell if you switch between Cloud and Omni):\n` +
    `  export SPANNERCG_SPANNER_PROJECT=${project}\n` +
    `  export SPANNERCG_SPANNER_INSTANCE=${instance}\n\n` +
    `Repos commit only their name (repoId) — this machine config decides which instance every command talks to.`,
    'Configuration complete'
  );
  prompt.outro(`Ready. Onboard a repo:  cd <repo> && spannercg census  then  spannercg index --scip <artifact>`);
  return { status: 'complete', project, instance, configPath };
}

async function pickProject(
  deps: SetupDeps, projects: GcpProject[], priorProject: string | undefined
): Promise<string | null | typeof CANCEL> {
  const { gcloud, prompt } = deps;
  const options: SelectOption[] = projects.map((p) => ({
    value: p.projectId, label: p.projectId, hint: p.name !== p.projectId ? p.name : undefined,
  }));
  options.push({ value: OTHER, label: 'Enter a different project id…' });
  const initialFromPrior = priorProject && projects.some((p) => p.projectId === priorProject) ? priorProject : undefined;

  const picked = await prompt.select({
    message: initialFromPrior ? `GCP project (was ${priorProject})` : 'GCP project',
    options,
  });
  if (picked === CANCEL) return CANCEL;
  if (picked !== OTHER) return picked; // from the authoritative list — trusted

  const typed = await prompt.text({ message: 'Project id', initialValue: priorProject, placeholder: 'my-gcp-project' });
  if (typed === CANCEL) return CANCEL;
  const id = typed.trim();
  if (!id) { prompt.error('A project id is required.'); return null; }
  const exists = await prompt.task(`Confirming project "${id}"…`, () => gcloud.projectExists(id));
  if (!exists) {
    prompt.error(`Project "${id}" not found or not accessible with your credentials.`);
    return null;
  }
  return id;
}

async function pickOrCreateInstance(deps: SetupDeps, project: string): Promise<string | SetupResult | typeof CANCEL> {
  const { gcloud, prompt } = deps;
  const choice = await prompt.select({
    message: 'Spanner instance',
    options: [
      { value: NEW_INSTANCE, label: `Create "${DEFAULT_INSTANCE_NAME}"`, hint: 'Enterprise · autoscales 1–3 nodes · recommended' },
      { value: EXISTING_INSTANCE, label: 'Use an existing instance' },
    ],
  });
  if (choice === CANCEL) return CANCEL;

  if (choice === NEW_INSTANCE) return createInstance(deps, project);

  // Existing: list the first 10, allow a typed id, then gate on edition.
  const rows = await prompt.task('Listing instances…', () => gcloud.listInstances(project, 10));
  const options: SelectOption[] = rows.map((r: SpannerInstanceRow) => ({
    value: r.name,
    label: r.name,
    hint: `${r.edition || 'unknown edition'} · ${r.config}`,
  }));
  options.push({ value: OTHER, label: 'Enter a different instance id…' });
  const picked = await prompt.select({ message: 'Pick an instance', options });
  if (picked === CANCEL) return CANCEL;

  let instance = picked;
  if (picked === OTHER) {
    const typed = await prompt.text({ message: 'Instance id', placeholder: 'my-instance' });
    if (typed === CANCEL) return CANCEL;
    instance = typed.trim();
    if (!instance) { prompt.error('An instance id is required.'); return { status: 'blocked', message: 'no instance id' }; }
  }

  return verifyNamedInstance(deps, project, instance);
}

async function verifyNamedInstance(
  deps: SetupDeps,
  project: string,
  instance: string
): Promise<string | SetupResult> {
  const { gcloud, prompt } = deps;
  const edition = await prompt.task(`Checking edition of "${instance}"…`, () => gcloud.instanceEdition(project, instance));
  if (edition === null) {
    prompt.error(`Instance "${instance}" not found in project "${project}".`);
    return { status: 'blocked', message: 'instance not found' };
  }
  if (!isEnterpriseEdition(edition)) {
    prompt.error(
      `Instance "${instance}" is ${edition} edition. spannercg requires Enterprise ` +
      `— the codebase knowledge serves through Spanner's property-graph engine, an Enterprise feature. ` +
      `Pick or create an Enterprise instance to continue.`
    );
    return { status: 'blocked', message: `edition ${edition} is not Enterprise` };
  }
  prompt.info(`"${instance}" is ${edition} edition ✓`);
  return instance;
}

async function createInstance(deps: SetupDeps, project: string): Promise<string | SetupResult | typeof CANCEL> {
  const { gcloud, prompt } = deps;
  const region = await prompt.text({
    message: 'Region config',
    initialValue: DEFAULT_REGION_CONFIG,
    placeholder: DEFAULT_REGION_CONFIG,
  });
  if (region === CANCEL) return CANCEL;
  const regionConfig = region.trim() || DEFAULT_REGION_CONFIG;

  const ok = await prompt.confirm({
    message:
      `Create "${DEFAULT_INSTANCE_NAME}" in ${project} (${regionConfig})? ` +
      `Small Enterprise instance, autoscales 1–3 nodes — roughly one node at rest, scales up under load, deletable anytime.`,
    initialValue: true,
  });
  if (ok === CANCEL) return CANCEL;
  if (!ok) { prompt.info('No instance created.'); return { status: 'cancelled' }; }

  const result = await prompt.task(`Creating "${DEFAULT_INSTANCE_NAME}"…`, () =>
    gcloud.createEnterpriseInstance({
      projectId: project, instance: DEFAULT_INSTANCE_NAME, regionConfig,
      minNodes: 1, maxNodes: 3, description: 'spannercg code knowledge',
    })
  );
  if (!result.ok) {
    prompt.error(`Could not create the instance:\n${result.error}`);
    return { status: 'error', message: result.error };
  }
  prompt.info(`Created "${DEFAULT_INSTANCE_NAME}" ✓`);
  return DEFAULT_INSTANCE_NAME;
}

function cancelled(prompt: Prompter): SetupResult {
  prompt.outro('Cancelled — nothing was created or saved.');
  return { status: 'cancelled' };
}
