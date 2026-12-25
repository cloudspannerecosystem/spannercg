/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { Node as SyntaxNode } from 'web-tree-sitter';
import {
  Edge,
  ExtractionError,
  ExtractionResult,
  Node,
  UnresolvedReference,
} from '../types';
import { generateNodeId, getChildByField, getNodeText } from './tree-sitter-helpers';
import { getParser } from './grammars';
import { callRefName, describeBslModule, queryTableToMetadata } from './bsl-path';

// JS `\b` is ASCII-only, so it never matches after Cyrillic keywords like ВЫБРАТЬ.
const QUERY_START = /^(ВЫБРАТЬ|SELECT|УНИЧТОЖИТЬ|DROP)(?=\s|$)/i;
const EXTENSION_ANNOTATIONS = new Set([
  'перед',
  'после',
  'вместо',
  'изменениеиконтроль',
  'before',
  'after',
  'around',
  'changeandvalidate',
]);

/**
 * Custom extractor for 1C:Enterprise BSL (`.bsl` / `.os`).
 *
 * Emits a module node named from the EDT/Configurator path, procedures and
 * functions (including `Экспорт`), call references (`Модуль.Метод` →
 * `Модуль::Метод`), extension annotations, `Новый` instantiations, and
 * query-table references found in string literals.
 */
export class BslExtractor {
  private filePath: string;
  private source: string;
  private nodes: Node[] = [];
  private edges: Edge[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];
  private errors: ExtractionError[] = [];

  constructor(filePath: string, source: string) {
    this.filePath = filePath.replace(/\\/g, '/');
    this.source = source;
  }

  extract(): ExtractionResult {
    const startTime = Date.now();
    const fileNode = this.createFileNode();

    const parser = getParser('bsl');
    if (!parser) {
      this.errors.push({
        message: 'BSL grammar is not loaded',
        filePath: this.filePath,
        severity: 'error',
        code: 'grammar_unavailable',
      });
      return this.result(startTime);
    }

    try {
      const tree = parser.parse(this.source);
      if (!tree) throw new Error('Parser returned null tree');
      if (tree.rootNode.hasError) {
        this.errors.push({
          message: 'BSL parse completed with syntax errors; extracted recovered symbols',
          filePath: this.filePath,
          severity: 'warning',
          code: 'parse_error',
        });
      }

      const identity = describeBslModule(this.filePath);
      const moduleNode = this.createNode(
        'module',
        identity.moduleName,
        identity.moduleName,
        1,
        Math.max(1, this.source.split('\n').length),
        { isExported: true }
      );
      this.edges.push({ source: fileNode.id, target: moduleNode.id, kind: 'contains' });

      this.walk(tree.rootNode, moduleNode, identity.aliases);
    } catch (error) {
      this.errors.push({
        message: `BSL extraction error: ${error instanceof Error ? error.message : String(error)}`,
        filePath: this.filePath,
        severity: 'error',
        code: 'parse_error',
      });
    }

    return this.result(startTime);
  }

