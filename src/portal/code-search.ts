/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Portal code search — the dashboard's search bar backend.
 *
 * Grep-shaped answers driven by the graph: resolve the typed symbol to its
 * nodes, use the graph (definition files + incoming-edge source files) to
 * decide WHICH stored file bodies to scan, then present real code snippets
 * around each occurrence. The graph narrows the haystack; the stored source
 * (`getFileContents` — exactly the indexed bytes or absent, never stale)
 * provides the lines.
 *
 * Pure assembly over an injected minimal store surface, so the whole module
 * is unit-testable with fakes — the live dashboard hands it a SpannerStore.
 */

import type { Node, Edge, EdgeKind, SearchResult } from '../types';

/** The slice of SpannerStore this module needs (fakeable in tests). */
export interface CodeSearchStore {
  getNodesByName(name: string): Promise<Node[]>;
  getNodesByNamePrefix(prefix: string, limit?: number): Promise<Node[]>;
  searchNodes(query: string, options?: { limit?: number }): Promise<SearchResult[]>;
  getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Promise<Edge[]>;
  getNodesByIds(ids: readonly string[]): Promise<Map<string, Node>>;
  getFileContents(paths: readonly string[]): Promise<Map<string, string>>;
  getTopCallTargets(limit?: number): Promise<Array<{ id: string; count: number }>>;
}

export interface SuggestItem {
  name: string;
  /** Node kinds sharing this name (a name can be both function and field). */
  kinds: string[];
  /** How many nodes carry the name — a rough popularity signal. */
  count: number;
}

export interface SnippetBlock {
  /** 1-based line number of the block's first line. */
  startLine: number;
  lines: string[];
  /** 1-based line numbers (absolute) that contain the symbol. */
  matchLines: number[];
}

export interface FileMatches {
  path: string;
  /** Total occurrences in the file (blocks may show fewer). */
  occurrences: number;
  isDefinition: boolean;
  blocks: SnippetBlock[];
}

export interface CodeSearchResult {
  /** The symbol actually searched (post-resolution). */
  symbol: string;
  /** Set when the typed query resolved to a different symbol name. */
  resolvedFrom?: string;
  kinds: string[];
  definitions: Array<{ path: string; line: number }>;
  files: FileMatches[];
  totalFiles: number;
  totalOccurrences: number;
  /** The page offset these `files` start at (pagination echo). */
  offset: number;
  /** True when candidate files had no stored body to scan. */
  sourceUnavailable: boolean;
}

/** Full-file view for the click-to-open modal. */
export interface FileView {
  path: string;
  /** The stored source, or null when this file has no stored body. */
  content: string | null;
  /** 1-based lines containing the symbol (for tinting + first-hit jump). */
  matchLines: number[];
  truncated: boolean;
}

/** Blocks show 5 lines above and 4 below a match — 10 lines max per block. */
const CONTEXT_BEFORE = 5;
const CONTEXT_AFTER = 4;
const BLOCK_MAX_LINES = CONTEXT_BEFORE + 1 + CONTEXT_AFTER;
const MAX_BLOCKS_PER_FILE = 4;
/** Files per page — "More results" fetches the next slice. */
export const PAGE_SIZE = 10;
/** Viewer cap: past this many characters the modal shows a truncated body. */
const FILE_VIEW_MAX_CHARS = 1_500_000;
/** How many candidate files to load bodies for (graph-ranked superset). */
const MAX_CANDIDATE_FILES = 40;
/** How many of the symbol's nodes to walk incoming edges for. */
const MAX_DEF_NODES = 8;

/** Word-boundary matcher for identifier-shaped symbols; null when the symbol
 *  has non-word characters (then plain substring matching applies). */
function symbolPattern(symbol: string): RegExp | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(symbol)) return null;
  return new RegExp(`\\b${symbol}\\b`);
}

/** 0-based indexes of lines containing the symbol. */
export function findMatchLines(lines: string[], symbol: string): number[] {
  const re = symbolPattern(symbol);
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (re ? re.test(line) : line.includes(symbol)) out.push(i);
  }
  return out;
}

