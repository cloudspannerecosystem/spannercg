# SpannerCG Plugin

**One shared code graph for your whole team, served from Google Cloud Spanner or local Spanner Omni.**

This plugin connects your AI coding agent (Antigravity, Claude Code, Codex, or any [Agent Plugins](https://agent-plugins.org)–compatible client) to SpannerCG over MCP. Ask how a feature works, trace call paths across functions and dynamic dispatch, or check blast radius before editing — in one call, for repositories you cloned and repositories you never checked out.

## What's included

- **MCP server (`spannercg`):** launches `@google-cloud/spannercg` (`serve --mcp`) via `npx`, exposing `spannercg_explore` and `spannercg_list_repos`.
- **Skills:**
  - `spannercg` — teaches the agent and subagents when to query the code graph vs. built-in tools.
  - `spannercg-setup` — walks you through one-time connection setup to a shared Cloud Spanner instance or local Spanner Omni container.
- **Rules / context:** lightweight, conditional guidance (`rules/AGENTS.md` for Antigravity, `SPANNERCG.md` for Gemini CLI) that stays quiet in non-onboarded repositories.

## Prerequisites

- **Node.js** `22.16+` (or `24+`).
- For a team **Google Cloud Spanner** instance: `gcloud` authenticated with Application Default Credentials (`gcloud auth application-default login`) and `roles/spanner.databaseReader` on your team's Spanner instance.
- Or, for single-machine local use: a running **Spanner Omni** Docker container on `localhost:15000`.

## Installation

> **Preview:** Agent plugin packaging is currently in preview. For the standard CLI installation and setup guide, see the [main SpannerCG README](../README.md).

### Antigravity

```bash
agy plugin install https://github.com/cloudspannerecosystem/spannercg/plugin
```

### Claude Code

```bash
claude plugin marketplace add cloudspannerecosystem/spannercg
claude plugin install spannercg@spannercg
```

To avoid first-use approval prompts in Claude Code, allow the plugin's MCP tools (`mcp__plugin_spannercg_spannercg__*`) in your Claude settings.

### Codex

```bash
codex plugin marketplace add cloudspannerecosystem/spannercg
codex plugin add spannercg@spannercg
```

## One-time setup

After installing the plugin, ask your agent to **"Set up SpannerCG"** (or invoke `/spannercg-setup`). It will verify your credentials and connect this machine to your team's Spanner instance (or local Spanner Omni).

You can also run setup directly from your terminal (recommended in sandboxed environments like Codex):

```bash
npx -y @google-cloud/spannercg@0.1.17 connect
```

SpannerCG hot-reloads `~/.config/spannercg/config.json` automatically — no agent restart is required after connecting.

## Example prompts

- *"How does a payment request reach the database?"*
- *"What depends on `OrderService.reserve`, and what breaks if I change it?"*
- *"Which repositories are indexed on our SpannerCG instance?"*
- *"In `acme/inventory`, how does a stock reservation get released when an order is cancelled?"*

## Documentation & License

- Full documentation: [cloudspannerecosystem/spannercg](https://github.com/cloudspannerecosystem/spannercg)
- Licensed under the [MIT License](LICENSE).
