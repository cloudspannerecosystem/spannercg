/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import * as path from 'path';
import { Node, Edge, ExtractionResult, ExtractionError, UnresolvedReference, LANGUAGES } from '../types';
import { generateNodeId } from './tree-sitter-helpers';
import { detectLanguage, isFileLevelOnlyLanguage, isSourceFile } from './grammars';

/** Lines longer than this are data (inlined images, minified HTML), not prose. */
const MAX_LINE_LENGTH = 10_000;

const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`{,]*)/;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
/** Lines that cannot be the text of a setext heading (list, quote, table, HTML, indented code). */
const NOT_PARAGRAPH = /^(?: {4}|\t| {0,3}(?:[-*+>|<]|\d+[.)]\s))/;
const CODE_SPAN = /(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)/g;
const LINK_DEFINITION = /^ {0,3}\[([^\]^[][^\][]*)\]:\s*(?:<([^<>]*)>|(\S+))/;
/** The `](destination` half of an inline link, so nested `[![badge](a)](b)` needs no bracket matching. */
const INLINE_LINK = /\]\(\s*(?:<([^<>]*)>|([^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*))/g;
const HTML_LINK = /<a\s[^<>]*?href=["']([^"'<>]+)["']/gi;
/** `[text][label]`, `[label][]` and `[label]`. */
const REFERENCE_LINK = /\[([^\][]+)\](?:\[([^\][]*)\]|(?![[(:]))/g;
/** A heading's explicit id: `## Title {#custom-id}`. */
const EXPLICIT_ID = /\s*\{#([\w.:-]+)\}\s*$/;
/**
 * Compound identifiers only (camelCase, PascalCase with an inner capital,
 * snake_case): a single dictionary word in a snippet (`open`, `print`) says
 * nothing about THIS codebase.
 */
const COMPOUND_IDENTIFIER = /(?<![\w$])(?:[A-Za-z]\w*(?:[a-z0-9][A-Z]|_[A-Za-z0-9])\w*)(?![\w$])/g;

interface Section {
  id: string;
  level: number;
  node: Node | null;
}

/**
 * MarkdownExtractor - Extracts the outline and links of a Markdown/MDX page
 *
 * - The page is a `file` node; its front matter title, if any, is the docstring
 * - Each heading is a `module` node spanning its section, nested by level
 *   through `contains`; the qualified name is `<path>#<anchor>`
 * - Links to other files or headings, and compound identifiers inside fenced
 *   blocks tagged with a programming language, are unresolved `references`
 *   (see resolution/markdown-refs.ts)
 */
export class MarkdownExtractor {
  private filePath: string;
  private lines: string[];
  private nodes: Node[] = [];
  private edges: Edge[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];
  private errors: ExtractionError[] = [];
  /** Innermost open section last; the file itself is the level-0 root. */
  private sections: Section[] = [];
  private usedAnchors = new Set<string>();
  private seenIdentifiers = new Set<string>();

  constructor(filePath: string, source: string) {
    this.filePath = filePath;
    this.lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  }

  extract(): ExtractionResult {
    const startTime = Date.now();

    try {
      const fileNode = this.createFileNode();
      this.sections.push({ id: fileNode.id, level: 0, node: null });
      this.parseBody(this.parseFrontMatter(fileNode));
      this.closeSections(1, this.lines.length);
    } catch (error) {
      this.errors.push({
        message: `Markdown extraction error: ${error instanceof Error ? error.message : String(error)}`,
        severity: 'error',
        code: 'parse_error',
      });
    }

    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: this.errors,
      durationMs: Date.now() - startTime,
    };
  }

  private createFileNode(): Node {
    const fileNode: Node = {
      id: generateNodeId(this.filePath, 'file', this.filePath, 1),
      kind: 'file',
      name: this.filePath.split('/').pop() || this.filePath,
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'markdown',
      startLine: 1,
      endLine: this.lines.length,
      startColumn: 0,
      endColumn: this.lines[this.lines.length - 1]?.length || 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(fileNode);
    return fileNode;
  }

  /** Skip YAML (`---`) or TOML (`+++`) front matter; returns the first body line index. */
  private parseFrontMatter(fileNode: Node): number {
    const delimiter = this.lines[0]?.trimEnd();
    if (delimiter !== '---' && delimiter !== '+++') return 0;
    const end = this.lines.findIndex((line, i) => i > 0 && line.trimEnd() === delimiter);
    if (end < 0) return 0;
    // Only the title is kept: other keys may hold values nobody meant to index.
    for (let i = 1; i < end; i++) {
      const title = this.lines[i]!.match(/^title\s*[:=]\s*(.+)$/)?.[1]?.trim();
      if (title) {
        fileNode.docstring = title.replace(/^(["'])(.*)\1$/, '$2');
        break;
      }
    }
    return end + 1;
  }

  private parseBody(firstLine: number): void {
    let fence: { marker: string; quoted: boolean; isCode: boolean } | null = null;
    let inComment = false;
    /** Open paragraph lines: the text of a setext heading if an underline follows. */
    let paragraph: string[] = [];
    const definitions = new Map<string, string>();
    const usages: Array<{ label: string; fromNodeId: string; line: number; column: number }> = [];

    for (let i = firstLine; i < this.lines.length; i++) {
      const line = this.lines[i]!;
      const lineNumber = i + 1;
      if (line.length > MAX_LINE_LENGTH) {
        paragraph = [];
        continue;
      }
      const unquoted = line.replace(/^(?:\s{0,3}>\s?)+/, '');
      const isQuoted = unquoted !== line;

      // A quoted fence also ends with its quote.
      if (fence?.quoted && !isQuoted) fence = null;
      if (fence) {
        const text = fence.quoted ? unquoted : line;
        const closing = text.trim();
        if (closing.length >= fence.marker.length && closing === fence.marker[0]!.repeat(closing.length)) {
          fence = null;
        } else if (fence.isCode) {
          this.extractIdentifiers(text, lineNumber);
        }
        continue;
      }
      const opening = inComment ? null : unquoted.match(FENCE);
      // A backtick fence's info string has no backticks (else it is a code span).
      if (opening && !(opening[1]![0] === '`' && unquoted.trim().slice(opening[1]!.length).includes('`'))) {
        fence = { marker: opening[1]!, quoted: isQuoted, isCode: isCodeFence(opening[2]!) };
        paragraph = [];
        continue;
      }

      // `prose` is the line without code spans, `text` keeps them; both have
      // comments blanked out, and columns are preserved.
      let prose = line.replace(CODE_SPAN, (span) => ' '.repeat(span.length));
      let text = line;
      for (let from = 0; ; ) {
        const start = inComment ? 0 : prose.indexOf('<!--', from);
        if (start < 0) break;
        const close = prose.indexOf('-->', start);
        const end = close < 0 ? prose.length : close + 3;
        const blank = ' '.repeat(end - start);
        prose = prose.slice(0, start) + blank + prose.slice(end);
        text = text.slice(0, start) + blank + text.slice(end);
        inComment = close < 0;
        if (inComment) break;
        from = end;
      }

      const atx = text.match(ATX_HEADING);
      const setext = paragraph.length > 0 ? text.match(SETEXT_UNDERLINE) : null;
      if (atx) {
        this.openSection(atx[1]!.length, (atx[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, ''), lineNumber);
        paragraph = [];
      } else if (setext) {
        this.openSection(setext[1]![0] === '=' ? 1 : 2, paragraph.join(' '), lineNumber - paragraph.length);
        paragraph = [];
        continue;
      } else if (text.trim() === '' || (paragraph.length === 0 && NOT_PARAGRAPH.test(text))) {
        paragraph = [];
      } else if (NOT_PARAGRAPH.test(text) && !/^\s{4}/.test(text)) {
        paragraph = []; // a list, quote or table interrupts the paragraph
      } else {
        paragraph.push(text.trim());
      }

      const definition = prose.match(LINK_DEFINITION);
      if (definition) {
        const label = normalizeLabel(definition[1]!);
        if (!definitions.has(label)) definitions.set(label, definition[2] ?? definition[3]!);
        paragraph = [];
        continue;
      }
      const fromNodeId = this.sections[this.sections.length - 1]!.id;
      for (const m of prose.matchAll(INLINE_LINK)) {
        this.addLink(m[1] ?? m[2]!, fromNodeId, lineNumber, m.index);
      }
      for (const m of prose.matchAll(HTML_LINK)) {
        this.addLink(m[1]!, fromNodeId, lineNumber, m.index);
      }
      for (const m of prose.matchAll(REFERENCE_LINK)) {
        usages.push({ label: normalizeLabel(m[2] || m[1]!), fromNodeId, line: lineNumber, column: m.index });
      }
    }

    // Definitions usually come last, so reference links are matched up at the end.
    for (const usage of usages) {
      const destination = definitions.get(usage.label);
      if (destination) this.addLink(destination, usage.fromNodeId, usage.line, usage.column);
    }
  }

  private openSection(level: number, rawTitle: string, line: number): void {
    const explicitId = rawTitle.match(EXPLICIT_ID)?.[1];
    const title = plainText(rawTitle.replace(EXPLICIT_ID, ''));
    this.closeSections(level, line - 1);
    if (!title) return;

    const base = explicitId ?? slugify(title);
    let anchor = base;
    for (let n = 1; this.usedAnchors.has(anchor); n++) anchor = `${base}-${n}`;
    this.usedAnchors.add(anchor);

    const node: Node = {
      id: generateNodeId(this.filePath, 'module', title, line),
      kind: 'module',
      name: title,
      qualifiedName: `${this.filePath}#${anchor}`,
      filePath: this.filePath,
      language: 'markdown',
      startLine: line,
      endLine: line, // extended by closeSections
      startColumn: 0,
      endColumn: this.lines[line - 1]!.length,
      signature: `${'#'.repeat(level)} ${title}`,
      updatedAt: Date.now(),
    };
    this.nodes.push(node);
    this.edges.push({ source: this.sections[this.sections.length - 1]!.id, target: node.id, kind: 'contains' });
    this.sections.push({ id: node.id, level, node });
    this.seenIdentifiers.clear();
  }

  /** End every open section at `level` or deeper on `endLine`, ignoring trailing blank lines. */
  private closeSections(level: number, endLine: number): void {
    while (this.sections[this.sections.length - 1]!.level >= level) {
      const node = this.sections.pop()!.node!;
      let end = endLine;
      while (end > node.startLine && this.lines[end - 1]!.trim() === '') end--;
      node.endLine = end;
      node.endColumn = this.lines[end - 1]!.length;
    }
  }

  /**
   * Record a link as `/<path from the repository root>[#anchor]`. The leading
   * slash is what tells a link from an identifier at resolution time.
   */
  private addLink(destination: string, fromNodeId: string, line: number, column: number): void {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(destination)) return; // external
    const hash = destination.indexOf('#');
    const rawPath = (hash < 0 ? destination : destination.slice(0, hash)).replace(/\?.*$/, '');
    const anchor = hash < 0 ? '' : decode(destination.slice(hash + 1));
    if (!rawPath && !anchor) return;

    let target = this.filePath;
    if (rawPath) {
      const decoded = decode(rawPath);
      target = path.posix.normalize(
        decoded.startsWith('/') ? decoded.slice(1) || '.' : path.posix.join(path.posix.dirname(this.filePath), decoded)
      ).replace(/\/$/, '');
      if (target === '..' || target.startsWith('../')) return; // outside the repository
      if (target === '.') target = '';
      // Images, PDFs and other assets are never indexed.
      const ownExtension = path.posix.extname(this.filePath).toLowerCase();
      const extension = path.posix.extname(target);
      if (
        extension &&
        !isSourceFile(target, { '.md': 'markdown', '.mdx': 'markdown', [ownExtension]: 'markdown' }) &&
        /^\.[a-z]\w*$/i.test(extension)
      ) return;
    }
    this.unresolvedReferences.push({
      fromNodeId,
      referenceName: `/${target}${anchor ? `#${anchor}` : ''}`,
      referenceKind: 'references',
      line,
      column,
    });
  }

  /** Reference each compound identifier of a code line, once per section. */
  private extractIdentifiers(text: string, line: number): void {
    for (const m of text.matchAll(COMPOUND_IDENTIFIER)) {
      if (this.seenIdentifiers.has(m[0])) continue;
      this.seenIdentifiers.add(m[0]);
      this.unresolvedReferences.push({
        fromNodeId: this.sections[this.sections.length - 1]!.id,
        referenceName: m[0],
        referenceKind: 'references',
        line,
        column: m.index,
      });
    }
  }
}

/** Whether a fence's info string (`python`, `ts`, `c++`) names a programming language. */
function isCodeFence(info: string): boolean {
  const tag = info.toLowerCase();
  if (!tag) return false;
  const language = LANGUAGES.find((l) => l === tag) ?? detectLanguage(`snippet.${tag}`);
  return language !== 'unknown' && language !== 'markdown' && language !== 'xml' && !isFileLevelOnlyLanguage(language);
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Heading text without inline markup; code spans keep their content verbatim. */
function plainText(raw: string): string {
  return raw
    .split(/(`+[^`]*`+)/)
    .map((part, i) =>
      i % 2 === 1
        ? part.replace(/^`+|`+$/g, '')
        : part
            .replace(/!?\[([^\][]*)\]\([^()]*\)/g, '$1')
            .replace(/<\/?[a-z][^<>]*>/gi, '')
            .replace(/(?<!\\)\*+|(?<![\w\\])_+(?=\S)|(?<=[^\s\\])_+(?!\w)/g, '')
            .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    )
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/** GitHub's heading anchor: lowercase, punctuation dropped, spaces to hyphens. */
function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}