/**
 * Fold match lines into display blocks: each block opens CONTEXT_BEFORE lines
 * above its first match and is hard-capped at BLOCK_MAX_LINES; further matches
 * that fall inside the current block merge into it, anything past the cap
 * starts the next block. At most MAX_BLOCKS_PER_FILE blocks.
 */
export function buildSnippetBlocks(lines: string[], matchIdxs: number[]): SnippetBlock[] {
  const ranges: Array<{ start: number; end: number; matches: number[] }> = [];
  for (const m of matchIdxs) {
    const cur = ranges[ranges.length - 1];
    if (cur && m <= cur.start + BLOCK_MAX_LINES - 1) {
      // Falls inside the current block's capped window — merge into it.
      cur.matches.push(m);
      cur.end = Math.min(lines.length - 1, cur.start + BLOCK_MAX_LINES - 1, Math.max(cur.end, m + CONTEXT_AFTER));
      continue;
    }
    if (ranges.length === MAX_BLOCKS_PER_FILE) break;
    const start = Math.max(0, m - CONTEXT_BEFORE, cur ? cur.end + 1 : 0);
    const end = Math.min(lines.length - 1, start + BLOCK_MAX_LINES - 1, Math.max(m + CONTEXT_AFTER, start));
    ranges.push({ start, end, matches: [m] });
  }
  return ranges.map((r) => ({
    startLine: r.start + 1,
    lines: lines.slice(r.start, r.end + 1),
    matchLines: r.matches.map((m) => m + 1),
  }));
}

/** Autocomplete: exact-prefix hits first, topped up with similarity search. */
export async function suggestSymbols(
  store: CodeSearchStore,
  prefix: string,
  limit = 10,
): Promise<SuggestItem[]> {
  const q = prefix.trim();
  if (!q) return [];
  const byName = new Map<string, { kinds: Set<string>; count: number; prefixHit: boolean }>();
  const fold = (node: Node, prefixHit: boolean) => {
    if (node.kind === 'file' || node.kind === 'import') return;
    const cur = byName.get(node.name) ?? { kinds: new Set<string>(), count: 0, prefixHit };
    cur.kinds.add(node.kind);
    cur.count++;
    cur.prefixHit = cur.prefixHit || prefixHit;
    byName.set(node.name, cur);
  };

  for (const n of await store.getNodesByNamePrefix(q, 30).catch(() => [] as Node[])) fold(n, true);
  if (byName.size < limit) {
    // Similarity top-up (case-insensitive / fuzzy / FTS — searchNodes decides).
    for (const r of await store.searchNodes(q, { limit: 20 }).catch(() => [] as SearchResult[])) fold(r.node, false);
  }

  return [...byName.entries()]
    .sort((a, b) =>
      Number(b[1].prefixHit) - Number(a[1].prefixHit)
      || b[1].count - a[1].count
      || a[0].length - b[0].length
      || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, v]) => ({ name, kinds: [...v.kinds].sort(), count: v.count }));
}

/** The search itself: resolve → gather candidate files from the graph → scan
 *  stored bodies → snippet blocks. Deterministic ordering throughout, so
 *  paging with `offset` is stable across repeated calls for the same query. */
