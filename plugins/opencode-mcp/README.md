# opencode-mcp

![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)
![Node.js ESM](https://img.shields.io/badge/Node.js-ESM-339933.svg)
![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%2B%20stdio-6f42c1.svg)

`opencode-mcp` embeds a lifecycle-bound **MCP (Model Context Protocol)** server
in the running local OpenCode service, and ships a thin **stdio proxy** for
harnesses that only speak stdio. It solves the problem of letting external agent
harnesses such as Claude Code, Codex, Antigravity, and Cursor talk to a live
OpenCode daemon through one local, permission-guarded interface instead of
launching separate processes or exposing OpenCode internals.

External clients connect to the embedded server over **Streamable HTTP** on
loopback (default `http://127.0.0.1:4097/mcp`), or spawn the stdio proxy, which
bridges newline-delimited JSON-RPC to the same loopback endpoint. The server is
bound to the OpenCode plugin lifecycle, so it appears and disappears with the
daemon and shares its state across plugin locations.

## Key capabilities

- **Loopback MCP endpoint** with Host/Origin allowlists and timing-safe Bearer
  or Basic authentication, plus an unauthenticated health check.
- **MCP tools and catalog resource** for discovering models, agents, commands,
  skills, and MCP servers; running prompts; sending messages; running commands;
  inspecting and waiting on sessions; and batching operations.
- **Bounded waiting** with progress notifications, timeout snapshots, batch
  session waits, and per-session wait overrides.
- **Permission guard** with a read-only profile, tool/path allowlists, and
  command allowlists enforced as session permission rules and at runtime.
- **Run limits and telemetry** covering elapsed time, tool calls, token usage,
  changed files, approved permissions, and active limits that survive repeated
  waits.
- **Output control and quota fallback**: compact or full output formatting,
  bounded text length, and transparent fallback model retries on quota or
  rate-limit errors, including persistent model variants.
- **Resilient stdio proxy** that discovers the running endpoint, reconnects and
  re-initializes after daemon restarts, forwards SSE progress frames, and exits
  cleanly on EOF or termination signals.
- **Self-recursion protection** so an OpenCode instance never loads its own MCP
  server back into itself.

## Documentation

See **[Setup, configuration, and client guide](SETUP.md)** for installation and
startup, environment variables, the full security model, self-recursion
prevention, client configuration snippets for Antigravity, Claude Code, Codex,
and Cursor, the complete MCP tool and behavior reference, stdio proxy behavior,
and test commands.
