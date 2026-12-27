# C4F OpenCode Config

**OpenCode 2.x configuration bundle for development and research — agents, skills, plugins, and supporting tools.**

[![OpenCode 2.x](https://img.shields.io/badge/OpenCode-2.x-1f6feb?style=for-the-badge)](https://opencode.ai)
[![Version](https://img.shields.io/badge/version-3.5.0-2ea043?style=for-the-badge)](package.json)
[![MIT License](https://img.shields.io/badge/license-MIT-yellow?style=for-the-badge)](LICENSE)
[![Install guide](https://img.shields.io/badge/install-guide-8957e5?style=for-the-badge)](INSTALLATION.md)

**[Install & update](INSTALLATION.md)**

---

## Overview

**C4F OpenCode Config** is an OpenCode 2.x configuration bundle containing specialized agents, process skills, native plugins, and tools for development and research. The configuration is organized to:

- split work into **parallel waves** or **evidence-checked research sessions**;
- reuse subagent sessions and select models based on configuration recommendations and runtime data;
- search code/docs, track models, and update the configuration safely.

## Key features

- **Peer-to-peer swarm** — agents coordinate through the board and direct messages, with synchronization tools (`swarm`, `post_message`, `read_board`, `swarm_wait`), `/swarm` command, and session-created `swarm/<id>` agents. Setup is RAM-only; the board database and git shared-root work resolve lazily on first `/swarm` activation, and the four swarm tools are only visible to active swarm members.
- **Preconfigured agent set** — agents for planning, part-by-part execution, and review; research agents that split tasks, gather sources, and verify conclusions; specialized agents for analysis, critique, review, worker, and web research.
- **Code/docs search** — `code_retrieval` tool using Tree-sitter AST + BM25 over a SQLite FTS5 index, supporting Java, TypeScript/JavaScript, Python, YAML, Markdown, JSON, HTML, CSS, and XML.
- **Bundled plugins** — `c4f-plugin` provides six modules under one registry: `decision` (Decision Port API), `code-retrieval`, `update-check`, `model-insights` (system-context recommendations + compact read-only runtime model queries), `context-metrics` (`context_status` and `context_metric` read-only session metrics), and `swarm`; `opencode-mcp` embeds an MCP server in the OpenCode service lifecycle for external harnesses.
- **Leaf-aware context pipeline** — one `context` hook composes fixed slots; leaf subagents receive no `<model_recommendations>` block, no `model_insights` tool schema, and no update-check advisory (they keep `code_retrieval`).
- **Supporting skills** — `agent-team` orchestrates subagents and reuses sessions; `c4f-agent-optimize` audits/refactors agent configuration. Session metrics live in the native `context_status` / `context_metric` plugin tools.
- **Safe install and update** — a single command bootstraps/updates the config and skills repo; fast-forward only and stops when local changes are detected and need handling.

## Components & documentation

- **Install, download/update, local configuration, and troubleshooting:** [INSTALLATION.md](INSTALLATION.md)
- **`c4f-plugin` plugin** (six modules: decision, code-retrieval, update-check, model-insights, context-metrics, swarm): [plugins/c4f-plugin/README.md](plugins/c4f-plugin/README.md)
- **`opencode-mcp` plugin** (embedded MCP server + stdio proxy): [plugins/opencode-mcp/README.md](plugins/opencode-mcp/README.md)

## License

Released under the [MIT](LICENSE) license © MaiTheHao.
