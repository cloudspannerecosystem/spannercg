/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * spannercg_explore precise/auto mode.
 *
 * A single exact symbol name should return that definition, its callers,
 * impact, and blast radius — without neighboring procedures from the same
 * god-file and without FTS noise from split name fragments. Multi-word and
 * natural-language queries keep the original survey. `mode=full` restores
 * the survey even for a single name.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import {
  parseExploreMode,
  singleSymbolExploreQuery,
  ToolHandler,
} from '../src/mcp/tools';

describe('explore mode helpers', () => {
  it('parses mode and falls back to auto', () => {
    expect(parseExploreMode(undefined)).toBe('auto');
    expect(parseExploreMode('precise')).toBe('precise');
    expect(parseExploreMode('FULL')).toBe('full');
    expect(parseExploreMode('wide')).toBe('auto');
  });

  it('treats one identifier as a precise candidate and rejects surveys', () => {
    expect(singleSymbolExploreQuery('РезультатЗапросаВМассивСтруктур')).toBe('РезультатЗапросаВМассивСтруктур');
    expect(singleSymbolExploreQuery('лксОбщегоНазначения.РезультатЗапросаВМассивСтруктур')).toBe(
      'лксОбщегоНазначения.РезультатЗапросаВМассивСтруктур',
    );
    expect(singleSymbolExploreQuery('how does TargetFn work')).toBeNull();
    expect(singleSymbolExploreQuery('TargetFn NeighborFn')).toBeNull();
    expect(singleSymbolExploreQuery('CommonModules/App/Module.bsl')).toBeNull();
    expect(singleSymbolExploreQuery('session.ts')).toBeNull();
  });
});

describe('spannercg_explore — precise auto mode', () => {
  let testDir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  beforeEach(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-explore-precise-'));
    const src = path.join(testDir, 'src');
    fs.mkdirSync(src, { recursive: true });

    fs.writeFileSync(
      path.join(src, 'god.ts'),
      [
        'export function TargetFn(value: string): string {',
        '  return value.trim();',
        '}',
        '',
        'export function NeighborJsonParse(raw: string): string {',
        '  return "NEIGHBOR_MARKER_" + raw;',
        '}',
        '',
        'export function NeighborHttpReply(code: number): number {',
        '  return code;',
        '}',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(src, 'caller.ts'),
      [
        "import { TargetFn } from './god';",
        'export function CallTarget(value: string): string {',
        '  return TargetFn(value);',
        '}',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(src, 'noise.ts'),
      [
        'export function StructureCatalog(): string {',
        '  return "FTS_NOISE_MARKER";',
        '}',
        '',
      ].join('\n'),
    );

    cg = CodeGraph.initSync(testDir, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
    handler = new ToolHandler(cg);
  });

  afterEach(() => {
    if (cg) cg.destroy();
    if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  async function explore(query: string, mode?: string): Promise<string> {
    const res = await handler.execute('spannercg_explore', mode ? { query, mode } : { query });
    expect(res.isError).toBeFalsy();
    return res.content[0]!.text;
  }

  it('auto mode returns a compact precise answer for one exact name', async () => {
    const text = await explore('TargetFn');
    expect(text).toContain('(precise)');
    expect(text).toContain('TargetFn');
    expect(text).toContain('return value.trim()');
    expect(text).toContain('CallTarget');
    expect(text).toContain('**Blast radius');
    expect(text).not.toContain('NEIGHBOR_MARKER_');
    expect(text).not.toContain('FTS_NOISE_MARKER');
    expect(text).not.toContain('NeighborJsonParse');
  });

  it('mode=full restores the wide survey for the same name', async () => {
    const text = await explore('TargetFn', 'full');
    expect(text).not.toContain('(precise)');
    expect(text).toContain('TargetFn');
  });

  it('a natural-language question stays on the full survey path', async () => {
    const text = await explore('how does TargetFn trim a value');
    expect(text).not.toContain('(precise)');
    expect(text).toContain('TargetFn');
  });

  it('precise answer is smaller than the full survey for the same name', async () => {
    const precise = await explore('TargetFn');
    const full = await explore('TargetFn', 'full');
    expect(precise.length).toBeLessThan(full.length);
  });
});
