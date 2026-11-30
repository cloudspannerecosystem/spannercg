/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * census — corpus analysis. Pure classification/advice/report shaping tested in
 * isolation; one integration test over a temp tree exercises scan + the
 * --write config merge (preserving other keys — the corpus-doubling lesson).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { classifyFile, scipAdviceFor, buildReport, renderCensus, majorDir, previewIndexed, type ClassifiedFile, type FileRole } from '../src/census/census';
import { scanForCensus } from '../src/census/census-io';
import { addExcludePatterns, loadExcludePatterns, clearProjectConfigCache } from '../src/project-config';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); clearProjectConfigCache(); });

const noGen = () => false;

describe('census classification', () => {
  it('flags fixture directories (case-insensitive testData), keeps test code IN', () => {
    expect(classifyFile('platform/x/testData/Foo.java', noGen)).toEqual({ role: 'fixture', fixturePattern: '**/testData/' });
    expect(classifyFile('src/__fixtures__/sample.ts', noGen)).toEqual({ role: 'fixture', fixturePattern: '**/__fixtures__/' });
    expect(classifyFile('pkg/fixtures/data.json.ts', noGen)).toEqual({ role: 'fixture', fixturePattern: '**/fixtures/' });
    // Real test CODE is not a fixture — it references production symbols.
    expect(classifyFile('src/foo.test.ts', noGen).role).toBe('test');
    expect(classifyFile('src/FooTest.java', noGen).role).toBe('code');
    expect(classifyFile('src/main.ts', noGen).role).toBe('code');
  });

  it('generated detection takes precedence over plain code', () => {
    expect(classifyFile('api/rpc.pb.ts', (p) => p.endsWith('.pb.ts')).role).toBe('generated');
    // ...but a fixture path still wins over generated (we want to name it for exclusion).
    expect(classifyFile('testData/rpc.pb.ts', (p) => p.endsWith('.pb.ts')).role).toBe('fixture');
  });

  it('scip advice distinguishes compiler-verified from heuristic-only', () => {
    const a = scipAdviceFor(['java', 'kotlin', 'python', 'xml', 'go']);
    expect(a.find((x) => x.language === 'java')!.tool).toBe('scip-java');
    expect(a.find((x) => x.language === 'go')!.tool).toBe('scip-go');
    expect(a.find((x) => x.language === 'xml')!.tool).toBeNull();
    expect(a.find((x) => x.language === 'xml')!.note).toMatch(/heuristic/i);
  });
});

