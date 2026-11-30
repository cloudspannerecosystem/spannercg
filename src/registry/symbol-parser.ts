/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SCIP symbol-header parser (registry design §7). A global SCIP symbol is
 *   <scheme> ' ' <manager> ' ' <package-name> ' ' <version> ' ' <descriptors>
 * — the first four tokens are space-delimited (backtick-escaped spaces occur
 * only inside descriptors), and `local N` symbols have no header at all.
 *
 * The registry needs two derived forms:
 * - `symbolNorm` — the symbol with its VERSION token replaced by `.`, so the
 *   same API surface hashes identically across releases. This is the string
 *   `symbol_hash` = sha256(symbolNorm) is computed from.
 * - `packageNorm` — '<scheme> <manager> <package-name>', the coordinate a
 *   repo publishes (repo_packages, deferred task #39). scip-clang emits `.`
 *   placeholders for manager/package/version; those parse fine but yield
 *   packageNorm = null (no package rows for such repos, by design), while
 *   symbolNorm stays stable.
 */
import { createHash } from 'crypto';

export interface ScipSymbolParts {
  scheme: string;
  manager: string;
  packageName: string;
  version: string;
  /** Everything after the version token — may contain backtick-escaped spaces. */
  descriptor: string;
  /** Version-stripped canonical form; input to symbolHash(). */
  symbolNorm: string;
  /** '<scheme> <manager> <package-name>', or null when the package tokens are
   *  placeholders ('.') — such repos emit no package rows. */
  packageNorm: string | null;
}

/** Parse a global SCIP symbol. Returns null for `local N` symbols (they are
 *  file-scoped and never enter the registry) and for malformed input. */
export function parseScipSymbol(symbol: string): ScipSymbolParts | null {
  if (!symbol || symbol.startsWith('local ')) return null;
  // First four tokens are plain space-delimited; the descriptor is the rest
  // verbatim (its own escaping is not our business here).
  let idx = 0;
  const tokens: string[] = [];
  for (let i = 0; i < 4; i++) {
    const next = symbol.indexOf(' ', idx);
    if (next === -1) return null; // fewer than 5 fields — not a global symbol
    tokens.push(symbol.slice(idx, next));
    idx = next + 1;
  }
  const descriptor = symbol.slice(idx);
  if (descriptor.length === 0) return null;
  const [scheme, manager, packageName, version] = tokens as [string, string, string, string];
  const placeholder = packageName === '.' || packageName === '';
  return {
    scheme,
    manager,
    packageName,
    version,
    descriptor,
    symbolNorm: `${scheme} ${manager} ${packageName} . ${descriptor}`,
    packageNorm: placeholder ? null : `${scheme} ${manager} ${packageName}`,
  };
}

/** sha256 of the version-stripped symbol — the 32-byte join/index key that
 *  keeps pathological symbols (we have met a 43KB identifier) off Spanner's
 *  8KB key-size cliff. */
export function symbolHash(symbolNorm: string): Buffer {
  return createHash('sha256').update(symbolNorm).digest();
}
