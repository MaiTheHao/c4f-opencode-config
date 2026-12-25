# opencode-mcp setup, configuration, and client guide

[Back to README](README.md)

This guide covers architecture, installation and startup, configuration,
security, client setup, the MCP surface, stdio proxy behavior, and tests for
`opencode-mcp`.

## Architecture flow

```text
Harness --Streamable HTTP--> 127.0.0.1:<port>/mcp  (MCP server in OpenCode plugin)
   |
   +--stdio (newline JSON-RPC)--> stdio proxy --HTTP--> same loopback endpoint
```

The MCP server is created and cleaned up with the OpenCode plugin lifecycle.
External harnesses either connect directly over Streamable HTTP or launch the
stdio proxy, which translates stdio JSON-RPC into HTTP requests against the
running daemon.

## Setup and installation

The plugin is loaded by OpenCode as a local plugin and is enabled by default.
Start the OpenCode service or server before connecting clients:

```bash
opencode service start
# or
opencode serve
```

Set the proxy and state locations used by client configurations:

```bash
PROXY=~/.config/opencode/plugins/opencode-mcp/bin/mcp-stdio.js
STATE=~/.local/state/opencode/mcp-server.json
```

### Sync helper

Run the cross-harness sync helper to install both the thin `SKILL.md` and the
`opencode` MCP configuration into Claude Code, Codex, and Antigravity, merging
without overwriting other servers:

```bash
python3 cross-harness/sync.py --all
```

Use `python3 cross-harness/sync.py` for the interactive menu, `--sync-mcp` for
MCP configuration only, or `--print-mcp` (alias `--mcp-config`) to print
ready-to-paste snippets with the live URL and token from
`~/.local/state/opencode/mcp-server.json` without writing files.

> **Never** add `opencode` or `opencode-mcp` to
> `~/.config/opencode/opencode.jsonc` or any other OpenCode MCP
> configuration. Register it only in external harness configurations.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `OPENCODE_MCP` | `1` | Set to `0` to disable the plugin. |
| `OPENCODE_MCP_PORT` | `4097` | Loopback HTTP port. |
| `OPENCODE_MCP_STRICT_PORT` | unset | `1` = fail instead of falling back to an ephemeral port when busy. |
| `OPENCODE_MCP_TOKEN` | random 32-byte hex | Bearer token clients must present. |
| `OPENCODE_MCP_ALLOWED_ORIGINS` | empty | Comma-separated exact `Origin` allowlist. |
| `OPENCODE_MCP_STATE_FILE` | `$XDG_STATE_HOME/opencode/mcp-server.json` or `~/.local/state/opencode/mcp-server.json` | Published endpoint and token file. |
| `OPENCODE_SERVICE_STATE_FILE` | `$XDG_STATE_HOME/opencode/service.json` or `~/.local/state/opencode/service.json` | OpenCode service information, including the Basic auth password. |
| `OPENCODE_MCP_DEFAULT_WAIT_SECONDS` | `45` | Default bounded wait, clamped to `0..300`. |

Proxy-only environment variables: `OPENCODE_MCP_URL` and `OPENCODE_MCP_TOKEN`
override state-file discovery. Otherwise the proxy reads
`OPENCODE_MCP_STATE_FILE` or the default state file on every connection
attempt, so it picks up daemon restarts and rotated tokens automatically.

## Security model

- **Loopback only**: the HTTP server binds `127.0.0.1` exclusively.
- **Host allowlist**: `Host` must be `127.0.0.1:<port>`, `localhost:<port>`, or
  `[::1]:<port>`, otherwise the request is rejected with `403`.
- **Origin policy**: an absent or empty `Origin` is allowed; any present
  `Origin` must match `OPENCODE_MCP_ALLOWED_ORIGINS` exactly, otherwise the
  request is rejected with `403`.
- **Timing-safe authentication** on `/mcp`:
  `Authorization: Bearer <token>` (or the OpenCode service password), or
  `Authorization: Basic base64("opencode:<servicePassword>")`. Missing or wrong
  credentials return `401` with a `WWW-Authenticate` challenge. `/health` is
  unauthenticated, but Host and Origin checks still apply and no secrets are
  leaked.
- **State file permissions**: written atomically with a temporary file and
  rename inside a `0700` directory and mode `0600`; removed during cleanup only
  when the file still records this process's PID.
- Tokens and passwords are never logged.

### Self-recursion prevention

OpenCode must not load its own MCP server:

1. **Never register** the server in `~/.config/opencode/opencode.jsonc` or any
   OpenCode MCP configuration.
2. **Plugin MCP transform defense**: on every activation the plugin removes MCP
   entries named `opencode-mcp` or pointing at its own loopback `/mcp` URL
   (`127.0.0.1`, `localhost`, or `[::1]`).
3. **Protocol guard**: `initialize` requests whose `params.clientInfo.name` is
   `"opencode"` (case-insensitive) are rejected with JSON-RPC error `-32600`
   and no session is created.
4. **Authentication required**: `/mcp` always requires a valid Bearer or Basic
   credential, even on loopback.
5. **Optional extra layer**: add a permission deny policy for the MCP server,
   for example
   `policies: [{ action: "mcp.use", resource: "opencode-mcp", effect: "deny" }]`.

## Client setup

Set:

```bash
PROXY=/home/<you>/.config/opencode/plugins/opencode-mcp/bin/mcp-stdio.js
STATE=~/.local/state/opencode/mcp-server.json
```

Start the daemon with `opencode service start` (or `opencode serve`) before
connecting a client.

### Antigravity

Configuration location: `~/.gemini/config/mcp_config.json`.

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

Stdio proxy, which works on any Antigravity build:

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

