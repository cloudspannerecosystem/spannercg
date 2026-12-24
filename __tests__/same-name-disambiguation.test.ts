/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Same-named symbols across monorepo apps (#764).
 *
 * A NestJS-style monorepo has one `UserService` (and friends) per app. The
 * graph keeps them as distinct nodes (import + proximity resolution), but the
 * MCP tools used to AGGREGATE them: callers/callees returned one merged list
 * and impact merged both blast radii — the conflation agents warned about.
 *
 * Now: multiple DISTINCT definitions (different file/qualified-name) render
 * one section per definition, and `file` narrows to a single definition.
 * Same-file overloads still merge (that's the overload feature).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { ToolHandler } from '../src/mcp/tools';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';

let tmpDir: string;
let cg: CodeGraph;
let handler: ToolHandler;

const text = async (tool: string, args: Record<string, unknown>): Promise<string> => {
  const res = await handler.execute(tool, args);
  return res.content?.[0]?.text ?? '';
};

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-764-'));
  const mk = async (rel: string, content: string) => {
    const p = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };

  for (const app of ['billing', 'admin']) {
    await mk(
      `apps/${app}/src/users/user.service.ts`,
      [
        "import { UserRepository } from './user.repository';",
        'export class UserService {',
        '  constructor(private readonly repo: UserRepository) {}',
        '  findAll(): string[] {',
        `    return this.repo.load_${app}();`,
        '  }',
        '}',
      ].join('\n')
    );
    await mk(
      `apps/${app}/src/users/user.repository.ts`,
      `export class UserRepository {\n  load_${app}(): string[] { return []; }\n}\n`
    );
    await mk(
      `apps/${app}/src/users/user.controller.ts`,
      [
        "import { UserService } from './user.service';",
        'export class UserController {',
        '  constructor(private readonly users: UserService) {}',
        '  list(): string[] { return this.users.findAll(); }',
        '}',
      ].join('\n')
    );
  }

  cg = CodeGraph.initSync(tmpDir);
  await cg.indexAll();
  handler = new ToolHandler(cg);
}, 120_000);

