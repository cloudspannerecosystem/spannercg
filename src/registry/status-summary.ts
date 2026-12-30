/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { pct, tsToMs } from '../portal/metrics';
import type { GraphStats } from '../types';
import type { RegistryRepoRow } from './registry-store';

/** Only the columns needed by the instance overview. Details always read live. */
interface StatusSummary {
  repoId: string;
  epoch: number;
  head: string | null;
  db: string;
  nodes: number;
  edges: number;
  files: number;
  languages: Record<string, number>;
  verified: number | null;
}

export function encodeStatusSummary(
  raw: { prepare(sql: string): { all(): unknown[] } },
  stats: GraphStats, epoch: number, head: string | null, db: string, repoId: string,
): string {
  // Reuse the metadata stamp's totals. Only the SCIP numerator needs another
  // local read, scoped to the same two edge kinds as the live overview.
  const total = (stats.edgesByKind.calls ?? 0) + (stats.edgesByKind.references ?? 0);
  const [row] = raw.prepare(
    "SELECT COUNT(*) AS n FROM edges WHERE provenance = 'scip' AND kind IN ('calls', 'references')"
  ).all() as [{ n: number }];
  return JSON.stringify({
    repoId, epoch, head, db, nodes: stats.nodeCount, edges: stats.edgeCount, files: stats.fileCount,
    languages: stats.filesByLanguage, verified: pct(row.n, total),
  } satisfies StatusSummary);
}

function count(n: unknown): boolean {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

/** A failed or in-progress successor must never be reported as healthy. */
export function readStatusSummary(repo: RegistryRepoRow): (StatusSummary & { indexedAtMs: number }) | null {
  const indexedAtMs = tsToMs(repo.status_published_at);
  if (repo.active_job_id || !repo.status_summary || indexedAtMs === null) return null;
  try {
    const s: StatusSummary = JSON.parse(repo.status_summary);
    if (s.repoId !== repo.repo_id || s.epoch !== Number(repo.writer_epoch) ||
        s.head !== repo.head_sha || s.db !== repo.graph_database ||
        !count(s.nodes) || !count(s.edges) || !count(s.files) ||
        !s.languages || typeof s.languages !== 'object' || Array.isArray(s.languages) ||
        !Object.values(s.languages).every(count) ||
        !(s.verified === null || (Number.isFinite(s.verified) && s.verified >= 0 && s.verified <= 100))) return null;
    return { ...s, indexedAtMs };
  } catch {
    return null;
  }
}