  private result(startTime: number): ExtractionResult {
    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: this.errors,
      durationMs: Date.now() - startTime,
    };
  }

  private createFileNode(): Node {
    const lines = this.source.split('\n');
    const node: Node = {
      id: `file:${this.filePath}`,
      kind: 'file',
      name: this.filePath.split('/').pop() || this.filePath,
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'bsl',
      startLine: 1,
      endLine: lines.length || 1,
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
    endLine: number,
    extra?: Partial<Node>
  ): Node {
    const node: Node = {
      id: generateNodeId(this.filePath, kind, qualifiedName, startLine),
      kind,
      name,
      qualifiedName,
      filePath: this.filePath,
      language: 'bsl',
      startLine,
      endLine,
      startColumn: 0,
      endColumn: 0,
      updatedAt: Date.now(),
      ...extra,
    };
    this.nodes.push(node);
    return node;
  }

  private walk(node: SyntaxNode, moduleNode: Node, aliases: string[]): void {
    if (node.type === 'procedure_definition' || node.type === 'function_definition') {
      this.extractCallable(node, moduleNode, aliases);
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) this.walk(child, moduleNode, aliases);
    }
  }

  private extractCallable(node: SyntaxNode, moduleNode: Node, aliases: string[]): void {
    const nameNode = getChildByField(node, 'name');
    if (!nameNode) return;
    const name = getNodeText(nameNode, this.source);
    const startLine = node.startPosition.row + 1;
    const endLine = node.endPosition.row + 1;
    const exported = !!getChildByField(node, 'export');
    const params = getChildByField(node, 'parameters');
    const annotations = this.precedingAnnotations(node);
    const qualifiedName = `${moduleNode.name}::${name}`;

    const fn = this.createNode('function', name, qualifiedName, startLine, endLine, {
      signature: params ? getNodeText(params, this.source) : undefined,
      isExported: exported,
      visibility: exported ? 'public' : 'private',
      decorators: annotations.map((a) => a.text),
    });
    this.edges.push({ source: moduleNode.id, target: fn.id, kind: 'contains' });

    for (const alias of aliases) {
      if (alias === moduleNode.name) continue;
      // Extra alias nodes let `Catalogs.X.Method` and `Справочники.X.Method`
      // resolve to the same manager-module procedure.
      const aliasNode = this.createNode(
        'function',
        name,
        `${alias}::${name}`,
        startLine,
        endLine,
        {
          signature: fn.signature,
          isExported: exported,
          visibility: fn.visibility,
          decorators: fn.decorators,
        }
      );
      this.edges.push({ source: moduleNode.id, target: aliasNode.id, kind: 'contains' });
    }

    for (const ann of annotations) {
      if (ann.target) {
        this.unresolvedReferences.push({
          fromNodeId: fn.id,
          referenceName: ann.target,
          referenceKind: 'references',
          line: ann.line,
          column: 0,
          filePath: this.filePath,
          language: 'bsl',
        });
      }
    }

    this.collectFromBody(node, fn.id);
  }

  private precedingAnnotations(node: SyntaxNode): Array<{ text: string; target?: string; line: number }> {
    const out: Array<{ text: string; target?: string; line: number }> = [];
    let sibling = node.previousNamedSibling;
    while (sibling && sibling.type === 'preprocessor') {
      const annotation = sibling.namedChildren.find((c) => c.type === 'annotation');
      if (annotation) {
        const text = getNodeText(sibling, this.source).trim();
        const rawName = getNodeText(annotation, this.source).replace(/^&/, '');
        const stringContent = sibling.namedChildren
          .flatMap((c) => (c.type === 'string' ? c.namedChildren : []))
          .find((c) => c.type === 'string_content');
        const target =
          EXTENSION_ANNOTATIONS.has(rawName.toLowerCase()) && stringContent
            ? getNodeText(stringContent, this.source)
            : undefined;
        out.unshift({ text, target, line: sibling.startPosition.row + 1 });
      }
      sibling = sibling.previousNamedSibling;
    }
    return out;
  }

  private collectFromBody(node: SyntaxNode, fromNodeId: string): void {
    if (node.type === 'call_expression' || node.type === 'method_call') {
      // `Модуль.Метод()` is a call_expression whose child is method_call.
      // Emit the qualified callee once from the outer node.
      const nestedInCall =
        node.type === 'method_call' && node.parent?.type === 'call_expression';
      if (!nestedInCall) {
        const callee = this.calleeName(node);
        if (callee) {
          this.unresolvedReferences.push({
            fromNodeId,
            referenceName: callRefName(callee),
            referenceKind: 'calls',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
            filePath: this.filePath,
            language: 'bsl',
          });
        }
      }
    } else if (node.type === 'new_expression') {
      const typeId = node.namedChildren.find((c) => c.type === 'identifier');
      if (typeId) {
        this.unresolvedReferences.push({
          fromNodeId,
          referenceName: getNodeText(typeId, this.source),
          referenceKind: 'instantiates',
          line: node.startPosition.row + 1,
          column: node.startPosition.column,
          filePath: this.filePath,
          language: 'bsl',
        });
      }
    } else if (node.type === 'string') {
      this.extractQueryRefs(node, fromNodeId);
    }

    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) this.collectFromBody(child, fromNodeId);
    }
  }

  private calleeName(node: SyntaxNode): string | null {
    if (node.type === 'method_call') {
      const name = getChildByField(node, 'name');
      return name ? getNodeText(name, this.source) : null;
    }
    if (node.type === 'call_expression') {
      const parts: string[] = [];
      this.collectAccessParts(node, parts);
      return parts.length ? parts.join('.') : null;
    }
    return null;
  }

  private collectAccessParts(node: SyntaxNode, parts: string[]): void {
    if (node.type === 'identifier' || node.type === 'property') {
      parts.push(getNodeText(node, this.source));
      return;
    }
    if (node.type === 'method_call') {
      const name = getChildByField(node, 'name');
      if (name) parts.push(getNodeText(name, this.source));
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (!child) continue;
      if (child.type === 'arguments') continue;
      this.collectAccessParts(child, parts);
    }
  }

  private extractQueryRefs(stringNode: SyntaxNode, fromNodeId: string): void {
    const text = this.stringLiteralText(stringNode);
    if (!QUERY_START.test(text.trim())) return;

    const tables = this.queryTables(text);
    for (const table of tables) {
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: table,
        referenceKind: 'references',
        line: stringNode.startPosition.row + 1,
        column: stringNode.startPosition.column,
        filePath: this.filePath,
        language: 'bsl',
      });
    }
  }

  private stringLiteralText(stringNode: SyntaxNode): string {
    const chunks: string[] = [];
    for (const child of stringNode.namedChildren) {
      if (child.type === 'string_content') {
        chunks.push(getNodeText(child, this.source).replace(/^\s*\|/, ''));
      }
    }
    return chunks.join('\n');
  }

  private queryTables(queryText: string): string[] {
    const found = new Set<string>();
    const parser = getParser('sdbl');
    if (parser) {
      try {
        const tree = parser.parse(queryText);
        if (tree) this.collectSdblTables(tree.rootNode, queryText, found);
      } catch {
        // Fall through to the regex scan.
      }
    }
    if (found.size === 0) {
      const re =
        /(^|[^A-Za-zА-Яа-яЁё0-9_])(Справочник|Документ|РегистрСведений|РегистрНакопления|РегистрБухгалтерии|РегистрРасчета|ПланВидовХарактеристик|ПланСчетов|ПланВидовРасчета|БизнесПроцесс|Задача|ПланОбмена|Перечисление|Константа|Catalog|Document|InformationRegister|AccumulationRegister|AccountingRegister|CalculationRegister|ChartOfCharacteristicTypes|ChartOfAccounts|ChartOfCalculationTypes|BusinessProcess|Task|ExchangePlan|Enum|Constant)\.([A-Za-zА-Яа-яЁё_][A-Za-zА-Яа-яЁё0-9_]*)/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(queryText)) !== null) {
        const mapped = queryTableToMetadata(m[2]!, m[3]!);
        if (mapped) found.add(mapped);
      }
    }
    return [...found];
  }

  private collectSdblTables(node: SyntaxNode, source: string, found: Set<string>): void {
    if (node.type === 'dotted_identifier') {
      const ids = node.namedChildren.filter((c) => c.type === 'identifier');
      if (ids.length >= 2) {
        const kind = source.substring(ids[0]!.startIndex, ids[0]!.endIndex);
        const name = source.substring(ids[1]!.startIndex, ids[1]!.endIndex);
        const mapped = queryTableToMetadata(kind, name);
        if (mapped) found.add(mapped);
      }
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) this.collectSdblTables(child, source, found);
    }
  }
}
