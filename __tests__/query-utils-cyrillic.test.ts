/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, expect, it } from 'vitest';
import {
  extractSearchTerms,
  isDistinctiveIdentifier,
  nameMatchBonus,
  normalizeNameToken,
  scorePathRelevance,
} from '../src/search/query-utils';

describe('Cyrillic search tokenization', () => {
  it('keeps 1C Cyrillic identifiers as search terms', () => {
    expect(extractSearchTerms('лксОбщегоНазначения')).toContain('лксобщегоназначения');
    expect(extractSearchTerms('РезультатЗапросаВМассивСтруктур')).toContain(
      'результатзапросавмассивструктур',
    );
    expect(extractSearchTerms('УдалитьДополнительныеДанные')).toContain(
      'удалитьдополнительныеданные',
    );
  });

  it('keeps the Cyrillic folder from a BSL path query', () => {
    const terms = extractSearchTerms('CommonModules/лксОбщегоНазначения/Module.bsl');
    expect(terms).toContain('лксобщегоназначения');
    expect(terms).toContain('commonmodules');
  });

  it('normalizes Cyrillic names without stripping letters', () => {
    expect(normalizeNameToken('лксОбщегоНазначения')).toBe('лксобщегоназначения');
  });

  it('treats mixed-case Cyrillic identifiers as distinctive', () => {
    expect(isDistinctiveIdentifier('лксОбщегоНазначения')).toBe(true);
    expect(isDistinctiveIdentifier('РезультатЗапросаВМассивСтруктур')).toBe(true);
  });

  it('gives an exact bonus when a Cyrillic camelCase query matches the node name', () => {
    expect(nameMatchBonus('лксОбщегоНазначения', 'лксОбщегоНазначения')).toBe(80);
    expect(nameMatchBonus('лксОбщегоНазначения', 'лксобщегоназначения')).toBe(80);
  });

  it('scores a path that contains the Cyrillic module name', () => {
    const score = scorePathRelevance(
      'src/project/src/CommonModules/лксОбщегоНазначения/Module.bsl',
      'лксОбщегоНазначения',
    );
    expect(score).toBeGreaterThan(0);
  });
});
