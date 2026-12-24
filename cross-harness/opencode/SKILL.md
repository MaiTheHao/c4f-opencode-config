---
name: opencode
description: >-
  Delegate work to a local OpenCode agent over the opencode MCP server. Use
  whenever the user mentions OpenCode ("delegate to opencode", "use opencode"),
  asks for an OpenCode-only model, variant, agent, skill, or slash command
  (e.g. /swarm), wants parallel batch runs, or continues a sessionID.
---

# OpenCode MCP Orchestrator

Use the `opencode` MCP tools (Streamable HTTP or stdio proxy); never call OpenCode HTTP APIs directly or invent IDs.

- **Delegate vs. stay native**: delegate when the user asks for OpenCode, an OpenCode-only model/variant/agent/skill, `/swarm` or another slash command, parallel batch work, or continuing a `sessionID`; stay native for trivial edits, quick lookups, or general work where OpenCode adds no capability—even inside a batch wave, handle tiny edits (<10 lines) natively or bundle them.
- **Discover first**: read `opencode://catalog` (or call `opencode_catalog`) before choosing models, agents, commands, or skills; the catalog is compact by default, so pass `verbose: true` only when full metadata (name/mode/variants) is needed.
- **Use catalog IDs, not display names**: always pass catalog `id` values such as `agent: "general"` (lowercase), never display `name` values; use `provider/model#variant` with catalog refs.
- **Quota/rate limits**: pass `fallbackModels` upfront on large or free-tier runs; on `quotaExceeded: true`, honor `retryAfterSeconds` and never retry silently.
- **Defaults and commands**: default to `agent: "general"` unless the user requests another catalog agent; use `opencode_command` (never `opencode_send`) for `/swarm` and other registered slash commands.
- **Run shapes**: use `opencode_run` for new work, `opencode_send` for follow-ups, and `opencode_batch` for parallel jobs.
- **Parallel & scope discipline**: for `opencode_batch`, assign disjoint file scopes (enforce with `allowedWritePaths`) and set `readOnly: true` for audits; pass exact target paths and shared constraints in prompts (or `files`) to avoid redundant exploration, cap runaway loops with `maxSteps`, and use `outputFormat: "compact"` on large fan-outs.
- **Sessions**: always report the returned `sessionID` to the user and reuse it for follow-ups.
- **Bounded waits**: keep `waitSeconds` below the MCP client timeout (default 45s, `<=120s`); on `status: "running"`, resume with `opencode_session(action="wait", sessionID=...|sessionIDs=...)` or `action="status", sessionID=...` instead of restarting the work.
- **Safety**: always pass an explicit absolute `dir`. Set `allowAll: true` only when the user authorized autonomous edits/commands in that workspace.
- **Permissions**: on `permission_required`, resolve via `opencode_session(action="approve"|"reject", sessionID=...)`.
- **No silent retries**: on `failed` or `interrupted`, report `sessionID` and `error`; never silently retry.
