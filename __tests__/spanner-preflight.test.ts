/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Real-network preflight checks (env-gated like the other Spanner suites):
 *
 *   SPANNERCG_SPANNER_TEST_INSTANCE=<instance> \
 *   SPANNERCG_SPANNER_TEST_PROJECT=<gcp-project> npx vitest run …
 *
 * Verifies the three verdicts `spannercg init` acts on: reachable instance,
 * nonexistent database (writer will create), nonexistent instance (guidance),
 * and an existing indexed database reporting hasGraph.
 */

import { describe, it, expect } from 'vitest';
import { preflightSpanner } from '../src/db/spanner-preflight';

const REAL_INSTANCE = process.env.SPANNERCG_SPANNER_TEST_INSTANCE;
const GCP_PROJECT = process.env.SPANNERCG_SPANNER_TEST_PROJECT;
const ENABLED = !!REAL_INSTANCE && !!GCP_PROJECT;

describe.skipIf(!ENABLED)('spanner preflight (real instance)', () => {
  const base = { gcpProjectId: GCP_PROJECT!, instance: REAL_INSTANCE! };

  it('reachable instance + missing database → ok, databaseExists=false', async () => {
    const pre = await preflightSpanner({ ...base, database: 'cg-preflight-does-not-exist' });
    expect(pre.checked).toBe(true);
    expect(pre.ok).toBe(true);
    expect(pre.instanceExists).toBe(true);
    expect(pre.databaseExists).toBe(false);
    expect(pre.hasGraph).toBe(false);
  }, 30_000);

  it('nonexistent instance → actionable NOT_FOUND guidance', async () => {
    const pre = await preflightSpanner({ ...base, instance: 'cg-no-such-instance', database: 'x' });
    expect(pre.ok).toBe(false);
    expect(pre.error).toContain('cg-no-such-instance');
  }, 30_000);

  it('existing indexed database → hasGraph=true (offer attach)', async () => {
    // cg-eval-excalidraw is the standing eval database on the dev instance.
    const pre = await preflightSpanner({ ...base, database: 'cg-eval-excalidraw' });
    expect(pre.ok).toBe(true);
    expect(pre.databaseExists).toBe(true);
    expect(pre.hasGraph).toBe(true);
  }, 30_000);
});

// Pure error-mapping (no network) — the auth/reauth guidance the push and the
// registry-check gate surface. Not env-gated.
import { authErrorHint, classifySpannerError } from '../src/db/spanner-preflight';

describe('authErrorHint / classifySpannerError (pure)', () => {
  const REAUTH = new Error(
    '400 undefined: Getting metadata from plugin failed with error: ' +
    '{"error":"invalid_grant","error_description":"reauth related error (invalid_rapt)",' +
    '"error_subtype":"invalid_rapt"}'
  );

  it('maps the org-reauth (invalid_rapt) blob to a re-login hint, not the raw error', () => {
    const hint = authErrorHint(REAUTH);
    expect(hint).not.toBeNull();
    expect(hint).toContain('gcloud auth application-default login');
    expect(hint!.toLowerCase()).toContain('expired');
    expect(hint).not.toContain('Getting metadata from plugin'); // the ugly part is gone
  });

  it('maps a bare invalid_grant and code-16 to a credentials hint', () => {
    expect(authErrorHint(new Error('invalid_grant'))).toContain('gcloud auth application-default login');
    expect(authErrorHint({ code: 16, message: 'UNAUTHENTICATED' })).toContain('gcloud auth application-default login');
  });

  it('returns null for a non-auth error (caller keeps the raw message)', () => {
    expect(authErrorHint(new Error('DEADLINE_EXCEEDED'))).toBeNull();
    expect(authErrorHint({ code: 7, message: 'permission denied' })).toBeNull();
  });

  it('classifySpannerError routes reauth through the auth hint', () => {
    const out = classifySpannerError(REAUTH, { instance: 'my-spanner-instance', gcpProjectId: 'my-gcp-project' });
    expect(out).toContain('gcloud auth application-default login');
    expect(out).not.toContain('preflight failed');
  });

  it('classifySpannerError returns local Omni volume-reset and docker-ps remedies on NOT_FOUND and UNAVAILABLE', () => {
    const omniCfg = {
      backend: 'omni' as const,
      instance: 'default',
      database: 'cg-my-repo',
      endpoint: 'localhost:15000',
    };
    const notFound = classifySpannerError({ code: 5, message: 'NOT_FOUND' }, omniCfg);
    expect(notFound).toContain('omni @ localhost:15000');
    expect(notFound).toContain('without a `-v` volume');
    expect(notFound).toContain('spannercg setup');

    const unavailable = classifySpannerError({ code: 14, message: '14 UNAVAILABLE: ECONNREFUSED' }, omniCfg);
    expect(unavailable).toContain('omni @ localhost:15000');
    expect(unavailable).toContain('docker ps');
  });
});
