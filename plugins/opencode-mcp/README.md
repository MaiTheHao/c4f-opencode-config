# opencode-mcp

A lightweight, lifecycle-bound **MCP (Model Context Protocol)** server embedded
in the local OpenCode service (`opencode serve --service`) as an OpenCode
plugin, plus a thin **stdio proxy** for harnesses that only speak stdio.

External agent harnesses (Antigravity, Claude Code, Codex, Cursor, etc.) talk
to the running OpenCode daemon over **Streamable HTTP** at
`http://127.0.0.1:<port>/mcp` (default port `4097`) or spawn the proxy at
`plugins/opencode-mcp/bin/mcp-stdio.js`.

```
Harness ──Streamable HTTP──▶ 127.0.0.1:<port>/mcp  (OpenCode plugin)
   │                                │
   └─stdio (newline JSON-RPC)─▶ bin/mcp-stdio.js ──HTTP──┘
```

## Layout

| Path | Purpose |
| --- | --- |
| `index.js` | Plugin entry (`Plugin.define`, `setup(ctx)` → cleanup). |
| `src/config.js` | Env/option config, state-file path resolution. |
| `src/security.js` | `Host`/`Origin` allowlist, timing-safe Bearer/Basic auth. |
| `src/state-file.js` | Atomic `0600` state file read/write/remove. |
| `src/opencode-bridge.js` | Loopback HTTP bridge to OpenCode (`Basic opencode:<password>`). |
| `src/mcp-protocol.js` | MCP JSON-RPC methods, tools, `opencode://catalog` resource. |
| `src/http-server.js` | `127.0.0.1` HTTP listener, `POST`/`GET`/`DELETE /mcp`, SSE, `/health`. |
| `src/singleton.js` | Process-global ref-counted singleton across plugin locations. |
| `src/wait-engine.js` | Event-driven bounded wait with `notifications/progress`, progress snapshots, and limit enforcement. |
| `src/permission-guard.js` | Readonly profile, tool/path/command allowlists, static session rules + runtime evaluator. |
| `src/session-telemetry.js` | Session registry, elapsed/tool/token telemetry, approved-permission audit log. |
| `src/output-formatter.js` | `outputFormat` / `maxTextChars` formatting with bounded summaries. |
| `src/quota-handler.js` | Quota/rate-limit classification, hints, and fallback model parsing. |
| `src/tools/*.js` | The 6 MCP tools + `opencode://catalog` reader; `tools/shared.js` holds shared enrichment/validation helpers. |
| `bin/mcp-stdio.js` | Zero-dependency Node stdio ↔ Streamable HTTP proxy. |
| `test/*.test.js` | `node:test` unit/integration/security/stdio/live tests. |

## MCP surface

