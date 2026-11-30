/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Thin, injectable wrapper around the `gcloud` CLI — the only cloud surface the
 * setup wizard touches. Every method goes through a `GcloudRunner` so the
 * wizard can be driven by a fake in tests (no live GCP, no `gcloud` installed).
 *
 * Read methods return parsed data; the mutating one (createInstance) is called
 * only after the operator confirms in the wizard.
 */

import { execFile } from 'child_process';

/** Runs `gcloud <args>` and resolves its result. `code !== 0` is NOT thrown —
 *  the caller inspects it (a non-zero `describe` means "not found", which is a
 *  normal branch, not an exception). */
export interface GcloudRunner {
  run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Real runner: shells `gcloud`, 60s cap, never rejects on non-zero exit. */
export const execGcloud: GcloudRunner = {
  run(args) {
    return new Promise((resolve) => {
      execFile('gcloud', args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
      });
    });
  },
};

export interface GcpProject { projectId: string; name: string; }
export interface SpannerInstanceRow { name: string; config: string; edition: string; processingUnits: number; }

const ENTERPRISE_EDITIONS = new Set(['ENTERPRISE', 'ENTERPRISE_PLUS']);

/** Normalize the edition string gcloud returns (varies by version: `ENTERPRISE`
 *  vs `Enterprise` vs `enterprise`) and test it against the accepted set. */
export function isEnterpriseEdition(edition: string | null | undefined): boolean {
  if (!edition) return false;
  return ENTERPRISE_EDITIONS.has(edition.trim().toUpperCase().replace(/[\s-]+/g, '_'));
}

export class Gcloud {
  constructor(private readonly runner: GcloudRunner = execGcloud) {}

  /** Active authenticated accounts. Empty → the operator must run
   *  `gcloud auth login` + `gcloud auth application-default login`. */
  async activeAccounts(): Promise<string[]> {
    const r = await this.runner.run(['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)']);
    if (r.code !== 0) return [];
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  /** First N projects, id + display name. */
  async listProjects(limit = 10): Promise<GcpProject[]> {
    const r = await this.runner.run(['projects', 'list', '--sort-by=projectId', `--limit=${limit}`, '--format=value(projectId,name)']);
    if (r.code !== 0) return [];
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean).map((line) => {
      const [projectId, ...rest] = line.split('\t');
      return { projectId: projectId!, name: rest.join(' ').trim() || projectId! };
    });
  }

  /** True when the project exists and is accessible to the caller. */
  async projectExists(projectId: string): Promise<boolean> {
    const r = await this.runner.run(['projects', 'describe', projectId, '--format=value(projectId)']);
    return r.code === 0 && r.stdout.trim().length > 0;
  }

  /** First N Spanner instances in the project. */
  async listInstances(projectId: string, limit = 10): Promise<SpannerInstanceRow[]> {
    const r = await this.runner.run([
      'spanner', 'instances', 'list', `--project=${projectId}`, `--limit=${limit}`,
      '--format=value(name,config,edition,processingUnits)',
    ]);
    if (r.code !== 0) return [];
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean).map((line) => {
      const [name, config, edition, pu] = line.split('\t');
      return { name: name!, config: (config ?? '').replace(/^.*\//, ''), edition: edition ?? '', processingUnits: Number(pu) || 0 };
    });
  }

  /** The instance's edition, or null when it doesn't exist / is unreadable. */
  async instanceEdition(projectId: string, instance: string): Promise<string | null> {
    const r = await this.runner.run(['spanner', 'instances', 'describe', instance, `--project=${projectId}`, '--format=value(edition)']);
    if (r.code !== 0) return null;
    const e = r.stdout.trim();
    return e || null;
  }

  /** Create a small autoscaling Enterprise instance. Returns the raw result so
   *  the caller can surface gcloud's own error text on failure. */
  async createEnterpriseInstance(opts: {
    projectId: string; instance: string; regionConfig: string;
    minNodes: number; maxNodes: number; description: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const r = await this.runner.run([
      'spanner', 'instances', 'create', opts.instance,
      `--project=${opts.projectId}`,
      `--config=${opts.regionConfig}`,
      // gcloud takes the ENUM value — 'ENTERPRISE', not 'Enterprise' (the
      // latter fails with "Invalid choice"; hit in the field 2026-08-21).
      '--edition=ENTERPRISE',
      `--description=${opts.description}`,
      '--labels=goog-packaged-solution=spannercg',
      `--autoscaling-min-nodes=${opts.minNodes}`,
      `--autoscaling-max-nodes=${opts.maxNodes}`,
      '--autoscaling-high-priority-cpu-target=65',
      '--autoscaling-storage-target=95',
    ]);
    return r.code === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.stdout).trim() || `gcloud exited ${r.code}` };
  }
}
