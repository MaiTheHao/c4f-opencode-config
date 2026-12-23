# c4f-plugin

[![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-1f6feb?style=for-the-badge)](https://opencode.ai)
[![Node.js ESM](https://img.shields.io/badge/Node.js-ESM-339933?style=for-the-badge)](https://nodejs.org)
[![Python 3](https://img.shields.io/badge/Python-3-3776AB?style=for-the-badge)](https://www.python.org)

OpenCode plugin for C4F repository hygiene. It keeps multi-agent work coordinated, makes project
code and documentation searchable, warns when the C4F configuration is behind upstream, and gives
plugin modules a single entry point for decision-model calls.

## What it provides

- **Swarm coordination** - peer-to-peer board, spaces, wake dispatch, role instructions, and
  custom agent definitions with permission rules. See [Swarm agents](src/modules/swarm/agents/README.md).
- **Code and documentation retrieval** - a native `code_retrieval` tool for finding relevant code
  and docs across workspaces.
- **Update advisories** - a background check of the C4F config repos that tells a session once when
  a repo is behind, without blocking startup or rewriting the system prompt.
- **Decision Port API** - a code-only API for decision models with provider routing, fallback
  chains, and cooldowns; it adds no tools, commands, or servers. See [Decision module](src/modules/decision/README.md).

## Setup and reference

Installation, per-module options and behavior, experimental API conventions, and development/test
commands are documented in [SETUP.md](SETUP.md).
