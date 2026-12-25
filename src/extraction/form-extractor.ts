/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { Edge, ExtractionResult, Node, UnresolvedReference } from '../types';
import { generateNodeId } from './tree-sitter-helpers';
import { describeForm } from './bsl-path';

/**
 * EDT form extractor for `Form.form`.
 *
 * Emits the form node plus event and command handlers, then links each
 * handler name to the procedure in the sibling `Module.bsl`.
 */
export class FormExtractor {
  private filePath: string;
  private source: string;
  private nodes: Node[] = [];
  private edges: Edge[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];

  constructor(filePath: string, source: string) {
    this.filePath = filePath.replace(/\\/g, '/');
    this.source = source;
  }

  extract(): ExtractionResult {
    const startTime = Date.now();
    const fileNode = this.createFileNode();
    const formName = describeForm(this.filePath);
    const formNode = this.createNode('component', formName, formName, 1, this.lineCount());
    this.edges.push({ source: fileNode.id, target: formNode.id, kind: 'contains' });

    this.extractHandlers(formNode);
    this.extractCommandHandlers(formNode);

    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: [],
      durationMs: Date.now() - startTime,
    };
  }

  private lineCount(): number {
    return this.source.split('\n').length || 1;
  }

  private lineAt(index: number): number {
    return this.source.slice(0, index).split('\n').length;
  }

  private createFileNode(): Node {
    const node: Node = {
      id: `file:${this.filePath}`,
      kind: 'file',
      name: this.filePath.split('/').pop() || this.filePath,
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'form',
      startLine: 1,
      endLine: this.lineCount(),
      startColumn: 0,
      endColumn: 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(node);
    return node;
  }

  private createNode(
    kind: Node['kind'],
    name: string,
    qualifiedName: string,
    startLine: number,
    endLine: number
  ): Node {
    const node: Node = {
      id: generateNodeId(this.filePath, kind, qualifiedName, startLine),
      kind,
      name,
      qualifiedName,
      filePath: this.filePath,
      language: 'form',
      startLine,
      endLine,
      startColumn: 0,
      endColumn: 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(node);
    return node;
  }

  private extractHandlers(formNode: Node): void {
    const re = /<handlers>\s*<event>([^<]+)<\/event>\s*<name>([^<]+)<\/name>\s*<\/handlers>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.source)) !== null) {
      this.addHandler(formNode, m[2]!.trim(), m[1]!.trim(), this.lineAt(m.index));
    }
  }

  private extractCommandHandlers(formNode: Node): void {
    const re = /<handler>\s*<name>([^<]+)<\/name>\s*<\/handler>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.source)) !== null) {
      this.addHandler(formNode, m[1]!.trim(), 'Command', this.lineAt(m.index));
    }
  }

  private addHandler(formNode: Node, handlerName: string, eventName: string, line: number): void {
    if (!handlerName) return;
    const qualified = `${formNode.qualifiedName}::${handlerName}`;
    const node = this.createNode('function', handlerName, qualified, line, line);
    node.signature = eventName;
    this.edges.push({ source: formNode.id, target: node.id, kind: 'contains' });
    this.unresolvedReferences.push({
      fromNodeId: node.id,
      referenceName: qualified,
      referenceKind: 'references',
      line,
      column: 0,
      filePath: this.filePath,
      language: 'form',
    });
  }
}
