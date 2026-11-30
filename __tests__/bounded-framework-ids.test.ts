/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Framework node ids are BOUNDED (task #68) — the Spanner key-limit audit's
 * root cause 1. Framework extractors used to compose ids from captured source
 * text, putting an unbounded string into nodes.id — a Spanner PRIMARY KEY
 * that also rides the edges PK and the tail of every node secondary index.
 * A ≥8KB route literal in a generated one-liner then killed the entire push.
 *
 * Pins: (a) the helper's contract (prefix survives for startsWith consumers,
 * deterministic, collision-safe, ~44 bytes); (b) the end-to-end property
 * through a REAL framework extractor fed a pathological source file.
 */
import { describe, it, expect } from 'vitest';
import { boundedSyntheticId } from '../src/extraction/tree-sitter-helpers';
import { expressResolver } from '../src/resolution/frameworks/express';

describe('boundedSyntheticId', () => {
  it('is short, prefix-preserving, deterministic, and collision-safe', () => {
    const id = boundedSyntheticId('route', 'src/api.js', 17, 'GET', '/users/:id');
    expect(id.startsWith('route:')).toBe(true);
    expect(id.length).toBeLessThan(64);
    // Deterministic: same inputs, same id (sync diffs depend on this).
    expect(boundedSyntheticId('route', 'src/api.js', 17, 'GET', '/users/:id')).toBe(id);
    // Collision-safe: any distinguishing part changing changes the id.
    expect(boundedSyntheticId('route', 'src/api.js', 17, 'POST', '/users/:id')).not.toBe(id);
    expect(boundedSyntheticId('route', 'src/api.js', 18, 'GET', '/users/:id')).not.toBe(id);
    expect(boundedSyntheticId('route', 'src/other.js', 17, 'GET', '/users/:id')).not.toBe(id);
  });

  it('stays bounded no matter how large an input part is', () => {
    const huge = 'x'.repeat(50_000);
    const id = boundedSyntheticId('route', 'src/gen.js', 1, 'GET', huge);
    expect(id.length).toBeLessThan(64);
  });
});

describe('framework extractor end-to-end (the crash reproducer)', () => {
  it('a pathological route literal no longer produces an oversized node id', () => {
    // A generated one-liner with an 8KB+ string literal in app.get(...) — the
    // exact shape that blew Spanner's 8,192-byte key cap through the old
    // composed id `route:${filePath}:${line}:GET:${routePath}`.
    const hugeLiteral = '/api/' + 'segment/'.repeat(1200); // ~9,600 bytes
    const source = `const app = require('express')();\napp.get('${hugeLiteral}', (req, res) => res.send('ok'));\n`;
    const result = expressResolver.extract('src/generated-routes.js', source);
    const routeNodes = result.nodes.filter((n) => n.id.startsWith('route:'));
    expect(routeNodes.length).toBeGreaterThan(0);
    for (const n of routeNodes) {
      // Well under every Spanner budget: table PK (8,192), edges PK carrying
      // two ids (~4,096 each), and index keys (clamped column + id).
      expect(n.id.length).toBeLessThan(100);
    }
    // Edges (when the extractor emits any) inherit the bounded id
    // automatically — endpoints are node ids, minted above.
    for (const e of result.edges ?? []) {
      expect(e.source.length).toBeLessThan(2100); // file:<path> ids incl.
      expect(e.target.length).toBeLessThan(2100);
    }
  });
});