- Resource `opencode://catalog` (`application/json`): live models, agents, commands, skills, MCP servers.
- Tools: `opencode_catalog`, `opencode_run`, `opencode_send`, `opencode_command`, `opencode_session`, `opencode_batch`.
- Waiting tools accept `waitSeconds` (default `45`, max `300`, `0` = fire-and-return) and emit `notifications/progress` when a `progressToken` is supplied. On timeout they return `{ status: "running", sessionID, elapsedMs, pendingPermissions, hint, progressSnapshot }` instead of throwing.
- `opencode_session(action="wait")` accepts `sessionIDs[]` for batch waits and `returnOnFirstDone` to resolve on the first settled session.
- `opencode_catalog` defaults to a compact projection (`id`/`ref` plus `speedTier`, `latencyHint`, `recommendedFor`); pass `verbose: true` or `format: "full"` for names, modes, variants, normalized `reasoning`, and `supportsPersistent`. Persistent-capable models expose `#persistent` in their `ref` (including Responses API `disabled` effort) while compact output stays lean. Metadata comes from the upstream catalog when present, otherwise is derived heuristically from the model id/name.
- **Permission guard** (all session-creating tools): `readOnly` / `permissionProfile: "readonly"`, `allowedTools[]`, `allowedWritePaths[]`, `commandAllowlist[]` (regex). Readonly/tool/path constraints are injected as static session permission rules and also evaluated on runtime permission requests; the guard is stored with the session so later `opencode_session(action="wait")` calls inherit it.
- **Run limits**: `maxRunSeconds`, `idleTimeoutSeconds`, `maxSteps` on run/send/command/session-wait/batch (per-job overrides in batch). Limits are stored with the session, count from session start/last activity across repeated waits, and `maxRunSeconds` keeps a background timer that interrupts the session even after a short `waitSeconds` returns. Hitting a limit interrupts the session and returns partial text/tool data.
- **Telemetry**: settled results include `totalElapsedMs` (frozen at settle, including `error`), `toolCallCount`, `tokenUsage`, `changedFiles[]`, and `approvedPermissions[]`; `interrupt` returns `partialText`, `completedTools`, and `changedFiles`. `progressSnapshot` includes `lastCommandSnippet` (masked) alongside tool summaries.
- **Output formatting**: `outputFormat: "compact" | "full"` and `maxTextChars` on run/send/command/batch and all `opencode_session` responses (including messages and interrupt).
- **Quota fallback**: `fallbackModels[]` retries transparently on quota/rate-limit errors and reports `fallbackUsed` / `fallbackAttempts` (`opencode_run`, `opencode_batch`, and optionally `opencode_send` / `opencode_command` with `model`). `provider/model#persistent` refs parse and round-trip identically across all four tools.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `OPENCODE_MCP` | `1` | Set to `0` to disable the plugin. |
| `OPENCODE_MCP_PORT` | `4097` | Loopback HTTP port. |
| `OPENCODE_MCP_STRICT_PORT` | unset | `1` = fail instead of falling back to an ephemeral port when busy. |
| `OPENCODE_MCP_TOKEN` | random 32-byte hex | Bearer token clients must present. |
| `OPENCODE_MCP_ALLOWED_ORIGINS` | empty | Comma-separated exact `Origin` allowlist. |
| `OPENCODE_MCP_STATE_FILE` | `$XDG_STATE_HOME/opencode/mcp-server.json` or `~/.local/state/opencode/mcp-server.json` | Published endpoint + token file. |
| `OPENCODE_SERVICE_STATE_FILE` | `$XDG_STATE_HOME/opencode/service.json` or `~/.local/state/opencode/service.json` | OpenCode service info (Basic auth password). |
| `OPENCODE_MCP_DEFAULT_WAIT_SECONDS` | `45` | Default bounded wait (clamped `0..300`). |

Proxy-only env vars: `OPENCODE_MCP_URL` + `OPENCODE_MCP_TOKEN` override state
file discovery; otherwise the proxy reads `OPENCODE_MCP_STATE_FILE` (or the
default state file) on every connection attempt, so it picks up restarts and
rotated tokens automatically.

## Security model

- **Loopback only**: the HTTP server binds `127.0.0.1` exclusively.
- **Host allowlist**: `Host` must be `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>` (else `403`).
- **Origin policy**: absent/empty `Origin` is allowed; any present `Origin` must match `OPENCODE_MCP_ALLOWED_ORIGINS` exactly (else `403`).
- **Timing-safe auth** on `/mcp`: `Authorization: Bearer <token>` (or the OpenCode service password) or `Authorization: Basic base64("opencode:<servicePassword>")`. Missing/wrong auth → `401` with `WWW-Authenticate` challenge. `/health` is unauthenticated but Host/Origin checked and leaks no secrets.
- **State file permissions**: written atomically (temp file + rename, directory `0700`) with mode `0600`; removed on cleanup only if it still records this process's PID.
- Never log tokens or passwords.

### Self-recursion prevention (OpenCode must not load its own MCP server)

1. **Never register** the server in `~/.config/opencode/opencode.jsonc` (or any OpenCode MCP config).
2. **`ctx.mcp.transform` defense**: on every activation the plugin strips entries named `opencode-mcp` or pointing at its own loopback `/mcp` URL (`127.0.0.1`, `localhost`, `[::1]`).
3. **Protocol guard**: `initialize` with `params.clientInfo.name` equal to `"opencode"` (case-insensitive) is rejected with JSON-RPC error `-32600` and no session is created.
4. **Auth required**: `/mcp` always requires a valid Bearer/Basic credential even on loopback.
5. **Optional extra layer**: add a permission deny policy for the MCP server, e.g. `policies: [{ action: "mcp.use", resource: "opencode-mcp", effect: "deny" }]`.

## Client setup

Run `python3 cross-harness/sync.py --all` (or interactive TUI `python3 cross-harness/sync.py`)
to sync both the thin `SKILL.md` and the `opencode` MCP config into Claude Code,
Codex, and Antigravity (safely merging without overwriting other servers). Use
`--sync-mcp` for MCP only, or `--print-mcp` (alias `--mcp-config`) to print
ready-to-paste snippets with live URL/token from
`~/.local/state/opencode/mcp-server.json` without writing files.

> **Never** add `opencode` / `opencode-mcp` to `~/.config/opencode/opencode.jsonc`.
> Register it only in external harness configs.

