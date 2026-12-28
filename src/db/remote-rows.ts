/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */


/**
 * Engine-neutral row mapping shared by the remote graph stores (Spanner and
 * PostgreSQL): row shapes, row -> domain mappers, the indexed-string clamp, the
 * node projection, and the deterministic key helpers. Pure functions only (no
 * I/O, no driver import) — moved verbatim out of spanner-store.ts so both engines
 * map rows identically.
 */

import { createHash } from 'crypto';
import { Node, Edge, NodeKind, EdgeKind, Language, FileRecord, UnresolvedReference } from '../types';
import { splitIdentifierSegments } from '../search/identifier-segments';

/**
 * Spanner caps every index key at 8,192 BYTES (table and secondary index
 * alike), and generated/minified code produces identifiers far past that —
 * observed on intellij-community: a 43,013-byte reference_name landed in
 * idx_unresolved_from_name and killed the entire push. Clamp every indexed
 * string at the row-mapping choke point. Deterministic (pure truncation), so
 * sync and fresh index map to identical remote rows; local SQLite keeps the
 * exact value — only the pathological tail is lost remotely, and no real
 * code identifier is anywhere near the budget.
 */
export function clampIndexedString(s: string, maxBytes = 2000): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = s.slice(0, maxBytes); // UTF-16→UTF-8 is ≥1 byte per code unit, so this only overshoots
  while (Buffer.byteLength(out, 'utf8') > maxBytes) {
    const over = Buffer.byteLength(out, 'utf8') - maxBytes;
    out = out.slice(0, -Math.max(1, Math.ceil(over / 4)));
  }
  // Never end on a lone high surrogate (a slice can split a pair).
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}


/** Row shapes coming back from a remote graph store (snake_case column names). */
export interface RemoteNodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  language: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  docstring: string | null;
  signature: string | null;
  visibility: string | null;
  is_exported: boolean | null;
  is_async: boolean | null;
  is_static: boolean | null;
  is_abstract: boolean | null;
  decorators: string | null;
  type_parameters: string | null;
  return_type: string | null;
  file_seq: number;
  updated_at: number;
}

export interface RemoteEdgeRow {
  source: string;
  target: string;
  kind: string;
  line: number | null;
  col: number | null;
  provenance: string | null;
  metadata: string | null;
}

export interface RemoteFileRow {
  path: string;
  content_hash: string;
  language: string;
  size: number;
  modified_at: number;
  indexed_at: number;
  node_count: number | null;
  errors: string | null;
}

export function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}



export function rowToNode(row: RemoteNodeRow): Node {
  return {
    id: row.id,
    kind: row.kind as NodeKind,
    name: row.name,
    qualifiedName: row.qualified_name,
    filePath: row.file_path,
    language: row.language as Language,
    startLine: row.start_line,
    endLine: row.end_line,
    startColumn: row.start_column,
    endColumn: row.end_column,
    docstring: row.docstring ?? undefined,
    signature: row.signature ?? undefined,
    visibility: row.visibility as Node['visibility'], // null passes through — matches SQLite's mapper
    isExported: row.is_exported === true,
    isAsync: row.is_async === true,
    isStatic: row.is_static === true,
    isAbstract: row.is_abstract === true,
    decorators: row.decorators ? safeJsonParse(row.decorators, undefined) : undefined,
    typeParameters: row.type_parameters ? safeJsonParse(row.type_parameters, undefined) : undefined,
    returnType: row.return_type ?? undefined,
    updatedAt: row.updated_at,
  };
}

export function rowToEdge(row: RemoteEdgeRow): Edge {
  return {
    source: row.source,
    target: row.target,
    kind: row.kind as EdgeKind,
    metadata: row.metadata ? safeJsonParse(row.metadata, undefined) : undefined,
    line: row.line ?? undefined,
    column: row.col ?? undefined,
    provenance: (row.provenance ?? undefined) as Edge['provenance'],
  };
}

export function rowToFileRecord(row: RemoteFileRow): FileRecord {
  return {
    path: row.path,
    contentHash: row.content_hash,
    language: row.language as Language,
    size: row.size,
    modifiedAt: row.modified_at,
    indexedAt: row.indexed_at,
    nodeCount: row.node_count ?? 0,
    errors: row.errors ? safeJsonParse(row.errors, undefined) : undefined,
    scipDocHash: (row as { scip_doc_hash?: string | null }).scip_doc_hash ?? undefined,
    extractorVersion: (row as { extractor_version?: string | null }).extractor_version ?? undefined,
  };
}



/** Every non-generated, non-tokenlist column of `nodes` — explicit because
 *  `SELECT *` would also return the stored generated column `name_lower`
 *  (harmless) but keeping the projection pinned makes row shapes stable. */
export const NODE_COLS =
  'id, kind, name, qualified_name, file_path, language, start_line, end_line, ' +
  'start_column, end_column, docstring, signature, visibility, is_exported, ' +
  'is_async, is_static, is_abstract, decorators, type_parameters, return_type, ' +
  'file_seq, updated_at';



/**
 * Vocab rows for one node — the (segment → name) pairs prose search looks
 * up. Both columns form name_segment_vocab's PRIMARY KEY, so the pair
 * counts toward Spanner's 8,192-byte key cap: the name must go through the
 * SAME clamp nodeToRow applies, or a single pathological identifier kills
 * the entire push (valkey's valkeymodule.h — a macro-collapsed 21,838-byte
 * "function" name — did exactly that). Clamping before splitting keeps
 * every vocab row pointing at the name as remotely stored; segments are
 * ≤32 chars by construction, so the clamped pair sits far inside budget.
 */
export function vocabRowsForNode(node: Pick<Node, 'name' | 'kind'>): Array<{ segment: string; name: string }> {
  if (node.kind === 'file' || node.kind === 'import') return [];
  const name = clampIndexedString(node.name);
  return splitIdentifierSegments(name).map((segment) => ({ segment, name }));
}



export function edgeIdentity(edge: Edge): string {
  return `${edge.source}|${edge.target}|${edge.kind}|${edge.line ?? -1}|${edge.column ?? -1}`;
}



/**
 * Deterministic 36-char UUIDv8-shaped key for an `unresolved_refs` row.
 * Computed over unclamped `(filePath, fromNodeId, referenceName, referenceKind,
 * line, col, dupOrdinal)` so:
 *  1. Replaying a `MutationGroup` or re-pushing an un-receipted file after
 *     a Stage-1 crash hits the exact same PK via `upsert()` (zero
 *     `ALREADY_EXISTS` and zero duplicate rows).
 *  2. Distinct exact-duplicate unresolved refs within the same file bundle
 *     receive monotonically increasing `dupOrdinal` (`0, 1, ...`), keeping
 *     local SQLite and remote Spanner row counts 1:1 without schema changes.
 */
export function deterministicRefId(ref: UnresolvedReference, dupOrdinal = 0): string {
  const d = createHash('sha256')
    .update(ref.filePath ?? '').update('\0')
    .update(ref.fromNodeId).update('\0')
    .update(ref.referenceName).update('\0')
    .update(ref.referenceKind).update('\0')
    .update(String(Math.trunc(ref.line))).update('\0')
    .update(String(Math.trunc(ref.column))).update('\0')
    .update(String(dupOrdinal))
    .digest();
  // Stamp RFC 9562 version 8 (custom deterministic) + variant 10xx bits.
  d[6] = (d[6]! & 0x0f) | 0x80;
  d[8] = (d[8]! & 0x3f) | 0x80;
  const hex = d.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

