/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { Node, NodeKind } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

/** Kinds a documentation snippet can meaningfully point at. */
const MENTIONABLE_KINDS: ReadonlySet<NodeKind> = new Set([
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum', 'type_alias', 'function', 'method', 'component',
]);

/** What an extensionless link (`../guide/setup`, `/guide/`) can name, in order. */
const PAGE_SUFFIXES = ['.md', '.mdx', '/index.md', '/index.mdx', '/README.md'];

/**
 * Files a Markdown link (`/docs/setup.md#install`) may point to, best first.
 * Empty when the reference is an identifier rather than a link.
 */
export function markdownLinkFiles(referenceName: string): string[] {
  if (!referenceName.startsWith('/')) return [];
  const target = referenceName.slice(1).split('#', 1)[0]!;
  return [target, ...PAGE_SUFFIXES.map((suffix) => `${target}${suffix}`.replace(/^\//, ''))];
}

/** Markdown headings are prose: `## Setup` is not a symbol code can refer to. */
export function isMarkdownHeading(node: Node): boolean {
  return node.language === 'markdown' && node.kind !== 'file';
}

/**
 * Resolve a reference emitted by the MarkdownExtractor. Links resolve by exact
 * path (falling back from an unknown anchor to its page), identifiers only to
 * a symbol whose name is unique in the codebase. Neither falls through to the
 * fuzzy strategies: a wrong documentation edge is worse than none.
 */
export function resolveMarkdownRef(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  if (!ref.referenceName.startsWith('/')) {
    const symbols = context.getNodesByName(ref.referenceName).filter((n) => MENTIONABLE_KINDS.has(n.kind));
    if (symbols.length !== 1) return null;
    return { original: ref, targetNodeId: symbols[0]!.id, confidence: 0.8, resolvedBy: 'exact-match' };
  }

  const hash = ref.referenceName.indexOf('#');
  const anchor = hash < 0 ? '' : ref.referenceName.slice(hash + 1);
  for (const filePath of markdownLinkFiles(ref.referenceName)) {
    const file = context.getNodesByQualifiedName(filePath).find((n) => n.kind === 'file');
    if (!file) continue;
    const heading = anchor
      ? context.getNodesByQualifiedName(`${filePath}#${anchor}`).find(isMarkdownHeading)
      : undefined;
    // A page linking to itself without a known heading carries no information.
    if (!heading && filePath === ref.filePath) return null;
    return {
      original: ref,
      targetNodeId: (heading ?? file).id,
      confidence: 0.95,
      resolvedBy: heading ? 'qualified-name' : 'file-path',
    };
  }
  return null;
}
