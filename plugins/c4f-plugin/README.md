# c4f-plugin

[![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-1f6feb?style=for-the-badge)](https://opencode.ai)
[![Node.js ESM](https://img.shields.io/badge/Node.js-ESM-339933?style=for-the-badge)](https://nodejs.org)
[![Python 3](https://img.shields.io/badge/Python-3-3776AB?style=for-the-badge)](https://www.python.org)

OpenCode plugin for C4F repository hygiene. One plugin registers five modules behind a single
ordered registry (`decision`, `codeRetrieval`, `updateCheck`, `modelInsights`, `swarm`) and a single
context pipeline, so multi-agent work stays coordinated, project code/docs stay searchable, the
configuration stays up to date, and model recommendations reach orchestrators without taxing leaf
subagents.

## What it provides

- **Swarm coordination** (`swarm`) - peer-to-peer board, spaces, wake dispatch, role instructions,
  and custom agent definitions with permission rules. Setup is RAM-only; the SQLite board and shared
  root resolve lazily on first `/swarm` activation, and the four swarm tools are hidden from
  non-members. See [Swarm agents](src/modules/swarm/agents/README.md).
- **Code and documentation retrieval** (`code-retrieval`) - a native `code_retrieval` tool for
  finding relevant code and docs across workspaces, backed by a bundled Python FTS5 indexer.
- **Update advisories** (`update-check`) - a background check of the C4F config repos that tells an
  eligible main session once when a repo is behind, without blocking startup, rewriting the system
  prompt, or advising leaf subagents.
- **Model insights / recommendations** (`model-insights`) - merged into this plugin (the separate
  `plugins/model-insights` plugin was removed in v3.5). Injects a deterministic
  `<model_recommendations>` block for orchestrator/dispatching agents and offers the read-only
  `model_insights` tool with TTL caching, timeout, stale-row retention, and compact output; leaf
  subagents receive neither the block nor the tool schema.
- **Decision Port API** (`decision`) - a code-only API for decision models with provider routing,
  fallback chains, and cooldowns; it adds no tools, commands, or servers. See
  [Decision module](src/modules/decision/README.md).

## Setup and reference

Installation, the canonical naming/alias table, per-module options and behavior, state paths and
legacy fallbacks, experimental API conventions, and development/test commands are documented in
[SETUP.md](SETUP.md).