export async function searchSymbol(
  store: CodeSearchStore,
  query: string,
  opts: { offset?: number } = {},
): Promise<CodeSearchResult> {
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const typed = query.trim();
  let symbol = typed;
  let resolvedFrom: string | undefined;
  let nodes = await store.getNodesByName(symbol);
  if (nodes.length === 0) {
    const hits = await store.searchNodes(typed, { limit: 1 }).catch(() => [] as SearchResult[]);
    if (hits.length > 0 && hits[0]!.node.name !== typed) {
      symbol = hits[0]!.node.name;
      resolvedFrom = typed;
      nodes = await store.getNodesByName(symbol);
    }
  }
  const empty: CodeSearchResult = {
    symbol, resolvedFrom, kinds: [], definitions: [], files: [],
    totalFiles: 0, totalOccurrences: 0, offset, sourceUnavailable: false,
  };
  if (nodes.length === 0) return empty;

  const defs = nodes.filter((n) => n.kind !== 'file' && n.kind !== 'import');
  const kinds = [...new Set(defs.map((n) => n.kind))].sort();
  const definitions = defs.slice(0, 10).map((n) => ({ path: n.filePath, line: n.startLine }));
  const defFiles = [...new Set(defs.map((n) => n.filePath))];

  // Usage files: incoming edges land on the symbol's nodes; their source node
  // ids map back to files. (Edges don't carry the source path remotely.)
  const sourceIds = new Set<string>();
  for (const n of defs.slice(0, MAX_DEF_NODES)) {
    for (const e of await store.getIncomingEdges(n.id).catch(() => [] as Edge[])) sourceIds.add(e.source);
  }
  const usageFiles: string[] = [];
  if (sourceIds.size > 0) {
    const srcNodes = await store.getNodesByIds([...sourceIds].slice(0, 400)).catch(() => new Map<string, Node>());
    for (const n of srcNodes.values()) usageFiles.push(n.filePath);
  }

  // Deterministic candidate order (defs sorted, then usages sorted): the
  // membership cap must select the SAME files on every call, or page N+1
  // could disagree with page N about what exists.
  const usageOnly = [...new Set(usageFiles)].filter((p) => !defFiles.includes(p)).sort();
  const candidates = [...defFiles].sort().concat(usageOnly).slice(0, MAX_CANDIDATE_FILES);
  const bodies = await store.getFileContents(candidates);

  const files: FileMatches[] = [];
  let totalOccurrences = 0;
  for (const path of candidates) {
    const body = bodies.get(path);
    if (body == null) continue;
    const lines = body.split('\n');
    const matches = findMatchLines(lines, symbol);
    if (matches.length === 0) continue;
    totalOccurrences += matches.length;
    files.push({
      path,
      occurrences: matches.length,
      isDefinition: defFiles.includes(path),
      blocks: buildSnippetBlocks(lines, matches),
    });
  }

  files.sort((a, b) => Number(b.isDefinition) - Number(a.isDefinition) || b.occurrences - a.occurrences || a.path.localeCompare(b.path));
  return {
    symbol,
    resolvedFrom,
    kinds,
    definitions,
    files: files.slice(offset, offset + PAGE_SIZE),
    totalFiles: files.length,
    totalOccurrences,
    offset,
    sourceUnavailable: files.length === 0 && candidates.length > 0 && bodies.size === 0,
  };
}

// ── Graph tab: reference / call-chain visualization ──────────────────────────

/** One node of the viz — always carries the graph PRIMARY KEY (`id`), which
 *  the client stores and sends back for expansions, so every traversal step
 *  is an exact `edges(target, kind)` index read — never a name lookup. */
export interface GraphNodeInfo {
  id: string;
  name: string;
  qualifiedName: string;
  kind: string;
  filePath: string;
  line: number;
}

export interface CallerInfo extends GraphNodeInfo {
  /** Distinct call sites this caller has into the target. */
  count: number;
}

export interface RefFileInfo {
  path: string;
  /** Reference sites in this file. */
  count: number;
  /** First reference site (1-based) — the viewer jump target. */
  line: number;
  /** Snippet around the first site (null past the eager-snippet cap). */
  snippet: SnippetBlock | null;
}

export interface SymbolGraph {
  mode: 'calls' | 'refs';
  root: GraphNodeInfo;
  /** How many same-name definitions exist (root is the best pick). */
  defCount: number;
  /** calls mode: who calls the root. */
  callers: CallerInfo[];
  /** refs mode: which files reference the root. */
  refFiles: RefFileInfo[];
  /** Root calls itself (self-edge suppressed from `callers`). */
  recursive: boolean;
  truncated: boolean;
}

export interface CallerExpansion {
  id: string;
  callers: CallerInfo[];
  recursive: boolean;
  truncated: boolean;
}

const CALLERS_PER_LEVEL = 25;
const REF_FILES_MAX = 30;
const REF_SNIPPETS_MAX = 20;
/** Function-ish kinds get the call-chain viz; every other kind gets the
 *  which-files-reference-it viz (class, struct, interface, trait, protocol,
 *  enum, type_alias, namespace, component, variable, constant, field, …). */
const CALL_KINDS = new Set(['function', 'method']);
/** Root-pick precedence when one name has several definitions: type-shaped
 *  first (a name that is both a struct and helper functions reads as the
 *  type), then callables, then data. */
