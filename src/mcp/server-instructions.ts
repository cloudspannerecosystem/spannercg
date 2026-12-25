/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Server-level instructions emitted in the MCP `initialize` response.
 *
 * MCP clients (Claude Code, Cursor, opencode, LangChain, OpenAI Agent
 * SDK, …) surface this text in the agent's system prompt automatically,
 * giving the agent a high-level playbook for the spannercg toolset
 * before it sees individual tool descriptions.
 *
 * Goals when editing this:
 *   - Lead the agent to spannercg_explore for any structural/flow question
 *   - Reinforce "explore instead of Read/Grep" for indexed code
 *   - Anti-patterns (don't re-verify with grep; don't hand-reconstruct flows)
 *
 * Keep it tight. The agent reads this every session — long instructions
 * burn tokens. The DEFAULT MCP surface is `spannercg_explore` ALONE (see
 * DEFAULT_MCP_TOOLS in tools.ts) — reference only that tool here. The other
 * tools (node/search/callers/…) stay defined and are re-enablable via
 * SPANNERCG_MCP_TOOLS, but they are NOT listed to agents, so don't name them.
 */
export const SERVER_INSTRUCTIONS = `# SpannerCG — code intelligence over an indexed knowledge graph

Use \`spannercg_explore\` BEFORE \`Read\` or \`Grep\` in onboarded repositories (\`spannercg.json\` or \`.spannercg/\`) — both for questions and before editing. It is Read-equivalent: one call returns verbatim, line-numbered source (\`<n>\\t<line>\`, safe to \`Edit\` from) grouped by file, PLUS call paths (including dynamic dispatch like callbacks, React re-render, and JSX children) and blast-radius dependents. Pass \`repo\` to query another repo on the shared instance, or \`spannercg_list_repos\` to list them.

## How to query

- **Any code question, bug, or architecture survey** → call \`spannercg_explore\` with a natural-language question or relevant symbol/file names. Usually one call replaces dozens of grep/read round-trips (and avoids spawning a separate file-reading subagent).
- **One exact symbol name** → pass just that name. Default \`mode=auto\` returns a compact precise answer: the definition, callers, impact, and blast radius. Do not add extra words unless you want the full survey.
- **Trace a flow ("how does X reach Y?")** → name the endpoint symbols in one \`spannercg_explore\` call (e.g. \`mutateElement renderScene\`); it returns the call path across dynamic-dispatch hops and their source.
- **Read or edit a named file or symbol** → include its name or path in \`spannercg_explore\` to get current line-numbered source with callers and blast radius attached. Overloaded names return every matching body in one call.
- **Need the wide survey for a single name?** Pass \`mode: "full"\`. **Need more detail?** Call \`spannercg_explore\` again with narrower names; treat returned source as already Read.

## Anti-patterns

- **Don't grep or Read first, and don't re-verify results with grep.** The graph comes from full AST/SCIP analysis; re-checking with grep is slower, less accurate, and wastes context. Use raw \`Read\`/\`Grep\` only for unindexed files (configs, docs) or details \`spannercg_explore\` omitted.
- **Don't reconstruct flows by hand** — pass both endpoints to \`spannercg_explore\`.
- **Check staleness banners after edits:**
  - "⚠️ Some files referenced below were edited since the last index sync…" → \`Read\` only the listed files; still trust unflagged files.
  - "⚠️ SpannerCG auto-sync is DISABLED…" → live watching stopped (whole index is frozen); \`Read\` files directly until resolved.
  - "⚠ changed on disk after the last index sync" (common with \`projectPath\`) → if full current source is shown, trust it as a Read; if source is omitted, \`Read\` that file directly (line numbers referencing it may have shifted).

## Limitations

- If a tool reports a project isn't indexed (no \`spannercg.json\` or \`.spannercg/\`), stop calling spannercg for that project for the rest of the session and use built-in tools. Indexing is the user's decision — never run \`spannercg index\` yourself.
- Local index lags file writes by ~1s; without SCIP, cross-file resolution is best-effort. Use the compiler, tests, and linter for live correctness checks.
`;

/**
 * Instructions variant sent when the server's own root has NO spannercg index.
 *
 * The tools are still exposed (gating tool availability on whether `./` has an
 * index is the bug behind #964: it breaks monorepos where only sub-projects are
 * indexed, and a server that started before `spannercg index` never surfaces the
 * tools afterward). Instead of an "inactive" note, this variant tells the agent
 * spannercg works **per project** and across served repos.
 */
export const SERVER_INSTRUCTIONS_LOCAL_REPOS = `# SpannerCG — several local repositories

This server indexes every repository folder mounted at start. There is no default repository.

- Call \`spannercg_list_repos\` to see the mounted names.
- Pass that name as \`repo\` on every query, including \`spannercg_explore\`.
- Use \`spannercg_explore\` before Read or Grep. One exact symbol name returns the compact precise answer.

Indexing runs when the container starts. Do not run \`spannercg index\` yourself.
`;

export const SERVER_INSTRUCTIONS_NO_ROOT_INDEX = `# SpannerCG — available (per-project and cross-repo)

SpannerCG serves a pre-computed code graph: one \`spannercg_explore\` call returns verbatim, line-numbered source PLUS call paths and blast-radius dependents — replacing a grep + Read loop in one round-trip. A single exact symbol name uses the compact precise answer automatically.

This server started outside an indexed root (no \`spannercg.json\` or \`.spannercg/\` here), so there is no default local project — but tools work per project and across your shared instance:

- **Another local project or monorepo package** with \`spannercg.json\` or \`.spannercg/\`: pass its path as \`projectPath\` to \`spannercg_explore\`.
- **Repositories served on your shared instance**: call \`spannercg_list_repos\`, or pass \`repo\` to \`spannercg_explore\`.
- **Unindexed projects**: use built-in tools (Read/Grep/Glob). Indexing is the user's decision — never run \`spannercg index\` yourself.
`;