describe('census report', () => {
  it('folds counts, breaks out roles, recommends only un-excluded fixtures, previews indexed dirs', () => {
    const files: ClassifiedFile[] = [
      { language: 'java', role: 'code', dir: 'platform/core', path: 'platform/core/A.java' },
      { language: 'java', role: 'code', dir: 'platform/core', path: 'platform/core/B.java' },
      { language: 'java', role: 'fixture', fixturePattern: '**/testData/', dir: 'platform/testData', path: 'platform/testData/x.java' },
      { language: 'java', role: 'fixture', fixturePattern: '**/testData/', dir: 'platform/testData', path: 'platform/testData/y.java' },
      { language: 'typescript', role: 'test', dir: 'src/app', path: 'src/app/a.test.ts' },
      { language: 'typescript', role: 'generated', dir: 'src/gen', path: 'src/gen/a.pb.ts' },
      { language: 'typescript', role: 'fixture', fixturePattern: '**/fixtures/', dir: 'src/fixtures', path: 'src/fixtures/f.ts' },
    ];
    const r = buildReport({ root: '/r', files, existingExcludes: ['**/fixtures/'] });
    expect(r.totalFiles).toBe(7);
    expect(r.totalCode).toBe(2);
    expect(r.totalFixture).toBe(3);
    expect(r.totalTest).toBe(1);
    expect(r.totalGenerated).toBe(1);
    // java leads (4 files); its breakdown splits code/fixture.
    expect(r.languages[0]).toMatchObject({ language: 'java', files: 4, code: 2, fixture: 2 });
    // testData recommended (2 files); fixtures NOT (already excluded).
    expect(r.recommendedExcludes).toEqual([
      { pattern: '**/testData/', files: 2, reason: expect.any(String) },
    ]);
    // Final peek: 4 indexable (2 code + 1 test + 1 generated; 3 fixtures dropped),
    // and fixture dirs are ABSENT from the to-be-indexed preview.
    expect(r.indexableFiles).toBe(4);
    expect(r.topDirs).toEqual([
      { dir: 'platform/core', files: 2 },
      { dir: 'src/app', files: 1 },
      { dir: 'src/gen', files: 1 },
    ]);
    expect(r.topDirs.some((d) => d.dir.includes('testData') || d.dir.includes('fixtures'))).toBe(false);
    expect(renderCensus(r)).toMatch(/To be indexed — 4 files/);
  });

  it('clean corpus reports no recommendations', () => {
    const r = buildReport({ root: '/r', files: [{ language: 'go', role: 'code', dir: 'cmd', path: 'cmd/main.go' }], existingExcludes: [] });
    expect(r.recommendedExcludes).toEqual([]);
    expect(renderCensus(r)).toMatch(/corpus looks clean/);
  });

  it('majorDir rolls up to two segments', () => {
    expect(majorDir('a/b/c/d.ts')).toBe('a/b');
    expect(majorDir('a/b.ts')).toBe('a');
    expect(majorDir('top.ts')).toBe('(root)');
  });

  it('previewIndexed recomputes the peek per chosen exclude set (the wizard heart)', () => {
    const files: ClassifiedFile[] = [
      { language: 'java', role: 'code', dir: 'src', path: 'src/Main.java' },
      { language: 'java', role: 'fixture', fixturePattern: '**/testData/', dir: 'a/testData', path: 'a/testData/x.java' },
      { language: 'java', role: 'fixture', fixturePattern: '**/testData/', dir: 'a/testData', path: 'a/testData/y.java' },
      { language: 'ts', role: 'fixture', fixturePattern: '**/fixtures/', dir: 'b/fixtures', path: 'b/fixtures/f.ts' },
    ];
    // Exclude nothing → all 4 indexed.
    expect(previewIndexed(files, new Set()).indexableFiles).toBe(4);
    // Exclude both fixture globs → only the 1 code file.
    const both = previewIndexed(files, new Set(['**/testData/', '**/fixtures/']));
    expect(both.indexableFiles).toBe(1);
    expect(both.topDirs).toEqual([{ dir: 'src', files: 1 }]);
    // Exclude only testData → fixtures/ files become indexable and surface.
    const one = previewIndexed(files, new Set(['**/testData/']));
    expect(one.indexableFiles).toBe(2);
    expect(one.topDirs).toEqual([
      { dir: 'b/fixtures', files: 1 },
      { dir: 'src', files: 1 },
    ]);
    // A CUSTOM directory glob (not a fixture) also filters — the new feature.
    const custom = previewIndexed(files, new Set(['src/']));
    expect(custom.indexableFiles).toBe(3); // src/Main.java dropped
    expect(custom.topDirs.some((d) => d.dir === 'src')).toBe(false);
  });
});

describe('census scan + --write integration', () => {
  it('scans a tree, recommends the fixture dir, and --write merges preserving keys', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-census-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'testData'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'main.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'util.ts'), 'export const y = 2;\n');
    fs.writeFileSync(path.join(dir, 'testData', 'Broken.ts'), 'this is (not valid\n');
    // Pre-existing config with an unrelated key that must survive --write.
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ spanner: { instance: 'i', database: 'd' } }));

    const report = await scanForCensus(dir);
    expect(report.totalFiles).toBeGreaterThanOrEqual(3);
    expect(report.recommendedExcludes.map((e) => e.pattern)).toContain('**/testData/');

    // Apply the write and confirm merge preserves the spanner block.
    const added = addExcludePatterns(dir, report.recommendedExcludes.map((e) => e.pattern));
    expect(added).toBe(1);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'spannercg.json'), 'utf8'));
    expect(cfg.spanner).toEqual({ instance: 'i', database: 'd' }); // preserved
    expect(cfg.exclude).toContain('**/testData/');
    clearProjectConfigCache();
    expect(loadExcludePatterns(dir)).toContain('**/testData/');
  });
});