const ROOT_KIND_ORDER = [
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum', 'type_alias',
  'component', 'namespace', 'module', 'function', 'method', 'property',
  'field', 'variable', 'constant', 'enum_member', 'route', 'export',
];
const REF_EDGE_KINDS: EdgeKind[] = [
  'references', 'instantiates', 'extends', 'implements', 'type_of', 'returns', 'decorates',
];

function isHeaderPath(p: string): boolean {
  return /\.(h|hh|hpp|hxx)$/i.test(p);
}

function toInfo(n: Node): GraphNodeInfo {
  return { id: n.id, name: n.name, qualifiedName: n.qualifiedName, kind: n.kind, filePath: n.filePath, line: n.startLine };
}

/**
 * Group incoming `calls` edges by caller node — exact-id reads only. Accepts
 * SEVERAL target ids because one name often has several definitions (valkey:
 * its own `src/dict.h` dictReplace AND the vendored libvalkey one) — callers
 * must aggregate across all of them or the graph silently shows a fraction
 * of what search shows. Edges between the targets themselves are skipped
 * (same-name wrappers), and only a true self-call marks `recursive`.
 */
async function callersOf(store: CodeSearchStore, targetIds: string[]): Promise<{ callers: CallerInfo[]; recursive: boolean; truncated: boolean }> {
  const targets = new Set(targetIds);
  const bySource = new Map<string, { count: number; line: number }>();
  let recursive = false;
  for (const tid of targetIds) {
    for (const e of await store.getIncomingEdges(tid, ['calls'])) {
      if (targets.has(e.source)) { if (e.source === tid) recursive = true; continue; }
      const cur = bySource.get(e.source);
      if (cur) cur.count++;
      else bySource.set(e.source, { count: 1, line: e.line ?? 0 });
    }
  }
  const nodes = await store.getNodesByIds([...bySource.keys()]);
  const callers: CallerInfo[] = [];
  for (const [id, agg] of bySource) {
    const n = nodes.get(id);
    if (!n) continue;
    callers.push({ ...toInfo(n), line: agg.line || n.startLine, count: agg.count });
  }
  callers.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { callers: callers.slice(0, CALLERS_PER_LEVEL), recursive, truncated: callers.length > CALLERS_PER_LEVEL };
}

/** Initial graph for a typed symbol: call chain for functions/methods,
 *  referencing-files for everything else. */
