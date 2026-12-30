/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import type { ExtractionResult } from '../types';
import { symbolIdentity } from './extraction-version';
import { getAllFrameworkResolvers, getApplicableFrameworks } from '../resolution/frameworks';
import { TreeSitterExtractor } from './tree-sitter';

export interface FunctionCut { start: number; oldEnd: number; end: number }

/** The compiler certifies a top-level callback edit. Keep the full extractor
 * for declarations, cross-body value dependencies and framework passes. */
export function patchCalls(file: string, facts: ExtractionResult, old: string, content: string,
  {start, oldEnd, end}: FunctionCut, frameworks: string[]) {
  if (!symbolIdentity()) return;
  if (frameworks.length && getApplicableFrameworks(getAllFrameworkResolvers()
    .filter(r => frameworks.includes(r.name)), 'typescript').some(r => r.extract)) return;
  const before = old.split('\n'), after = content.split('\n');
  if (start < 1 || start > Math.min(oldEnd,end) || oldEnd > before.length || end > after.length ||
      before.slice(0,start-1).join('\n') !== after.slice(0,start-1).join('\n') ||
      before.slice(oldEnd).join('\n') !== after.slice(end).join('\n') ||
      before.length - oldEnd !== after.length - end) return;
  const prior = before.slice(start-1,oldEnd).join('\n'), next = after.slice(start-1,end).join('\n');
  const body = (s: string) => s.slice(s.indexOf('=>'));
  const inside = (line: number) => line >= start && line <= oldEnd;
  if (facts.edges.some(e => e.kind !== 'contains' || inside(e.line ?? 0))) return;
  for (const n of facts.nodes) {
    if (n.kind !== 'file' && n.startLine <= oldEnd && n.endLine >= start) return;
    if ((n.kind === 'variable' || n.kind === 'constant') &&
        (body(next).includes(n.name) || body(prior).includes(n.name))) return;
  }
  // Evaluate the import and function-as-value gates in the original file scope.
  // Reject even a single gated reference: their deduplication spans statements.
  const refs = facts.unresolvedReferences;
  const at = refs.findIndex(r => inside(r.line));
  if (at < 0) return;
  const original = refs.filter(r => inside(r.line));
  function calls(text: string) {
    const r = new TreeSitterExtractor(file, text, 'typescript').extract(facts);
    if (r.errors.length || r.nodes.length !== 1 || r.edges.length ||
        r.unresolvedReferences.some(v => v.referenceKind !== 'calls')) return;
    for (const ref of r.unresolvedReferences) ref.line += start - 1;
    return r.unresolvedReferences;
  }
  const replacement = calls(next);
  if (!replacement || JSON.stringify(calls(prior)) !== JSON.stringify(original) ||
      original.some((ref,i) => refs[at+i] !== ref)) return;
  const shift = (line: number) => line > oldEnd ? line + end - oldEnd : line;
  const now = Date.now();
  for (const n of facts.nodes) {
    n.startLine = shift(n.startLine);
    n.endLine = n.kind === 'file' ? after.length : shift(n.endLine);
    n.updatedAt = now;
  }
  for (const e of facts.edges) if (e.line) e.line = shift(e.line);
  for (const r of refs) r.line = shift(r.line);
  refs.splice(at,original.length,...replacement);
  // The worker's precomputed hash belongs to the parent blob.
  delete (facts as {contentHash?: string}).contentHash;
  facts.durationMs = 0;
  return {facts, skipped: Buffer.byteLength(content) - Buffer.byteLength(next)};
}
