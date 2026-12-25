/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { Node as SyntaxNode } from 'web-tree-sitter';
import { ExtractionResult, Node, UnresolvedReference } from '../types';
import { getParser } from './grammars';
import { queryTableToMetadata } from './bsl-path';

/** Standalone 1C query files (`.sdbl`). */
export class SdblExtractor {
  private filePath: string;
  private source: string;
  private nodes: Node[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];

  constructor(filePath: string, source: string) {
    this.filePath = filePath.replace(/\\/g, '/');
    this.source = source;
  }

  extract(): ExtractionResult {
    const startTime = Date.now();
    const fileNode: Node = {
      id: `file:${this.filePath}`,
      kind: 'file',
      name: this.filePath.split('/').pop() || this.filePath,
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'sdbl',
      startLine: 1,
      endLine: this.source.split('\n').length || 1,
      startColumn: 0,
      endColumn: 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(fileNode);

    const parser = getParser('sdbl');
    if (parser) {
      const tree = parser.parse(this.source);
      if (tree) this.collect(tree.rootNode, fileNode.id);
    }

    return {
      nodes: this.nodes,
      edges: [],
      unresolvedReferences: this.unresolvedReferences,
      errors: [],
      durationMs: Date.now() - startTime,
    };
  }

  private collect(node: SyntaxNode, fromNodeId: string): void {
    if (node.type === 'dotted_identifier') {
      const ids = node.namedChildren.filter((c) => c.type === 'identifier');
      if (ids.length >= 2) {
        const kind = this.source.substring(ids[0]!.startIndex, ids[0]!.endIndex);
        const name = this.source.substring(ids[1]!.startIndex, ids[1]!.endIndex);
        const mapped = queryTableToMetadata(kind, name);
        if (mapped) {
          this.unresolvedReferences.push({
            fromNodeId,
            referenceName: mapped,
            referenceKind: 'references',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
            filePath: this.filePath,
            language: 'sdbl',
          });
        }
      }
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) this.collect(child, fromNodeId);
    }
  }
}
