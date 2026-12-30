/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { expect, it, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { loadGrammarsForLanguages } from '../src/extraction/grammars';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import type { ExtractionResult } from '../src/types';
import { patchCalls } from '../src/extraction/function-cuts';

beforeEach(() => { vi.stubEnv('SPANNERCG_STABLE_IDS','1'); });
afterEach(() => { vi.unstubAllEnvs(); });
beforeAll(async () => { await loadGrammarsForLanguages(['typescript']); });

const file = 'app.ts';
const raw = (s: string) => new TreeSitterExtractor(file,s,'typescript').extract();
const old = "import {fn} from './lib';\nconst setting = 1;\nrun(() => {\n  fn();\n});\nfunction later() { return fn(); }";
const cut = {start:3,oldEnd:5,end:6};

it('shifts unchanged declarations and refs while replacing only changed calls', () => {
  const next = old.replace('  fn();','  run(() => fn());\n  fn();');
  const patched = patchCalls(file,{...raw(old),contentHash:'old'} as ExtractionResult,old,next,cut,[])!;
  expect(patched.facts).not.toHaveProperty('contentHash');
  const expected = raw(next);
  expect(patched.skipped).toBeGreaterThan(0);
  for (const v of [patched.facts,expected]) {
    v.durationMs = 0;
    for (const n of v.nodes) n.updatedAt = 0;
  }
  expect(patched.facts).toEqual(expected);
});

it.each(['  consume(fn);','  const setting = 2;', '  function added() {}'])('rejects cross-body changes in %s', code => {
  const next = old.replace('  fn();',code+'\n  fn();');
  expect(patchCalls(file,raw(old),old,next,cut,[])).toBeUndefined();
});