### Claude Code

Configuration locations: `~/.claude.json` or project `.mcp.json`.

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

CLI:

```bash
claude mcp add --transport http opencode http://127.0.0.1:4097/mcp --header "Authorization: Bearer <token>"
```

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

CLI:

```bash
claude mcp add opencode --env OPENCODE_MCP_STATE_FILE="$HOME/.local/state/opencode/mcp-server.json" -- node "$PROXY"
```

### Codex

Configuration location: `~/.codex/config.toml`.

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

### Cursor

Configuration location: `~/.cursor/mcp.json`.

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

## MCP surface

- Resource `opencode://catalog` (`application/json`): live models, agents,
  commands, skills, and MCP servers.
- Tools: `opencode_catalog`, `opencode_run`, `opencode_send`,
  `opencode_command`, `opencode_session`, `opencode_batch`.
- Waiting tools accept `waitSeconds` (default `45`, maximum `300`, `0` means
  fire and return) and emit `notifications/progress` when a `progressToken` is
  supplied. On timeout they return
  `{ status: "running", sessionID, elapsedMs, pendingPermissions, hint, progressSnapshot }`
  instead of throwing.
- `opencode_session(action="wait")` accepts `sessionIDs[]` for batch waits and
  `returnOnFirstDone` to resolve on the first settled session.
- `opencode_catalog` defaults to a compact projection (`id`/`ref` plus
  `speedTier`, `latencyHint`, `recommendedFor`); pass `verbose: true` or
  `format: "full"` for names, modes, variants, normalized `reasoning`, and
  `supportsPersistent`. Persistent-capable models expose `#persistent` in their
  `ref` (including Responses API `disabled` effort) while compact output stays
  lean. Metadata comes from the upstream catalog when present; otherwise it is
  derived heuristically from the model id or name.
- **Permission guard** (all session-creating tools): `readOnly` /
  `permissionProfile: "readonly"`, `allowedTools[]`, `allowedWritePaths[]`, and
  `commandAllowlist[]` (regex). Read-only, tool, and path constraints are
  injected as static session permission rules and also evaluated on runtime
  permission requests. The guard is stored with the session, so later
  `opencode_session(action="wait")` calls inherit it.
- **Run limits**: `maxRunSeconds`, `idleTimeoutSeconds`, and `maxSteps` on
  run, send, command, session wait, and batch tools (with per-job overrides in
  batch). Limits are stored with the session, count from session start or last
  activity across repeated waits, and `maxRunSeconds` keeps a background timer
  that interrupts the session even after a short `waitSeconds` returns. Hitting
  a limit interrupts the session and returns partial text and tool data.
- **Telemetry**: settled results include `totalElapsedMs` (frozen at settle,
  including `error`), `toolCallCount`, `tokenUsage`, `changedFiles[]`, and
  `approvedPermissions[]`. `interrupt` returns `partialText`, `completedTools`,
  and `changedFiles`. `progressSnapshot` includes `lastCommandSnippet` (masked)
  alongside tool summaries.
- **Output formatting**: `outputFormat: "compact" | "full"` and `maxTextChars`
  are supported on run, send, command, and batch tools and on all
  `opencode_session` responses, including messages and interrupt.
- **Quota fallback**: `fallbackModels[]` retries transparently on quota or
  rate-limit errors and reports `fallbackUsed` and `fallbackAttempts` on
  `opencode_run`, `opencode_batch`, and optionally `opencode_send` or
  `opencode_command` when `model` is supplied. `provider/model#persistent`
  references parse and round-trip identically across all four tools.

## Stdio proxy behavior

- Newline-delimited JSON-RPC on stdin and stdout; diagnostics go to stderr
  only.
- Discovers `OPENCODE_MCP_URL` plus `OPENCODE_MCP_TOKEN`, or the state file;
  sends `Authorization: Bearer`, `Accept: application/json, text/event-stream`,
  and `Mcp-Session-Id` after `initialize`.
- Caches the client's `initialize` parameters. After a failed request following
  a daemon restart (connection refused or fetch error, `401`, `404`), it
  re-reads the state file, transparently re-initializes and sends
  `notifications/initialized`, then retries the failed request once. The
  internal re-initialization response is consumed and not emitted.
- If the daemon is unavailable, returns JSON-RPC error `-32001` telling the
  harness to run `opencode service start` or `opencode serve`.
- Forwards SSE `data:` frames (`notifications/progress` and the final response)
  incrementally as newline-delimited JSON, and supports JSON responses too.
- Client notifications are forwarded without emitting responses. On stdin EOF,
  `SIGINT`, or `SIGTERM`, sends a best-effort `DELETE /mcp` and exits cleanly.

## Tests

```bash
# Type-check both plugin entrypoints (replaces the old tsc --noEmit; there is no TS/tsconfig)
npm run typecheck

# All MCP plugin tests (temporary state and ports; never touches the real daemon)
node --test "plugins/opencode-mcp/test/*.test.js"

# Live daemon checks (opt-in; requires a running OpenCode service)
OPENCODE_MCP_LIVE=1 node --test "plugins/opencode-mcp/test/live.test.js"

# Python harness helpers
python3 -m py_compile cross-harness/sync.py
python3 cross-harness/sync.py --help
python3 cross-harness/sync.py --print-mcp

# Other repository plugin tests (must stay green; model-insights is now a c4f-plugin module)
node --test "plugins/c4f-plugin/test/**/*.test.js"
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s plugins/c4f-plugin/test -p "test_*.py"
```

The former standalone `plugins/model-insights` plugin no longer exists; its tests live under
`plugins/c4f-plugin/test/model-insights/**` and run with the recursive `c4f-plugin` command above.
