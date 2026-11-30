/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Node.js version and built-in SQLite capability checks.
 *
 * SpannerCG requires:
 *   1. Unflagged `node:sqlite` (landed in Node.js 22.13.0; nodejs#55890)
 *   2. `StatementSync.prototype.iterate` (landed in Node.js 22.13.0; nodejs#54213)
 *   3. SQLite compiled with the FTS5 extension (enabled in official nodejs.org
 *      builds starting in Node.js 22.16.0 and 24.0.0 via nodejs#57621; never
 *      backported to EOL 23.x, and omitted by some distro/Homebrew builds).
 *
 * Note on Node 25+: Node 25+ was previously hard-blocked here for V8's
 * turboshaft WASM JIT Zone allocator OOM during tree-sitter grammar compilation
 * (#54, #81, #140). That crash is now prevented across all Node >= 22.16
 * versions by re-execing with `--liftoff-only` in
 * `src/extraction/wasm-runtime-flags.ts` (#293, #298).
 *
 * Kept side-effect-free so it's safe to import from tests without triggering
 * CLI bootstrap.
 */

/**
 * Lowest supported Node.js version string. Matches the `engines.node` floor in
 * package.json (`^22.16.0 || >=24.0.0`). Official nodejs.org builds first
 * compiled `node:sqlite` with `SQLITE_ENABLE_FTS5` in v22.16.0 and v24.0.0
 * (nodejs#57621; never backported to EOL 23.x). `engines` alone only *warns*
 * on install (unless the user set `engine-strict`), so the CLI bootstrap also
 * hard-blocks below this floor.
 */
export const MIN_NODE_VERSION = '22.16.0';

/**
 * Return true when `nodeVersion` (e.g. `process.versions.node` or `'22.16.0'`)
 * satisfies SpannerCG's runtime floor:
 *   - Node 24.0.0+ (including 25.x, 26.x, and newer)
 *   - Node 22.16.0+ (where `SQLITE_ENABLE_FTS5` landed on 22.x via nodejs#57621)
 *
 * Node 23.x is rejected because 23.x reached EOL before nodejs#57621 landed,
 * so official Node 23 builds omit FTS5.
 */
export function isNodeVersionSupported(nodeVersion: string): boolean {
  const cleaned = nodeVersion.trim().replace(/^v/i, '');
  const parts = cleaned.split('.');
  const major = Number.parseInt(parts[0] ?? '', 10);
  const minor = Number.parseInt(parts[1] ?? '', 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return false;
  }
  if (major >= 24) return true;
  if (major === 22) return minor >= 16;
  return false;
}

/**
 * Build the bordered banner shown when SpannerCG detects a Node.js version
 * below {@link MIN_NODE_VERSION}. Kept storage-agnostic so internal runtime
 * details (such as `node:sqlite`) do not leak into user-facing CLI errors.
 * Pinned via unit test so the recovery commands and the override env var
 * can't be silently stripped by future edits.
 *
 * Uses ASCII glyphs to stay readable on Windows OEM-codepage consoles
 * (see ../ui/glyphs.ts for the rationale).
 */
export function buildNodeTooOldBanner(nodeVersion: string): string {
  const sep = '-'.repeat(72);
  return [
    sep,
    `[SpannerCG] Unsupported Node.js version: ${nodeVersion}`,
    sep,
    `SpannerCG requires Node.js ${MIN_NODE_VERSION} or newer (22.16+ or 24+).`,
    'Older Node.js releases lack required built-in runtime APIs and are not',
    'supported.',
    '',
    'Fix: install a current Node.js release:',
    '  nvm install --lts && nvm use --lts   # nvm',
    '  brew install node                    # Homebrew (or: brew upgrade node)',
    '  or download from https://nodejs.org/',
    '',
    'To override (NOT recommended - unsupported):',
    '  SPANNERCG_ALLOW_UNSAFE_NODE=1 spannercg ...',
    sep,
  ].join('\n');
}

/**
 * Return true when an error (or probe failure string) indicates that the
 * built-in `node:sqlite` module itself is missing or still behind a flag
 * (`ERR_UNKNOWN_BUILTIN_MODULE` / `No such built-in module: node:sqlite`), as
 * opposed to `node:sqlite` loading normally without the FTS5 extension.
 */
export function isMissingBuiltinSqliteError(errOrDetail: unknown): boolean {
  if (errOrDetail && typeof errOrDetail === 'object') {
    const code = (errOrDetail as { code?: unknown }).code;
    if (code === 'ERR_UNKNOWN_BUILTIN_MODULE' || code === 'MODULE_NOT_FOUND') {
      return true;
    }
  }
  const msg = errOrDetail instanceof Error ? errOrDetail.message : String(errOrDetail ?? '');
  return /ERR_UNKNOWN_BUILTIN_MODULE|No such built-in module|Cannot find module ['"]node:sqlite['"]/i.test(msg);
}

/**
 * Probe whether this Node runtime's built-in `node:sqlite` was compiled with
 * FTS5 — SpannerCG's local working index uses an FTS5 virtual table, so without
 * it local database operations would fail mid-command.
 *
 * A version-number gate can't catch this: some custom or stripped-down distro
 * builds (observed on a Homebrew Node 23.x keg) ship an in-range Node whose
 * bundled runtime lacks required built-in capabilities, while official
 * nodejs.org builds of the same version include them. Only affects from-source
 * runs — the release bundles vendor an official runtime, where this probe
 * always passes.
 *
 * Returns `null` when the probe passes, else the underlying error message
 * (prefixed with `ERR_UNKNOWN_BUILTIN_MODULE` when `node:sqlite` itself is
 * unavailable so callers/tests can inspect via
 * {@link isMissingBuiltinSqliteError}).
 * Costs one in-memory check — microseconds, no on-disk side effects.
 */
export function probeSqliteFts5(
  requireFn: (id: string) => unknown = require
): string | null {
  try {
    // Minimal structural type — the repo's @types/node predates node:sqlite.
    const { DatabaseSync } = requireFn('node:sqlite') as {
      DatabaseSync: new (location: string) => { exec(sql: string): void; close(): void };
    };
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE VIRTUAL TABLE __fts5_probe USING fts5(x)');
    } finally {
      db.close();
    }
    return null;
  } catch (err) {
    if (isMissingBuiltinSqliteError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes('ERR_UNKNOWN_BUILTIN_MODULE')
        ? msg
        : `ERR_UNKNOWN_BUILTIN_MODULE: ${msg}`;
    }
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Build the bordered banner shown when a version-compliant Node.js runtime
 * fails the built-in capability probe (e.g. a custom or stripped-down distro
 * build). Kept storage-agnostic so internal SQLite/FTS5 probe details do not
 * leak into user-facing CLI output.
 *
 * Uses ASCII glyphs to stay readable on Windows OEM-codepage consoles
 * (see ../ui/glyphs.ts for the rationale).
 */
export function buildNodeIncompleteBuildBanner(
  nodeVersion: string,
  _detail?: string
): string {
  const sep = '-'.repeat(72);
  return [
    sep,
    `[SpannerCG] Incomplete Node.js build detected (Node ${nodeVersion})`,
    sep,
    'This Node.js binary is missing standard built-in runtime capabilities',
    'required by SpannerCG. Official nodejs.org builds include them, while',
    'some custom or stripped-down distro builds omit them.',
    '',
    'Fix: switch to an official Node.js build:',
    '  nvm install --lts && nvm use --lts   # nvm',
    '  brew install node                    # Homebrew (or: brew upgrade node)',
    '  or download from https://nodejs.org/',
    '',
    'To override (NOT recommended - unsupported):',
    '  SPANNERCG_ALLOW_UNSAFE_NODE=1 spannercg ...',
    sep,
  ].join('\n');
}

/**
 * Alias kept for backwards compatibility; prefer {@link buildNodeIncompleteBuildBanner}.
 */
export const buildNodeMissingFts5Banner = buildNodeIncompleteBuildBanner;