export async function buildSymbolGraph(store: CodeSearchStore, query: string): Promise<SymbolGraph | { error: string }> {
  const typed = query.trim();
  let nodes = await store.getNodesByName(typed);
  if (nodes.length === 0) {
    const hits = await store.searchNodes(typed, { limit: 1 }).catch(() => [] as SearchResult[]);
    if (hits.length > 0) nodes = await store.getNodesByName(hits[0]!.node.name);
  }
  const defs = nodes.filter((n) => n.kind !== 'file' && n.kind !== 'import');
  if (defs.length === 0) return { error: `No symbol named "${typed}" in this repo's graph.` };

  defs.sort((a, b) => {
    const ka = ROOT_KIND_ORDER.indexOf(a.kind); const kb = ROOT_KIND_ORDER.indexOf(b.kind);
    return (ka < 0 ? 99 : ka) - (kb < 0 ? 99 : kb)
      || Number(isHeaderPath(a.filePath)) - Number(isHeaderPath(b.filePath))
      || a.filePath.localeCompare(b.filePath);
  });
  const root = defs[0]!;
  const base = {
    root: toInfo(root), defCount: defs.length, callers: [] as CallerInfo[],
    refFiles: [] as RefFileInfo[], recursive: false, truncated: false,
  };

  // Aggregate across every same-name definition (capped) — a name with two
  // implementations (server + vendored copy) must show BOTH sides' usage.
  const defIds = defs.slice(0, MAX_DEF_NODES).map((d) => d.id);
  const defIdSet = new Set(defIds);

  if (CALL_KINDS.has(root.kind)) {
    const { callers, recursive, truncated } = await callersOf(store, defIds);
    return { ...base, mode: 'calls', callers, recursive, truncated };
  }

  // refs mode: group reference-shaped incoming edges by the source's FILE.
  const bySource = new Map<string, number[]>();
  for (const defId of defIds) {
    for (const e of await store.getIncomingEdges(defId, REF_EDGE_KINDS)) {
      if (defIdSet.has(e.source)) continue;
      let lines = bySource.get(e.source);
      if (!lines) { lines = []; bySource.set(e.source, lines); }
      lines.push(e.line ?? 0);
    }
  }
  const srcNodes = await store.getNodesByIds([...bySource.keys()]);
  const byFile = new Map<string, { count: number; line: number }>();
  for (const [id, lines] of bySource) {
    const n = srcNodes.get(id);
    if (!n) continue;
    const cur = byFile.get(n.filePath) ?? { count: 0, line: 0 };
    cur.count += lines.length;
    const first = lines.filter((l) => l > 0).sort((a, b) => a - b)[0] ?? 0;
    if (first > 0 && (cur.line === 0 || first < cur.line)) cur.line = first;
    byFile.set(n.filePath, cur);
  }
  const files = [...byFile.entries()]
    .map(([path, v]) => ({ path, count: v.count, line: v.line, snippet: null as SnippetBlock | null }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  const shown = files.slice(0, REF_FILES_MAX);
  // Eager snippets for the hover preview (top files only).
  const withSnippets = shown.slice(0, REF_SNIPPETS_MAX).filter((f) => f.line > 0);
  const bodies = await store.getFileContents(withSnippets.map((f) => f.path));
  for (const f of withSnippets) {
    const body = bodies.get(f.path);
    if (body == null) continue;
    f.snippet = buildSnippetBlocks(body.split('\n'), [f.line - 1])[0] ?? null;
  }
  return { ...base, mode: 'refs', refFiles: shown, truncated: files.length > shown.length };
}

/** Level-N+1 expansion: callers of an EXACT node id (from a prior response —
 *  the client-held primary key), so no name resolution is ever involved. */
export async function expandCallers(store: CodeSearchStore, nodeId: string): Promise<CallerExpansion | { error: string }> {
  const found = await store.getNodesByIds([nodeId]);
  if (!found.has(nodeId)) return { error: 'That node no longer exists in the graph (re-run the search).' };
  const { callers, recursive, truncated } = await callersOf(store, [nodeId]);
  return { id: nodeId, callers, recursive, truncated };
}

/** A real, popular function from THIS repo for the search placeholder
 *  ("e.g. lookupCommand" beats a hardcoded example from another codebase):
 *  the most-called function/method with an ordinary, short name. */
export async function popularSymbolHint(store: CodeSearchStore): Promise<string | null> {
  const top = await store.getTopCallTargets(20).catch(() => [] as Array<{ id: string; count: number }>);
  if (top.length === 0) return null;
  const nodes = await store.getNodesByIds(top.map((t) => t.id));
  const plausible = (n: Node) =>
    (n.kind === 'function' || n.kind === 'method') && /^[A-Za-z_][A-Za-z0-9_]{2,23}$/.test(n.name);
  const vendored = (p: string) => /(^|\/)(deps|vendor|third[_-]?party|node_modules|external)\//.test(p);
  // Prefer the repo's OWN code for the example — valkey's most-called symbol
  // is a vendored jemalloc helper, which teaches nothing about the repo.
  let fallback: string | null = null;
  for (const t of top) {
    const n = nodes.get(t.id);
    if (!n || !plausible(n)) continue;
    if (!vendored(n.filePath)) return n.name;
    fallback = fallback ?? n.name;
  }
  return fallback;
}

/** Full stored body of one file for the viewer modal, with the symbol's
 *  match lines so the client can tint and jump to the first occurrence. */
export async function getFileForViewer(store: CodeSearchStore, path: string, symbol: string): Promise<FileView> {
  const bodies = await store.getFileContents([path]);
  let content = bodies.get(path) ?? null;
  let truncated = false;
  if (content != null && content.length > FILE_VIEW_MAX_CHARS) {
    content = content.slice(0, FILE_VIEW_MAX_CHARS);
    truncated = true;
  }
  const matchLines = content != null && symbol
    ? findMatchLines(content.split('\n'), symbol).map((i) => i + 1)
    : [];
  return { path, content, matchLines, truncated };
}
