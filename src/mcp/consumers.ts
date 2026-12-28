/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import type { ConsumerRow, RefSite } from '../registry/registry-store';
import { parseScipSymbol } from '../registry/symbol-parser';

function sites(row: ConsumerRow): RefSite[] {
  if (row.version_ref && row.sites) {
    const values: RefSite[] = JSON.parse(row.sites);
    if (!Array.isArray(values) || !values.length ||
        values.some(s => !s || typeof s.nodeId !== 'string' || typeof s.version !== 'string' ||
          !Number.isSafeInteger(s.occCount) || s.occCount < 1 || (s.firstLine !== null && !Number.isSafeInteger(s.firstLine))) ||
        values.reduce((n, s) => n + s.occCount, 0) !== Number(row.occ_count)) {
      throw new Error('Invalid registry sites');
    }
    return values;
  }
  return [{ nodeId: row.node_id, version: row.version_ref ?? '.', occCount: Number(row.occ_count),
    firstLine: row.first_line === null ? null : Number(row.first_line) }];
}

const clean = (s: string) => s.replace(/[`\r\n]/g, ' ').slice(0, 240);

/** Bound both the number of graph probes and the final evidence section.
 * A file can carry several callers, even across different package versions. */
export async function renderConsumers(
  roots: { id: string; name: string; filePath: string }[],
  rows: ConsumerRow[],
  read: (database: string, ids: string[], sha: string | null) => Promise<Map<string, { name: string; filePath: string }>>
): Promise<string> {
  const heading = '**Cross-repository consumers**\n\n';
  const covered = new Set<string>();
  let partial = rows.length > 20;
  const candidates = rows.slice(0, 20).flatMap(row => {
    const root = roots.find(r => r.id === row.definition_id && r.filePath === row.definition_path);
    const def = parseScipSymbol(row.symbol_full);
    if (!root || !def?.packageNorm) return [];
    covered.add(root.id);
    if (!row.repo_id) return [];
    if (!row.version_ref) partial = true;
    if (!row.available || !row.graph_database) { partial = true; return []; }
    try {
      return sites(row).slice(0, 21).map(site => ({ row, root, site, version: def.version }));
    } catch {
      // A malformed optional detail must not suppress unrelated evidence.
      partial = true;
      return [];
    }
  });
  if (!covered.size) return heading + 'No published SCIP package definitions for these entry symbols. Coverage unknown.';
  partial ||= candidates.length > 20 || covered.size < roots.length;
  const selected = candidates.slice(0, 20);
  const databases = [...new Set(selected.map(c => c.row.graph_database))].slice(0, 5);
  const visible = new Map<string, Awaited<ReturnType<typeof read>>>();
  await Promise.all(databases.map(async db => {
    const group = selected.filter(c => c.row.graph_database === db);
    // One graph probe verifies only one repository at one revision. Never
    // transfer it to a conflicting catalog entry that reuses the database.
    const { repo_id, head_sha } = group[0]!.row;
    if (rows.some(r => r.graph_database === db && (r.repo_id !== repo_id || r.head_sha !== head_sha))) {
      partial = true;
      return;
    }
    try {
      visible.set(db, await read(db, [...new Set(group.map(c => c.site.nodeId))], head_sha));
    } catch { partial = true; }
  }));
  const lines: string[] = [];
  for (const { root, version, row, site } of selected) {
    const caller = visible.get(row.graph_database)?.get(site.nodeId);
    if (!caller || caller.filePath !== row.file_path) { partial = true; continue; }
    const match = !version || version === '.' || site.version === '.' ? 'version unknown'
      : version === site.version ? 'same version' : 'different version';
    const location = clean(row.file_path) + (site.firstLine == null ? '' : ':' + site.firstLine);
    const revision = row.head_sha ? '@' + clean(row.head_sha.slice(0, 12)) : '';
    const label = row.version_ref ? clean(caller.name) : 'file aggregate';
    lines.push(`- \`${clean(row.repo_id!)}${revision}\` \`${location}\` ${label} → ${clean(root.name)} (${clean(row.edge_kind)}, ${site.occCount}×, ${clean(site.version)} vs ${clean(version)}, ${match})`);
  }
  if (!lines.length) lines.push('No visible references in the indexed SCIP data.');
  if (partial) lines.push('Partial results. Some entries were unavailable or exceeded the lookup limit.');
  return heading + lines.join('\n');
}
