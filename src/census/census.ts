/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg census` — the look-before-you-index command (CUJ P2).
 *
 * Read-only, no cloud: it scans the repo, groups files by language,
 * distinguishes real code from test FIXTURES and generated files, recommends
 * excludes, and gives per-language SCIP advice framed by accuracy. It exists to
 * make the corpus-scoping decision explicit at onboarding — the failure it
 * prevents is a fixture forest silently inflating the corpus and poisoning name
 * resolution (the IntelliJ testData incident).
 *
 * This file is the PURE core (classification + advice + report shaping);
 * scanning I/O and the config write live in the command wiring so the judgment
 * is unit-testable without a filesystem.
 */

import ignore from 'ignore';
import type { Language } from '../types';

/** High-confidence test-FIXTURE directories — snippet/data trees, often
 *  deliberately broken, that should stay OUT of the graph. Excluding these is
 *  recommended. NOTE: actual test *code* (`*.test.ts`, `FooTest.java`) is NOT
 *  here — tests reference real symbols ("who tests X"), so they belong in. */
export const FIXTURE_DIR_SEGMENTS: Array<{ seg: string; pattern: string; caseInsensitive?: boolean }> = [
  { seg: 'testdata', pattern: '**/testData/', caseInsensitive: true },
  { seg: '__fixtures__', pattern: '**/__fixtures__/' },
  { seg: '__snapshots__', pattern: '**/__snapshots__/' },
  { seg: '__mocks__', pattern: '**/__mocks__/' },
  { seg: 'fixtures', pattern: '**/fixtures/' },
  { seg: 'testfixtures', pattern: '**/testFixtures/', caseInsensitive: true },
];

/** A file's role in the corpus. */
export type FileRole = 'code' | 'fixture' | 'generated' | 'test';

const TEST_FILE_RE = /\.(test|spec)\.[a-z0-9]+$/i;

/** Classify one repo-relative path. `generatedFn` is injected (the shared
 *  isGeneratedFile) so this stays pure and testable. Precedence: fixture dir >
 *  generated > test-file > code — a fixture under a generated dir is still a
 *  fixture we want to name for exclusion. */
export function classifyFile(
  relPath: string,
  generatedFn: (p: string) => boolean
): { role: FileRole; fixturePattern?: string } {
  const segs = relPath.replace(/\\/g, '/').split('/');
  const lowerSegs = segs.map((s) => s.toLowerCase());
  for (const f of FIXTURE_DIR_SEGMENTS) {
    const hit = f.caseInsensitive
      ? lowerSegs.includes(f.seg)
      : segs.includes(f.seg);
    if (hit) return { role: 'fixture', fixturePattern: f.pattern };
  }
  if (generatedFn(relPath)) return { role: 'generated' };
  if (TEST_FILE_RE.test(segs[segs.length - 1] ?? '')) return { role: 'test' };
  return { role: 'code' };
}

/** Per-language SCIP tool + a one-line accuracy note. A language WITH a tool
 *  gets compiler-verified edges; without one it resolves heuristically. */
export interface ScipAdvice { language: string; tool: string | null; note: string; }

const SCIP_TOOLS: Partial<Record<Language, { tool: string; note: string }>> = {
  java: { tool: 'scip-java', note: 'compiler-verified call/reference edges' },
  kotlin: { tool: 'scip-kotlin', note: 'compiler-verified (check version support for your Kotlin)' },
  python: { tool: 'scip-python', note: 'compiler-verified imports and calls' },
  typescript: { tool: 'scip-typescript', note: 'compiler-verified across modules' },
  tsx: { tool: 'scip-typescript', note: 'compiler-verified across modules' },
  javascript: { tool: 'scip-typescript', note: 'compiler-verified across modules' },
  jsx: { tool: 'scip-typescript', note: 'compiler-verified across modules' },
  go: { tool: 'scip-go', note: 'compiler-verified call/reference edges' },
  rust: { tool: 'rust-analyzer (scip)', note: 'compiler-verified via rust-analyzer' },
  ruby: { tool: 'scip-ruby', note: 'compiler-verified where types are known' },
  c: { tool: 'scip-clang', note: 'compiler-verified (needs a compile_commands.json)' },
  cpp: { tool: 'scip-clang', note: 'compiler-verified (needs a compile_commands.json)' },
  csharp: { tool: 'scip-dotnet', note: 'compiler-verified call/reference edges' },
};

export function scipAdviceFor(languages: string[]): ScipAdvice[] {
  return languages.map((language) => {
    const t = SCIP_TOOLS[language as Language];
    return t
      ? { language, tool: t.tool, note: t.note }
      : { language, tool: null, note: 'tree-sitter heuristic only (no SCIP tool) — structural, best-effort' };
  });
}

// ── Report shape ────────────────────────────────────────────────────────────

export interface LanguageBreakdown {
  language: string;
  files: number;
  code: number;
  fixture: number;
  generated: number;
  test: number;
}

export interface RecommendedExclude { pattern: string; files: number; reason: string; }

export interface TopDir { dir: string; files: number; }

export interface CensusReport {
  root: string;
  totalFiles: number;
  totalCode: number;
  totalFixture: number;
  totalGenerated: number;
  totalTest: number;
  languages: LanguageBreakdown[];
  recommendedExcludes: RecommendedExclude[];
  scipAdvice: ScipAdvice[];
  /** Excludes already present in spannercg.json, echoed so the user sees them. */
  existingExcludes: string[];
  /** Top directories by files that WILL be indexed (post-exclude: fixtures the
   *  report recommends removing are already dropped). The final-peek summary. */
  topDirs: TopDir[];
  /** Count that will actually be indexed if the recommendations are accepted. */
  indexableFiles: number;
}

/** The "major directory" a file rolls up to: its first two path segments
 *  (`platform/core-impl`), or one when shallower, or `(root)` at the top. Two
 *  levels reads well for both deep monorepos and flat `src/`-only repos. */
export function majorDir(relPath: string): string {
  const parts = relPath.replace(/\\/g, '/').split('/');
  parts.pop(); // drop filename
  if (parts.length === 0) return '(root)';
  return parts.slice(0, 2).join('/');
}

/** A scanned file with everything the report + interactive preview need.
 *  `path` is the full repo-relative path (for exclude-glob matching); `dir` is
 *  its major-directory rollup (for the peek). */
export interface ClassifiedFile { language: string; role: FileRole; fixturePattern?: string; dir: string; path: string; }

/** Recompute the "to be indexed" peek for an arbitrary set of applied exclude
 *  globs — the heart of the interactive wizard: as the operator toggles which
 *  directories to exclude (fixture recommendations OR custom dirs), the preview
 *  updates. Uses the SAME `ignore` matcher indexing uses, so the count is
 *  exact for any gitignore-style pattern, not just fixture roles. */
export function previewIndexed(
  files: ClassifiedFile[],
  excluded: Set<string>
): { indexableFiles: number; topDirs: TopDir[] } {
  const ig = excluded.size > 0 ? ignore().add([...excluded]) : null;
  const dirCounts = new Map<string, number>();
  let indexableFiles = 0;
  for (const f of files) {
    if (ig && f.path && ig.ignores(f.path)) continue;
    indexableFiles++;
    dirCounts.set(f.dir, (dirCounts.get(f.dir) ?? 0) + 1);
  }
  const topDirs = [...dirCounts.entries()]
    .map(([dir, files]) => ({ dir, files }))
    .sort((a, b) => b.files - a.files || a.dir.localeCompare(b.dir))
    .slice(0, 10);
  return { indexableFiles, topDirs };
}

/** Fold a classified file list into the report. `files` is the scanned set
 *  with each path's detected language + role already computed. */
export function buildReport(input: {
  root: string;
  files: ClassifiedFile[];
  existingExcludes: string[];
}): CensusReport {
  const byLang = new Map<string, LanguageBreakdown>();
  const fixtureCounts = new Map<string, number>();
  let totalCode = 0, totalFixture = 0, totalGenerated = 0, totalTest = 0;

  for (const f of input.files) {
    let b = byLang.get(f.language);
    if (!b) byLang.set(f.language, (b = { language: f.language, files: 0, code: 0, fixture: 0, generated: 0, test: 0 }));
    b.files++;
    b[f.role]++;
    if (f.role === 'code') totalCode++;
    else if (f.role === 'fixture') { totalFixture++; if (f.fixturePattern) fixtureCounts.set(f.fixturePattern, (fixtureCounts.get(f.fixturePattern) ?? 0) + 1); }
    else if (f.role === 'generated') totalGenerated++;
    else if (f.role === 'test') totalTest++;
  }

  const languages = [...byLang.values()].sort((a, b) => b.files - a.files);
  const already = new Set(input.existingExcludes);
  const recommendedExcludes: RecommendedExclude[] = [...fixtureCounts.entries()]
    .filter(([pattern]) => !already.has(pattern))
    .map(([pattern, files]) => ({ pattern, files, reason: 'test fixtures — snippet/data files that poison name resolution' }))
    .sort((a, b) => b.files - a.files);
  // Default report view: preview with ALL recommended + existing excludes applied.
  const applied = new Set<string>([...already, ...recommendedExcludes.map((e) => e.pattern)]);
  const { indexableFiles, topDirs } = previewIndexed(input.files, applied);

  return {
    root: input.root,
    totalFiles: input.files.length,
    totalCode, totalFixture, totalGenerated, totalTest,
    languages,
    recommendedExcludes,
    scipAdvice: scipAdviceFor(languages.map((l) => l.language).filter((l) => l !== 'unknown')),
    existingExcludes: input.existingExcludes,
    topDirs,
    indexableFiles,
  };
}

const n = (x: number) => x.toLocaleString('en-US');
const pad = (s: string, w: number) => s.length >= w ? s : s + ' '.repeat(w - s.length);
const padL = (s: string, w: number) => s.length >= w ? s : ' '.repeat(w - s.length) + s;

/** Color hooks the CLI injects; the default is a no-op so the pure output (and
 *  every test) stays plain text. Names carry MEANING: `bright`/`mid`/`dim`
 *  grade a language by its share of the corpus; `scip` highlights a
 *  compiler-verified tool worth getting; `heuristic` dims the rest. */
export interface CensusPalette {
  bright(s: string): string;
  mid(s: string): string;
  dim(s: string): string;
  scip(s: string): string;
  heuristic(s: string): string;
}
const PLAIN: CensusPalette = { bright: (s) => s, mid: (s) => s, dim: (s) => s, scip: (s) => s, heuristic: (s) => s };

/** The informational half — one MERGED table: each language graded by its file
 *  share (bright → dim), with its SCIP tool inline and highlighted on the
 *  languages significant enough that compiler-verified accuracy actually
 *  matters. No separate SCIP list. */
export function renderSummary(r: CensusReport, p: CensusPalette = PLAIN): string {
  const lines: string[] = [];
  const roll = [`${n(r.totalFiles)} indexable files`, `${n(r.totalCode)} code`];
  if (r.totalFixture) roll.push(`${n(r.totalFixture)} fixtures`);
  if (r.totalGenerated) roll.push(`${n(r.totalGenerated)} generated`);
  if (r.totalTest) roll.push(`${n(r.totalTest)} test files`);
  lines.push('  ' + roll.join(' · '));
  lines.push('', p.dim('  language        files            SCIP'));

  const maxFiles = r.languages[0]?.files ?? 1;
  const scipByLang = new Map(r.scipAdvice.map((a) => [a.language, a]));
  for (const l of r.languages) {
    const share = r.totalFiles ? l.files / r.totalFiles : 0;
    // Grade by share: brighter = larger part of the corpus.
    const grade = share >= 0.15 ? p.bright : share < 0.03 ? p.dim : p.mid;
    const name = grade(pad(l.language, 14));
    const count = padL(n(l.files), 7);
    const barChars = Math.max(1, Math.round((l.files / maxFiles) * 12));
    const bar = grade('█'.repeat(barChars).padEnd(12));
    const a = scipByLang.get(l.language);
    let scip: string;
    if (a?.tool) {
      // Highlight the tool where it pays off (a meaningful share of files);
      // dim it for a tiny long-tail language.
      scip = share >= 0.05 ? p.scip('→ ' + a.tool) : p.dim('→ ' + a.tool);
    } else {
      scip = p.heuristic('heuristic');
    }
    lines.push(`  ${name}${count}  ${bar}  ${scip}`);
  }
  return lines.join('\n');
}

/** The final peek: what actually gets indexed for a given indexable count +
 *  directory rollup. Shared so the wizard can re-render it after each choice. */
export function renderPeek(indexableFiles: number, topDirs: TopDir[]): string {
  const lines = [`To be indexed — ${n(indexableFiles)} files across these directories (top ${Math.min(10, topDirs.length)})`];
  for (const d of topDirs) lines.push(`  ${pad(d.dir, 34)}${padL(n(d.files), 9)}`);
  return lines.join('\n');
}

/** Friendly text report. Pure — the command prints whatever this returns. */
export function renderCensus(r: CensusReport, opts?: { wrote?: boolean; palette?: CensusPalette }): string {
  const lines: string[] = [`Census — ${r.root}`, renderSummary(r, opts?.palette)];

  if (r.recommendedExcludes.length) {
    lines.push('', 'Recommended excludes' + (opts?.wrote ? ' (written to spannercg.json)' : ' — apply with `census --yes`, or run `census` interactively'));
    for (const e of r.recommendedExcludes) {
      lines.push(`  ${pad(e.pattern, 22)}${padL('−' + n(e.files), 9)}   ${e.reason}`);
    }
  } else {
    lines.push('', 'No fixture directories detected — corpus looks clean.');
  }
  if (r.existingExcludes.length) {
    lines.push('', `Already excluded: ${r.existingExcludes.join(', ')}`);
  }

  lines.push('', renderPeek(r.indexableFiles, r.topDirs));

  lines.push('', 'Next:');
  if (r.recommendedExcludes.length && !opts?.wrote) {
    lines.push('  spannercg census --yes          # apply the excludes above');
  }
  lines.push('  spannercg index --scip <artifact>   # build the graph (with SCIP for the languages above)');
  return lines.join('\n');
}
