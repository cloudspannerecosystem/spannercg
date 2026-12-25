/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { Edge, ExtractionResult, Node, UnresolvedReference } from '../types';
import { generateNodeId } from './tree-sitter-helpers';
import { describeMdoObject, edtRefToMetadata } from './bsl-path';

/**
 * EDT metadata extractor for `.mdo` files.
 *
 * Emits the metadata object, its attributes / dimensions / resources /
 * tabular sections, type references (`CatalogRef.X` → `Catalog.X`), and
 * default form links.
 */
export class MdoExtractor {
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
    const objectName = this.firstTopLevelName();
    if (!objectName) {
      return this.result(startTime);
    }

    const qualified = describeMdoObject(this.filePath, objectName);
    const objectNode = this.createNode('class', objectName, qualified, 1, this.lineCount());
    this.edges.push({ source: fileNode.id, target: objectNode.id, kind: 'contains' });

    const withoutTabular = this.source.replace(
      /<tabularSections\b[^>]*>[\s\S]*?<\/tabularSections>/g,
      ''
    );
    this.extractMembers(objectNode, 'attributes', 'field', withoutTabular);
    this.extractMembers(objectNode, 'dimensions', 'field', withoutTabular);
    this.extractMembers(objectNode, 'resources', 'field', withoutTabular);
    this.extractTabularSections(objectNode);
    this.extractTypeRefs(objectNode.id);
    this.extractFormLinks(objectNode.id, qualified);

    return this.result(startTime);
  }

  private result(startTime: number): ExtractionResult {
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
      language: 'mdo',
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
      language: 'mdo',
      startLine,
      endLine,
      startColumn: 0,
      endColumn: 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(node);
    return node;
  }

  /** Object name is the first `<name>` that is not nested in a member block. */
  private firstTopLevelName(): string | null {
    const stripped = this.source
      .replace(/<producedTypes>[\s\S]*?<\/producedTypes>/g, '')
      .replace(/<standardAttributes>[\s\S]*?<\/standardAttributes>/g, '');
    const m = /<name>([^<]+)<\/name>/.exec(stripped);
    return m?.[1]?.trim() || null;
  }

  private extractMembers(
    parent: Node,
    tag: string,
    kind: Node['kind'],
    source: string = this.source
  ): void {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      const body = m[1] ?? '';
      const name = /<name>([^<]+)<\/name>/.exec(body)?.[1]?.trim();
      if (!name) continue;
      const line = source === this.source ? this.lineAt(m.index) : 1;
      const node = this.createNode(kind, name, `${parent.qualifiedName}.${name}`, line, line);
      this.edges.push({ source: parent.id, target: node.id, kind: 'contains' });
    }
  }

  private extractTabularSections(parent: Node): void {
    const re = /<tabularSections\b[^>]*>([\s\S]*?)<\/tabularSections>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.source)) !== null) {
      const body = m[1] ?? '';
      const name = /<name>([^<]+)<\/name>/.exec(body)?.[1]?.trim();
      if (!name) continue;
      const line = this.lineAt(m.index);
      const section = this.createNode(
        'struct',
        name,
        `${parent.qualifiedName}.${name}`,
        line,
        line
      );
      this.edges.push({ source: parent.id, target: section.id, kind: 'contains' });
      const attrRe = /<attributes\b[^>]*>([\s\S]*?)<\/attributes>/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(body)) !== null) {
        const attrName = /<name>([^<]+)<\/name>/.exec(am[1] ?? '')?.[1]?.trim();
        if (!attrName) continue;
        const attr = this.createNode(
          'field',
          attrName,
          `${section.qualifiedName}.${attrName}`,
          line,
          line
        );
        this.edges.push({ source: section.id, target: attr.id, kind: 'contains' });
      }
    }
  }

  private extractTypeRefs(fromNodeId: string): void {
    const re = /<types>([^<]+)<\/types>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.source)) !== null) {
      const mapped = edtRefToMetadata(m[1] ?? '');
      if (!mapped) continue;
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: mapped,
        referenceKind: 'references',
        line: this.lineAt(m.index),
        column: 0,
        filePath: this.filePath,
        language: 'mdo',
      });
    }
  }

  private extractFormLinks(fromNodeId: string, objectQualified: string): void {
    const re =
      /<(?:defaultObjectForm|defaultListForm|defaultChoiceForm|defaultRecordForm)>([^<]+)<\/(?:defaultObjectForm|defaultListForm|defaultChoiceForm|defaultRecordForm)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.source)) !== null) {
      const formPath = (m[1] ?? '').trim();
      if (!formPath) continue;
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: formPath,
        referenceKind: 'references',
        line: this.lineAt(m.index),
        column: 0,
        filePath: this.filePath,
        language: 'mdo',
      });
    }
    void objectQualified;
  }
}
