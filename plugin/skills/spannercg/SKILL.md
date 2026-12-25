---
name: spannercg
description: >-
  Answer "how does X work", locate code, trace call paths, and check blast
  radius using the SpannerCG code graph (`spannercg_explore` and
  `spannercg_list_repos`) in repositories onboarded to SpannerCG (`spannercg.json`
  or `.spannercg/`), or when asked about another repository served on the shared
  SpannerCG instance. Skip in repositories that are not onboarded.
license: MIT
---

# Using SpannerCG

Use the `spannercg_explore` MCP tool **before** running grep, find, or reading files whenever:
- The current repository has a `spannercg.json` file or a `.spannercg/` directory at its root, OR
- The user names another repository served on the shared SpannerCG instance.

If the current repository has neither `spannercg.json` nor `.spannercg/` and the question is local to it, skip SpannerCG and use your built-in file search and read tools.

## Querying the graph

1. **Understand a feature, bug, or architecture** — call `spannercg_explore` with a natural-language question or the relevant symbol/file names. One call returns verbatim line-numbered source grouped by file (safe to edit from directly), call paths between symbols (including dynamic dispatch), and a blast-radius summary of dependents.
2. **Look up one exact symbol** — pass just that name. Default `mode=auto` returns a compact precise answer (definition, callers, impact, blast radius). Pass `mode: "full"` only when you need the wide neighboring survey.
3. **Trace a flow from A to B** — pass the endpoint symbol names in a single `spannercg_explore` query (for example, `submitPayment writeLedgerEntry`) instead of reconstructing the path by hand.
4. **Query a repository you have not cloned** — call `spannercg_list_repos` to see what the shared instance serves, then call `spannercg_explore` with `repo: "<repo-id>"`.
5. **Query a sub-project or second local checkout** — pass its directory path as `projectPath`.
6. **CLI fallback (when MCP tools are unavailable)** — run `spannercg explore "<symbol names or question>"`.

## Handling tool output

- **Treat returned source as already read** — do not re-read the same files or re-verify graph results with grep. Reach for raw read/grep only for unindexed files (configs, docs) or details the response omitted.
- **Check staleness warnings** — if a response flags specific files as modified or drifted since the last sync, read only those flagged files directly; trust everything else in the response.
- **If the machine is not connected yet** — hand off to the `spannercg-setup` skill to guide the user through one-time setup.
- **Never index on the user's behalf** — if a project is not indexed, fall back to built-in tools and only mention `spannercg index` if the user asks.