Set `PROXY=/home/<you>/.config/opencode/plugins/opencode-mcp/bin/mcp-stdio.js`,
`STATE=~/.local/state/opencode/mcp-server.json`, and start with
`opencode service start` (or `opencode serve`).

### Antigravity — `~/.gemini/config/mcp_config.json`

Streamable HTTP:

```json
{
  "mcpServers": {
    "opencode": {
      "serverUrl": "http://127.0.0.1:4097/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Stdio proxy (works on any Antigravity build):

```json
{
  "mcpServers": {
    "opencode": {
      "command": "node",
      "args": ["/home/<you>/.config/opencode/plugins/opencode-mcp/bin/mcp-stdio.js"],
      "env": { "OPENCODE_MCP_STATE_FILE": "/home/<you>/.local/state/opencode/mcp-server.json" }
    }
  }
}
```

### Claude Code — `~/.claude.json` or project `.mcp.json`

Streamable HTTP:

```json
{
  "mcpServers": {
    "opencode": {
      "type": "http",
      "url": "http://127.0.0.1:4097/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

CLI: `claude mcp add --transport http opencode http://127.0.0.1:4097/mcp --header "Authorization: Bearer <token>"`

Stdio proxy:

```json
{
  "mcpServers": {
    "opencode": {
      "type": "stdio",
      "command": "node",
      "args": ["/home/<you>/.config/opencode/plugins/opencode-mcp/bin/mcp-stdio.js"],
      "env": { "OPENCODE_MCP_STATE_FILE": "/home/<you>/.local/state/opencode/mcp-server.json" }
    }
  }
}
```

CLI: `claude mcp add opencode --env OPENCODE_MCP_STATE_FILE="$HOME/.local/state/opencode/mcp-server.json" -- node "$PROXY"`

### Codex — `~/.codex/config.toml`

Streamable HTTP:

```toml
[mcp_servers.opencode]
url = "http://127.0.0.1:4097/mcp"
bearer_token_env_var = "OPENCODE_MCP_TOKEN"
```

Stdio proxy:

```toml
[mcp_servers.opencode]
command = "node"
args = ["/home/<you>/.config/opencode/plugins/opencode-mcp/bin/mcp-stdio.js"]
env = { OPENCODE_MCP_STATE_FILE = "/home/<you>/.local/state/opencode/mcp-server.json" }
```

### Cursor — `~/.cursor/mcp.json`

Streamable HTTP:

```json
{
  "mcpServers": {
    "opencode": {
      "url": "http://127.0.0.1:4097/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Stdio proxy:

```json
{
  "mcpServers": {
    "opencode": {
      "command": "node",
      "args": ["/home/<you>/.config/opencode/plugins/opencode-mcp/bin/mcp-stdio.js"],
      "env": { "OPENCODE_MCP_STATE_FILE": "/home/<you>/.local/state/opencode/mcp-server.json" }
    }
  }
}
```

## Stdio proxy behavior

- Newline-delimited JSON-RPC on stdin/stdout; diagnostics only on stderr.
- Discovers `OPENCODE_MCP_URL`+`OPENCODE_MCP_TOKEN` or the state file; sends `Authorization: Bearer`, `Accept: application/json, text/event-stream`, and `Mcp-Session-Id` after `initialize`.
- Caches the client's `initialize` params. On a failed request after a daemon restart (connection refused/fetch error, `401`, `404`) it re-reads the state file, transparently re-initializes + sends `notifications/initialized`, and retries the failed request once. The internal re-init response is consumed, not emitted.
- If the daemon is unavailable it returns JSON-RPC error `-32001` telling the harness to run `opencode service start` / `opencode serve`.
- Forwards SSE `data:` frames (`notifications/progress` and the final response) incrementally as newline-delimited JSON; supports JSON responses too.
- Client notifications are forwarded without emitting responses. On stdin EOF / `SIGINT` / `SIGTERM` it sends a best-effort `DELETE /mcp` and exits cleanly.

## Tests

```bash
# All MCP plugin tests (temp state/ports; never touches the real daemon)
node --test plugins/opencode-mcp/test/*.test.js

# Live daemon checks (opt-in; requires a running OpenCode service)
OPENCODE_MCP_LIVE=1 node --test plugins/opencode-mcp/test/live.test.js

# Python harness helpers
python3 -m py_compile cross-harness/sync.py
python3 cross-harness/sync.py --help
python3 cross-harness/sync.py --print-mcp

# Existing repo plugin tests (must stay green)
node --test plugins/c4f-plugin/test/*.test.js
node --test plugins/model-insights/tests/**/*.test.js
```
