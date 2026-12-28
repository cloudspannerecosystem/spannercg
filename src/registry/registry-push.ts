/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Registry push (phase 2): derive symbol_defs/symbol_refs rows from the
 * overlay's persisted scip tables and converge the registry via its OWN
 * receipt wall (`registry_files`) — never the graph db's (design §4.2/F3:
 * each database diffs against itself). Fingerprints are the SAME composite
 * the graph push writes (computeFingerprint), so the two walls speak one
 * language. No ledger involvement: phase 3 adds claims/fencing around this.
 */
import type { QueryBuilder } from '../db/queries';
import { computeFingerprint, localSlabContext } from '../db/spanner-push';
import { parseScipSymbol, symbolHash } from './symbol-parser';
import { RegistryStore, RegistryFileBundle } from './registry-store';

/** Rows the push reads straight off the local SQLite handle. */
interface RawSqlite {
  prepare(sql: string): { all(...args: unknown[]): unknown[] };
}

export interface RegistryPushResult {
  filesPushed: number;
  filesRemoved: number;
  defRows: number;
  refRows: number;
  unchanged: number;
  durationMs: number;
  skippedNodeIds?: number;
}

export async function pushRegistry(opts: {
  raw: RawSqlite;
  queries: QueryBuilder;
  store: RegistryStore;
  repoId: string;
  graphDatabase: string;
  /** Fence/liveness hook, called before each BatchWrite request (§4.3). */
  beforeRequest?: () => Promise<void>;
  /** Receipts inventory prefetched CONCURRENTLY with the graph push —
   *  receipts only ever advance and this job holds the claim, so a read
   *  started at claim time is exactly what a read here would return.
   *  Removes the registry inventory pull (~1 min at IntelliJ) from the
   *  critical path. */
  receiptsPromise?: Promise<Map<string, string>>;
}): Promise<RegistryPushResult> {
  const { raw, queries, store, repoId, graphDatabase, beforeRequest, receiptsPromise } = opts;
  const tPush = Date.now();
  void raw;

  await store.ensureRepo(repoId, { graphDatabase });

  // Local truth: every file's expected fingerprint (identical composite to
  // the graph push) — then diff against the REGISTRY's receipts.
  const { localFiles, scipHashByPath, version } = localSlabContext(
    raw as Parameters<typeof localSlabContext>[0],
    queries
  );
  const expected = new Map(
    localFiles.map((f) => [f.path, computeFingerprint(f.contentHash, version, scipHashByPath.get(f.path))])
  );
  const receipts = await (receiptsPromise ?? store.getRegistryFiles(repoId));
  const changed = [...expected.entries()]
    .filter(([p, fp]) => receipts.get(p) !== fp)
    .map(([p]) => p);
  const removed = [...receipts.keys()].filter((p) => !expected.has(p));
  const unchanged = localFiles.length - changed.length;
  if (changed.length === 0 && removed.length === 0) {
    return { filesPushed: 0, filesRemoved: 0, defRows: 0, refRows: 0, unchanged, durationMs: Date.now() - tPush };
  }

  // Bundle the changed files from the overlay's persisted tables. Files with
  // no scip rows (uncovered, or no artifact at all) still get their receipt —
  // convergence is about files, not about whether they had symbols.
  // Defensive schema guard: `symbol_defs.node_id` and `symbol_refs.node_id` are
  // `STRING(64)` (real symbol node IDs are `<kind>:<32-hex>` <= 49 chars).
  const isValidRegistryNodeId = (id: string): boolean =>
    id.length > 0 && id.length <= 64 && Buffer.byteLength(id, 'utf8') <= 64;
  let defRows = 0;
  let refRows = 0;
  let skippedNodeIds = 0;
  const bundles: RegistryFileBundle[] = changed.map((p) => {
    const defs = queries.getScipDefsByFile(p).flatMap((d) => {
      if (!isValidRegistryNodeId(d.nodeId)) {
        skippedNodeIds++;
        return [];
      }
      const parsed = parseScipSymbol(d.symbolFull);
      if (!parsed) return [];
      return [{ symbolHash: symbolHash(parsed.symbolNorm), symbolNorm: parsed.symbolNorm, symbolFull: d.symbolFull, nodeId: d.nodeId, kind: d.kind }];
    });
    const refs = queries.getScipExtRefsByFile(p).flatMap((r) => {
      if (!isValidRegistryNodeId(r.nodeId)) {
        skippedNodeIds++;
        return [];
      }
      const parsed = parseScipSymbol(r.symbolFull);
      if (!parsed) return [];
      const version = parsed.version && parsed.version.length <= 128 ? parsed.version : '.';
      return [{ version, symbolHash: symbolHash(parsed.symbolNorm), symbolNorm: parsed.symbolNorm, symbolFull: r.symbolFull, edgeKind: r.edgeKind, nodeId: r.nodeId, occCount: r.occCount, firstLine: r.firstLine }];
    });
    // One row per (file, hash[, kind]) — PK discipline: distinct symbol_fulls
    // can normalize to one hash.
    const seenDef = new Set<string>();
    const dedupDefs = defs.filter((d) => { const k = d.symbolHash.toString('hex'); if (seenDef.has(k)) return false; seenDef.add(k); return true; });
    // Preserve every caller even when several versions share one index key.
    // Inline the common single-caller case. Keep the earliest site as the
    // representative for aggregate-only readers.
    const groups = new Map<string, RegistryFileBundle['refs'][number]>();
    for (const ref of refs) {
      const key = `${ref.symbolHash.toString('hex')}|${ref.edgeKind}`;
      const group = groups.get(key);
      if (!group) {
        groups.set(key, { ...ref });
        continue;
      }
      const site = { nodeId: ref.nodeId, version: ref.version, firstLine: ref.firstLine, occCount: ref.occCount };
      group.sites ??= [{ nodeId: group.nodeId, version: group.version!, firstLine: group.firstLine, occCount: group.occCount }];
      group.sites.push(site);
      group.occCount += site.occCount;
      if (group.version !== site.version) group.version = '.';
      if ((site.firstLine ?? Infinity) < (group.firstLine ?? Infinity)) {
        group.nodeId = site.nodeId;
        group.firstLine = site.firstLine;
      }
    }
    const dedupRefs = [...groups.values()];
    // Do not let one pathological generated file make the registry row
    // unwriteable. Keep an explicitly aggregate-only result in that case.
    for (const ref of dedupRefs) {
      if (ref.sites && Buffer.byteLength(JSON.stringify(ref.sites)) > 512 * 1024) {
        delete ref.sites;
        delete ref.version;
      }
    }
    defRows += dedupDefs.length;
    refRows += dedupRefs.length;
    return { path: p, fingerprint: expected.get(p)!, defs: dedupDefs, refs: dedupRefs };
  });
  if (skippedNodeIds > 0) {
    console.warn(`[SpannerCG] Skipped ${skippedNodeIds} SCIP symbol row(s) with invalid/oversized node_id (> 64 bytes).`);
  }

  // Pre-read existing keys for changed+removed (feeds in-group keyed deletes).
  const existing = await store.getExistingSymbolKeys(repoId, [...changed, ...removed]);
  await store.pushFileBundles(repoId, bundles, removed, existing, beforeRequest);

  return {
    filesPushed: changed.length,
    filesRemoved: removed.length,
    defRows,
    refRows,
    unchanged,
    durationMs: Date.now() - tPush,
    ...(skippedNodeIds > 0 ? { skippedNodeIds } : {}),
  };
}