afterAll(async () => {
  cg?.destroy();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('same-named symbols across apps (#764)', () => {
  it('graph keeps the apps apart: no cross-app edges at all', async () => {
    const billing = new Set(
      (await cg.getNodesByName('findAll')).filter((n) => n.filePath.includes('billing')).map((n) => n.id)
    );
    for (const id of billing) {
      for (const e of (await cg.getIncomingEdges(id))) {
        const src = (await cg.getNode(e.source));
        expect(src?.filePath.includes('admin')).toBe(false);
      }
    }
  });

  it('callers: one section per distinct definition, each with only its own callers', async () => {
    const out = await text('spannercg_callers', { symbol: 'findAll' });
    expect(out).toContain('2 distinct definitions');
    // Section per definition…
    expect(out).toContain('apps/admin/src/users/user.service.ts');
    expect(out).toContain('apps/billing/src/users/user.service.ts');
    // …and the billing section must list the billing controller, not admin's.
    const billingSection = out.slice(out.indexOf('apps/billing/src/users/user.service.ts'));
    // The next definition heading is a line-start bold label (issue #778: ATX `###`
    // headings became `**…**`); billingSection starts mid-heading, so `\n**` finds it.
    const nextDef = billingSection.indexOf('\n**');
    const billingBody = billingSection.slice(0, nextDef > 0 ? nextDef : undefined);
    expect(billingBody).toContain('apps/billing/src/users/user.controller.ts');
    expect(billingBody).not.toContain('apps/admin/src/users/user.controller.ts');
  });

  it('callers: `file` narrows to one definition (flat list, no stale aggregation note)', async () => {
    const out = await text('spannercg_callers', {
      symbol: 'findAll',
      file: 'apps/billing/src/users/user.service.ts',
    });
    expect(out).not.toContain('distinct definitions');
    expect(out).toContain('apps/billing/src/users/user.controller.ts');
    expect(out).not.toContain('apps/admin/');
    expect(out).not.toContain('Aggregated results');
  });

  it('callers: a non-matching `file` falls back to all definitions with a note', async () => {
    const out = await text('spannercg_callers', { symbol: 'findAll', file: 'apps/nonexistent/x.ts' });
    expect(out).toContain('no definition of "findAll" matches file');
    expect(out).toContain('2 distinct definitions');
  });

  it('impact: separate blast radius per definition, never a merged one', async () => {
    const out = await text('spannercg_impact', { symbol: 'UserService' });
    expect(out).toContain('2 distinct definitions');
    // Each section's count covers ONE app (service + ctor + findAll +
    // controller side), not the union of both.
    const counts = [...out.matchAll(/affects (\d+) symbols/g)].map((m) => Number(m[1]));
    expect(counts).toHaveLength(2);
    for (const c of counts) expect(c).toBeLessThanOrEqual(7);
  });

  it('callees: grouped the same way', async () => {
    const out = await text('spannercg_callees', { symbol: 'list' });
    expect(out).toContain('2 distinct definitions');
  });
});

describe('Python `from X import Y` binds to X, not a same-named symbol (#36)', () => {
  // Each case: importer path, import line, call, module that defines the target.
  // Every other listed file is a decoy defining the same function.
  it.each([
    ['bare module', 'gate.py', 'from rules import label', 'label', 'rules.py', ['archive.py']],
    ['relative', 'pkg/gate.py', 'from .rules import label', 'label', 'pkg/rules.py', ['pkg/archive.py']],
    ['absolute package', 'pkg/gate.py', 'from pkg.rules import label', 'label', 'pkg/rules.py', ['pkg/archive.py']],
    ['src layout', 'tests/gate.py', 'from pkg.rules import label', 'label', 'src/pkg/rules.py', ['src/pkg/archive.py']],
    ['package __init__', 'gate.py', 'from pkg import label', 'label', 'pkg/__init__.py', ['archive.py']],
    ['alias', 'gate.py', 'from rules import label as tag', 'tag', 'rules.py', ['archive.py']],
    ['parenthesized', 'gate.py', 'from rules import (\n    other,  # note\n    label,\n)', 'label', 'rules.py', ['archive.py']],
    ['nearest root', 'b/app/gate.py', 'from app.rules import label', 'label', 'b/app/rules.py', ['a/app/rules.py']],
  ])('%s', async (_name, importer, importLine, callee, target, decoys) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-36-'));
    let graph: CodeGraph | undefined;
    try {
      const write = (rel: string, content: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
      };
      for (const f of [target, ...decoys]) write(f, 'class Box:\n    def label(self):\n        return 0\n\ndef label():\n    return 1\n');
      write(importer, `${importLine}\n\ndef render():\n    return ${callee}()\n`);
      graph = await CodeGraph.init(dir, { index: true });

      const nodes = await graph.getNodesByKind('function');
      const label = nodes.find((n) => n.name === 'label' && n.filePath === target)!;
      const render = nodes.find((n) => n.name === 'render')!;
      const file = (await graph.getNodesByKind('file')).find((n) => n.filePath === importer)!;
      const targets = async (id: string, kind: string) =>
        (await graph!.getOutgoingEdges(id)).filter((e) => e.kind === kind).map((e) => e.target);

      expect(await targets(render.id, 'calls')).toEqual([label.id]);
      const imported = await targets(file.id, 'imports');
      expect(imported).toContain(label.id);
      const decoyIds = nodes.filter((n) => n.name === 'label' && n !== label).map((n) => n.id);
      expect(imported.filter((id) => decoyIds.includes(id))).toEqual([]);
    } finally {
      graph?.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['later top-level def', 'from rules import label\n\ndef label():\n    return 2\n', 'gate.py'],
    ['nested def', 'from rules import label\n\ndef outer():\n    def label():\n        return 2\n    return 3\n', 'rules.py'],
    ['except ImportError fallback', 'try:\n    from rules import label\nexcept ImportError:\n    def label():\n        return 2\n', 'rules.py'],
  ])('local shadowing: %s', async (_name, header, target) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-36-'));
    let graph: CodeGraph | undefined;
    try {
      for (const f of ['rules.py', 'archive.py']) fs.writeFileSync(path.join(dir, f), 'def label():\n    return 1\n');
      fs.writeFileSync(path.join(dir, 'gate.py'), `${header}\ndef render():\n    return label()\n`);
      graph = await CodeGraph.init(dir, { index: true });

      const targetFiles = async (id: string, kind: string) => {
        const edges = (await graph!.getOutgoingEdges(id)).filter((e) => e.kind === kind);
        return Promise.all(edges.map(async (e) => (await graph!.getNode(e.target))?.filePath));
      };
      const render = (await graph.getNodesByKind('function')).find((n) => n.name === 'render')!;
      const file = (await graph.getNodesByKind('file')).find((n) => n.filePath === 'gate.py')!;
      expect(await targetFiles(render.id, 'calls')).toEqual([target]);
      expect(await targetFiles(file.id, 'imports')).toEqual(['rules.py']);
    } finally {
      graph?.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
