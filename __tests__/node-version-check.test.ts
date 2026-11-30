/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Pin the Node.js version floor (`^22.16.0 || >=24.0.0`) and
 * SQLite FTS5 capability check + banners. Official nodejs.org builds first
 * compiled `node:sqlite` with FTS5 in Node 22.16.0 and 24.0.0 (nodejs#57621;
 * never backported to EOL 23.x). Node 25+ is supported via `--liftoff-only`
 * re-exec in `src/extraction/wasm-runtime-flags.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  buildNodeTooOldBanner,
  buildNodeIncompleteBuildBanner,
  buildNodeMissingFts5Banner,
  isMissingBuiltinSqliteError,
  isNodeVersionSupported,
  probeSqliteFts5,
  MIN_NODE_VERSION,
} from '../src/bin/node-version-check';

describe('isNodeVersionSupported', () => {
  it('enforces the 22.16.0 floor on 22.x, rejects EOL 23.x, and allows 24, 25, and 26+', () => {
    expect(MIN_NODE_VERSION).toBe('22.16.0');
    expect(isNodeVersionSupported('18.20.0')).toBe(false);
    expect(isNodeVersionSupported('20.19.0')).toBe(false);
    expect(isNodeVersionSupported('22.5.0')).toBe(false);
    expect(isNodeVersionSupported('22.12.0')).toBe(false);
    expect(isNodeVersionSupported('22.13.0')).toBe(false);
    expect(isNodeVersionSupported('22.15.1')).toBe(false);
    expect(isNodeVersionSupported('22.16.0')).toBe(true);
    expect(isNodeVersionSupported('v22.22.0')).toBe(true);
    expect(isNodeVersionSupported('23.3.0')).toBe(false);
    expect(isNodeVersionSupported('23.4.0')).toBe(false);
    expect(isNodeVersionSupported('23.11.1')).toBe(false);
    expect(isNodeVersionSupported('24.0.0')).toBe(true);
    expect(isNodeVersionSupported('25.7.0')).toBe(true);
    expect(isNodeVersionSupported('26.2.0')).toBe(true);
    expect(isNodeVersionSupported('invalid')).toBe(false);
  });
});

describe('buildNodeTooOldBanner', () => {
  it('embeds the reported Node version in the header', () => {
    expect(buildNodeTooOldBanner('18.20.0')).toContain(
      'Unsupported Node.js version: 18.20.0'
    );
  });

  it('states the supported floor matching MIN_NODE_VERSION (22.16.0) without leaking sqlite internals', () => {
    expect(MIN_NODE_VERSION).toBe('22.16.0');
    const banner = buildNodeTooOldBanner('22.15.0');
    expect(banner).toContain(`requires Node.js ${MIN_NODE_VERSION} or newer`);
    expect(banner.toLowerCase()).not.toContain('sqlite');
    expect(banner.toLowerCase()).not.toContain('fts5');
    expect(banner).not.toContain('StatementSync');
  });

  it('points users to current Node via nvm and Homebrew without pinning node@22', () => {
    const banner = buildNodeTooOldBanner('16.0.0');
    expect(banner).toContain('nvm install --lts');
    expect(banner).toContain('brew install node');
    expect(banner).toContain('https://nodejs.org/');
    expect(banner).not.toContain('node@22');
    expect(banner).not.toContain('node@24');
  });

  it('documents the SPANNERCG_ALLOW_UNSAFE_NODE override', () => {
    expect(buildNodeTooOldBanner('18.0.0')).toContain('SPANNERCG_ALLOW_UNSAFE_NODE=1');
  });
});

/**
 * Pin the incomplete-build capability banner + probe. A version-compliant Node
 * can still be a custom or stripped-down distro build missing required built-in
 * runtime capabilities; the banner must explain this clearly without claiming
 * the Node version is unsupported or leaking internal SQLite/FTS5 details.
 */
describe('buildNodeIncompleteBuildBanner', () => {
  it('embeds the Node version and reports an incomplete build rather than an unsupported version', () => {
    const banner = buildNodeIncompleteBuildBanner('24.2.0', 'no such module: fts5');
    expect(banner).toContain('Incomplete Node.js build detected (Node 24.2.0)');
    expect(banner).not.toContain('Unsupported Node.js version');
    expect(buildNodeMissingFts5Banner('24.2.0', 'no such module: fts5')).toBe(banner);
  });

  it('explains the custom/distro build cause without leaking sqlite or fts5 internals', () => {
    for (const detail of [
      'no such module: fts5',
      'ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite',
    ]) {
      const banner = buildNodeIncompleteBuildBanner('25.1.0', detail);
      expect(banner).toContain('nodejs.org');
      expect(banner.toLowerCase()).not.toContain('sqlite');
      expect(banner.toLowerCase()).not.toContain('fts5');
    }
  });

  it('points users to an official Node build via nvm and Homebrew without pinning a major keg', () => {
    const banner = buildNodeIncompleteBuildBanner('23.11.0', 'x');
    expect(banner).toContain('nvm install --lts');
    expect(banner).toContain('brew install node');
    expect(banner).not.toContain('node@22');
    expect(banner).not.toContain('node@24');
  });

  it('documents the SPANNERCG_ALLOW_UNSAFE_NODE override', () => {
    expect(buildNodeIncompleteBuildBanner('23.11.0', 'x')).toContain('SPANNERCG_ALLOW_UNSAFE_NODE=1');
  });
});

describe('probeSqliteFts5 & isMissingBuiltinSqliteError', () => {
  it('passes on the runtime the suite itself needs (FTS5-capable by definition)', () => {
    // The test suite exercises real FTS5 tables, so on any Node able to run
    // it, the probe must agree.
    expect(probeSqliteFts5()).toBeNull();
  });

  it('distinguishes missing node:sqlite (ERR_UNKNOWN_BUILTIN_MODULE) from missing FTS5 (no such module: fts5)', () => {
    const missingBuiltinFailure = probeSqliteFts5(() => {
      const err = new Error('No such built-in module: node:sqlite') as NodeJS.ErrnoException;
      err.code = 'ERR_UNKNOWN_BUILTIN_MODULE';
      throw err;
    });
    expect(missingBuiltinFailure).toContain('ERR_UNKNOWN_BUILTIN_MODULE');
    expect(isMissingBuiltinSqliteError(missingBuiltinFailure)).toBe(true);

    const missingFts5Failure = probeSqliteFts5(() => ({
      DatabaseSync: class {
        exec(): void {
          throw new Error('no such module: fts5');
        }
        close(): void {}
      },
    }));
    expect(missingFts5Failure).toBe('no such module: fts5');
    expect(isMissingBuiltinSqliteError(missingFts5Failure)).toBe(false);
  });
});
