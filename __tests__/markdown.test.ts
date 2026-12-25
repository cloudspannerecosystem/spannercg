/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Markdown indexing: the extractor's outline and links, their resolution
 * against the graph, and what the MCP tools make of a documentation repo.
 * Opt-in through the `extensions` map of `spannercg.json`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { hydrateScratchFromRemote } from '../src/db/spanner-hydrate';
import { MarkdownExtractor } from '../src/extraction/markdown-extractor';
import { ToolHandler } from '../src/mcp/tools';
import { clearProjectConfigCache } from '../src/project-config';
import type { Node } from '../src/types';

const extract = (source: string, filePath = 'docs/guide/page.md') => new MarkdownExtractor(filePath, source).extract();
const headings = (source: string) => extract(source).nodes.filter((n) => n.kind === 'module');
const refs = (source: string, filePath?: string) => extract(source, filePath).unresolvedReferences.map((r) => r.referenceName);

describe('MarkdownExtractor', () => {
  describe('headings', () => {
    it('nests sections by level and spans each one to the next sibling', () => {
      const result = extract('# Guide\n\nIntro.\n\n## Install\n\nSteps.\n\n### Linux\n\napt\n\n## Usage\n\nRun it.\n');
      expect(result.errors).toEqual([]);
      const byName = new Map(result.nodes.map((n) => [n.name, n]));
      const parentOf = (name: string) => {
        const edge = result.edges.find((e) => e.target === byName.get(name)!.id && e.kind === 'contains');
        return result.nodes.find((n) => n.id === edge?.source)?.name;
      };
      expect(['Guide', 'Install', 'Linux', 'Usage'].map(parentOf)).toEqual(['page.md', 'Guide', 'Install', 'Guide']);
      const span = (name: string) => [byName.get(name)!.startLine, byName.get(name)!.endLine];
      expect(span('Guide')).toEqual([1, 15]);
      expect(span('Install')).toEqual([5, 11]);
      expect(span('Linux')).toEqual([9, 11]);
      expect(byName.get('Linux')!.signature).toBe('### Linux');
      expect(byName.get('page.md')!.kind).toBe('file');
    });

    it('copes with skipped and decreasing levels', () => {
      const result = extract('### Deep\n# Top\n### Skipped\n## Middle\n');
      const names = new Map(result.nodes.map((n) => [n.id, n.name]));
      expect(result.edges.map((e) => `${names.get(e.source)}>${names.get(e.target)}`)).toEqual([
        'page.md>Deep', 'page.md>Top', 'Top>Skipped', 'Top>Middle',
      ]);
    });

    it('reads ATX closing hashes, setext underlines and CRLF', () => {
      expect(headings('# One #\r\n\r\nTwo\r\n===\r\n\r\nThree\r\n---\r\n#NotAHeading\r\n').map((n) => [n.name, n.signature, n.startLine]))
        .toEqual([['One', '# One', 1], ['Two', '# Two', 3], ['Three', '## Three', 6]]);
    });

    it('does not mistake rules, lists, tables, fences or comments for headings', () => {
      const source = [
        'text', '', '---', '- item', '---', '| a |', '---', '```sh', '# comment', '```', '~~~', '# no', '```', '~~~',
        '> ```', '> # quoted', '', '<!-- # no', '# hidden', '-->', '    # indented', '# Real',
      ].join('\n');
      expect(headings(source).map((n) => n.name)).toEqual(['Real']);
    });

    it('strips inline markup from names and builds GitHub anchors', () => {
      const nodes = headings([
        '# The `get_user<T>()` **call**', '## [Linked](x.md) _title_', '## Déjà vu: C & D', '## Example', '## Example', '## Custom {#my-id}',
      ].join('\n'));
      expect(nodes.map((n) => [n.name, n.qualifiedName.split('#')[1]])).toEqual([
        ['The get_user<T>() call', 'the-get_usert-call'],
        ['Linked title', 'linked-title'],
        ['Déjà vu: C & D', 'déjà-vu-c--d'],
        ['Example', 'example'],
        ['Example', 'example-1'],
        ['Custom', 'my-id'],
      ]);
      expect(new Set(nodes.map((n) => n.id)).size).toBe(nodes.length);
    });

    it('skips front matter, keeping only its title', () => {
      const result = extract('---\ntitle: "Getting started"\napi_key: hunter2\n---\n# Hello\n');
      expect(result.nodes.map((n) => [n.name, n.docstring])).toEqual([['page.md', 'Getting started'], ['Hello', undefined]]);
      expect(JSON.stringify(result)).not.toContain('hunter2');
      expect(extract('+++\ntitle = "Hugo"\n+++\n').nodes[0]!.docstring).toBe('Hugo');
    });

    it('handles empty and heading-less files', () => {
      expect(extract('').nodes.map((n) => n.kind)).toEqual(['file']);
      expect(extract('just text').nodes.map((n) => n.kind)).toEqual(['file']);
    });
  });

  describe('links', () => {
    it('normalizes relative, root-relative and anchor links to repository paths', () => {
      expect(refs('[a](other.md) [b](../api/ref.md#Get%20it) [c](/README.md?x=1) [d](#here) [e](<my page.md> "t") [f](./sub/)'))
        .toEqual(['/docs/guide/other.md', '/docs/api/ref.md#Get it', '/README.md', '/docs/guide/page.md#here', '/docs/guide/my page.md', '/docs/guide/sub']);
    });

    it('ignores external links, assets, code and paths outside the repository', () => {
      expect(refs('[a](https://example.com/x.md) [b](mailto:a@example.com) [c](//cdn/x.md) ![d](img.png) [e](../../../x.md) `[f](f.md)` <!-- [g](g.md) -->\n```\n[h](h.md)\n```\n'))
        .toEqual([]);
    });

    it('follows reference links, HTML anchors, badges and links to source files', () => {
      expect(refs('[Text][ref] [ref] [ref][] [nope]\n[![badge](b.png)](ci.md)\n<a href="old.md">old</a> [src](../../src/app.ts#L3)\n\n[REF]: target.md "Title"\n').sort())
        .toEqual(['/docs/guide/ci.md', '/docs/guide/old.md', '/docs/guide/target.md', '/docs/guide/target.md', '/docs/guide/target.md', '/src/app.ts#L3']);
    });

    it('attributes a link to its innermost section', () => {
      const result = extract('# A\n## B\n[x](x.md)\n');
      const from = result.nodes.find((n) => n.id === result.unresolvedReferences[0]!.fromNodeId);
      expect(from?.name).toBe('B');
      expect(result.unresolvedReferences[0]).toMatchObject({ referenceKind: 'references', line: 3 });
    });
  });

  it('collects compound identifiers from programming-language fences only', () => {
    expect(refs('```ts\nconst u = fetchUser(id); print(u); fetchUser(2);\n```\n```bash\nrun_things\n```\n```\nplainFence()\n```\n> ```python\n> load_config()\n> ```\n'))
      .toEqual(['fetchUser', 'load_config']);
  });

  it('stays linear on pathological lines', () => {
    const started = Date.now();
    for (const unit of ['[', '](', '`', '<a ', '_', '<!--', '![](']) extract(`${unit.repeat(9_999 / unit.length)}\n`.repeat(20));
    extract('['.repeat(1_000_000));
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('Markdown indexing', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  const write = (rel: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  const enable = () => write('spannercg.json', JSON.stringify({ extensions: { '.md': 'markdown', '.mdx': 'markdown' } }));
  const index = async () => {
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    return cg;
  };
  /** Every non-structural edge as `file:source -kind-> qualified target`. */
  const links = (): string[] =>
    (cg as any).db.db
      .prepare(
        `SELECT s.file_path || ':' || s.name || ' -' || e.kind || '-> ' || t.qualified_name AS link
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE e.kind != 'contains' ORDER BY link`
      )
      .all()
      .map((r: { link: string }) => r.link);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-markdown-'));
    clearProjectConfigCache();
  });
  afterEach(() => {
    cg?.close();
    cg = undefined;
    clearProjectConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is opt-in: Markdown stays out of the index by default', async () => {
    write('README.md', '# Hello\n');
    write('src/app.ts', 'export const x = 1;\n');
    await index();
    expect((await cg!.getFiles()).map((f) => f.path)).toEqual(['src/app.ts']);
  });

  it('resolves links to pages, headings and source files', async () => {
    enable();
    write('README.md', '# Home\n[guide](docs/guide) [setup](docs/setup.md#on-linux) [gone](docs/setup.md#gone) [missing](nope.md) [self](#nope)\n');
    write('docs/setup.md', '# Setup\n## On Linux\n[code](../src/app.ts) [up](#setup)\n');
    write('docs/guide/index.mdx', '# Guide\n');
    write('src/app.ts', 'export function boot() {}\n');
    await index();
    expect(links()).toEqual([
      'README.md:Home -references-> docs/guide/index.mdx',
      'README.md:Home -references-> docs/setup.md',
      'README.md:Home -references-> docs/setup.md#on-linux',
      'docs/setup.md:On Linux -references-> docs/setup.md#setup',
      'docs/setup.md:On Linux -references-> src/app.ts',
    ]);
  });

  it('links snippets to uniquely named symbols and never links code to headings', async () => {
    enable();
    write('docs/api.md', '# fetchUser\n```ts\nfetchUser(1); dupName(); unknownThing();\n```\n# setup\n');
    write('src/a.ts', 'export function fetchUser(id: number) { return id; }\nexport function dupName() {}\n');
    write('src/b.ts', 'export function dupName() { setup(); }\n');
    await index();
    expect(links()).toEqual(['docs/api.md:fetchUser -references-> fetchUser']);
  });

  it('keeps links on the right repeated heading when the target page changes', async () => {
    enable();
    write('a.md', '# A\n[x](b.md#example)\n');
    write('b.md', '# One\n## Example\n# Two\n## Example\n');
    await index();
    expect(links()).toEqual(['a.md:A -references-> b.md#example']);
    write('b.md', 'Intro, moved down.\n\n# One\n## Example\n# Two\n## Example\n');
    await cg!.sync();
    expect(links()).toEqual(['a.md:A -references-> b.md#example']);
  });

  it('serves pages, headings and links through the MCP tools', async () => {
    enable();
    write('docs/billing.md', '---\ntitle: Invoices and payments\n---\n# Billing overview\n\nSee [refunds](refunds.md#refund-window).\n');
    write('docs/refunds.md', '# Refund policy\n\nIntro.\n\n## Refund window\n\nThirty days after purchase.\n');
    const tools = new ToolHandler(await index());
    const call = async (tool: string, args: Record<string, unknown>) => (await tools.execute(tool, args)).content[0]!.text as string;

    expect(await call('spannercg_search', { query: 'Refund window' })).toContain('docs/refunds.md:5');
    expect(await call('spannercg_search', { query: 'invoices' })).toContain('docs/billing.md');
    expect(await call('spannercg_files', {})).toContain('refunds.md');
    expect(await call('spannercg_node', { symbol: 'Refund window', includeCode: true })).toContain('Thirty days after purchase.');
    const explored = await call('spannercg_explore', { query: 'Refund window' });
    expect(explored).toContain('Thirty days after purchase.');
    expect(explored).toContain('Billing overview');
  });

  it('hydrates linked pages for a stateless sync', async () => {
    enable();
    write('a.md', '# A\n[b](docs/b#top)\n');
    cg = await CodeGraph.init(dir, { silent: true });
    const pulled: string[] = [];
    const none = { rows: 0, firstRowMs: 0, procMs: 0 };
    const store = {
      getAllFiles: async () => [],
      streamNodesByNames: async () => none,
      streamVerifiedOverridesBySourceIds: async () => none,
      getFailedRefsByTails: async () => [],
      streamNodesByIds: async () => none,
      streamNodesByFilePaths: async (paths: string[], _sink: (nodes: Node[]) => void) => {
        pulled.push(...paths);
        return none;
      },
    };
    await hydrateScratchFromRemote({ queries: (cg as any).queries, store: store as never, projectRoot: dir });
    expect(pulled).toContain('docs/b.md');
  });
});
