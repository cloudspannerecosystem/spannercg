/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Census I/O — the filesystem-touching half: scan the repo, detect each file's
 * language, classify its role, and fold into the report. Kept apart from the
 * pure core (census.ts) so the judgment stays unit-testable without a disk.
 */

import * as path from 'path';
import { scanDirectoryAsync } from '../extraction/index';
import { detectLanguage } from '../extraction/grammars';
import { isGeneratedFile } from '../extraction/generated-detection';
import { loadExcludePatterns, loadExtensionOverrides } from '../project-config';
import { classifyFile, buildReport, majorDir, type CensusReport, type ClassifiedFile } from './census';

/** Scan + classify every git-visible source file (the set indexing would see).
 *  Returns the raw classified list + existing excludes so the interactive
 *  wizard can recompute the preview per exclude choice. */
export async function scanClassified(
  rootDir: string,
  onProgress?: (current: number, file: string) => void
): Promise<{ files: ClassifiedFile[]; existingExcludes: string[] }> {
  const overrides = loadExtensionOverrides(rootDir);
  const paths = await scanDirectoryAsync(rootDir, onProgress);
  const files = paths.map((p): ClassifiedFile => {
    // scanDirectoryAsync yields repo-relative paths (git ls-files) or absolute
    // (fs-walk fallback); relativize so classification segments are clean.
    const rel = (path.isAbsolute(p) ? path.relative(rootDir, p) : p).replace(/\\/g, '/');
    const language = detectLanguage(rel, undefined, overrides);
    const { role, fixturePattern } = classifyFile(rel, isGeneratedFile);
    return { language, role, fixturePattern, dir: majorDir(rel), path: rel };
  });
  return { files, existingExcludes: loadExcludePatterns(rootDir) };
}

/** One-shot report (non-interactive path). */
export async function scanForCensus(
  rootDir: string,
  onProgress?: (current: number, file: string) => void
): Promise<CensusReport> {
  const { files, existingExcludes } = await scanClassified(rootDir, onProgress);
  return buildReport({ root: rootDir, files, existingExcludes });
}
