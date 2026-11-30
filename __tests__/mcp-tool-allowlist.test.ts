/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SPANNERCG_MCP_TOOLS allowlist — lets an operator (or an A/B harness) trim the
 * exposed MCP tool surface without touching the client config. Inert when unset.
 * Filtering happens in ListTools (getTools) and is enforced again on execute().
 */
import { describe, it, expect, afterEach } from 'vitest';
import { ToolHandler } from '../src/mcp/tools';

const ENV = 'SPANNERCG_MCP_TOOLS';

describe('SPANNERCG_MCP_TOOLS allowlist', () => {
  const original = process.env[ENV];
  afterEach(() => {
    if (original === undefined) delete process.env[ENV];
    else process.env[ENV] = original;
  });

  const listed = async () => (await new ToolHandler(null).getTools()).map(t => t.name).sort();

  it('exposes ONLY spannercg_explore by default when unset', async () => {
    delete process.env[ENV];
    // The default set (see DEFAULT_MCP_TOOLS) is pared to explore alone — the one
    // tool that earns its place (verbatim source grouped by file).
    // node/search/callers/callees/impact/files/status stay defined and executable
    // but unlisted; SPANNERCG_MCP_TOOLS re-enables them.
    expect(await listed()).toEqual(['spannercg_explore']);
  });

  it('re-enables an unlisted tool via the allowlist (impact)', async () => {
    process.env[ENV] = 'explore,impact';
    expect(await listed()).toEqual(['spannercg_explore', 'spannercg_impact']);
  });

  it('filters ListTools to the allowlisted short names', async () => {
    process.env[ENV] = 'explore,search,node';
    expect(await listed()).toEqual(['spannercg_explore', 'spannercg_node', 'spannercg_search']);
  });

  it('accepts fully-qualified codegraph_ names and ignores whitespace', async () => {
    process.env[ENV] = ' spannercg_explore , search ';
    expect(await listed()).toEqual(['spannercg_explore', 'spannercg_search']);
  });

  it('treats an empty/whitespace value as unset (default surface)', async () => {
    process.env[ENV] = '   ';
    expect(await listed()).toEqual(['spannercg_explore']);
  });

  it('rejects a disabled tool on execute (defense in depth)', async () => {
    process.env[ENV] = 'node';
    const res = await new ToolHandler(null).execute('spannercg_explore', {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/disabled via SPANNERCG_MCP_TOOLS/);
  });

  it('lets an allowlisted tool past the guard', async () => {
    process.env[ENV] = 'search';
    // No SpannerCG attached, so it fails *after* the allowlist guard — the
    // "disabled" message must NOT appear, proving the guard passed it through.
    const res = await new ToolHandler(null).execute('spannercg_search', { query: 'x' });
    expect(res.content[0].text).not.toMatch(/disabled via SPANNERCG_MCP_TOOLS/);
  });
});
