# OpenCode HTTP API reference (used by `scripts/oc.py`)

All calls go through `opencode api <method> <path> [-d JSON]`, which discovers
the running OpenCode service, handles its password/auth, and prints the JSON
response. Do **not** construct raw URLs with hard-coded ports.

OpenAPI spec (live): `opencode api get /openapi.json`.

## Capability discovery

- `GET /api/model` → `{ location, data: [Model.Info] }`
  - `Model.Info`: `id`, `modelID`, `providerID`, `name`, `type`, `status`,
    `enabled`, `capabilities`, `variants: [{id, ...}]`, `limit`, `cost`,
    optional `experimental.defaultVariant`.
  - A model reference is `{"providerID", "id", "variant"?}` (CLI form
    `provider/model#variant`).
- `GET /api/agent` → `{ location, data: [Agent.Info] }`
  - `Agent.Info`: `id`, `name`, `mode` (`primary|subagent|all`), `hidden`,
    `description`, `model`, `permissions`.
- `GET /api/command` → `{ location, data: [{name, description}] }`.
- `GET /api/skill` → `{ location, data: [{id, name, description, autoinvoke,
  path, content}] }` (`content` is the SKILL.md body).
- `GET /api/mcp` → `{ location, data: [{name, status, title?, integrationID?}] }`;
  `status.status` is `connected|pending|disabled|failed|needs_auth` (optional
  `error`). `GET /api/mcp/resource` returns MCP resources/templates if needed.

## Sessions

- `POST /api/session` → `{ data: Session.Info }`
  - Body: `{ id?, parentID?, title?, agent?, model?: Model.Ref,
    location?: {directory}, metadata?, permissions?: Permission.Rule[] }`.
  - `permissions` rule: `{action, resource, effect}` where effect is
    `allow|deny|ask`. Wildcard allow:
    `[{"action":"*","resource":"*","effect":"allow"}]`.
  - `metadata` is opaque to OpenCode; the helper tags `origin=antigravity`.
- `GET /api/session?limit=&order=&search=&directory=&archived=&parentID=` →
  `{ data: [Session.Info], cursor }`.
- `GET /api/session/{id}` → `{ data: Session.Info }`.
- `PATCH /api/session/{id}` → update `title`, `metadata`, `permissions`,
  `archived`.
- `DELETE /api/session/{id}` — deletes session and child sessions.
- `GET /api/session/active` → `{ data: { "<sessionID>": {type:"running"} } }`.
- `POST /api/session/{id}/model` body `{model: Model.Ref}`.
- `POST /api/session/{id}/agent` body `{agent: "<id>"}`.
- `POST /api/session/{id}/fork` body `{before?: "<messageID>"}` → new session.
- `POST /api/session/{id}/command` → runs a registered slash command.
  - Body: `{ name, text, files?, agents?, skills?, delivery? }`.
  - `GET /api/command` lists commands (`init`, `review`, `goal`, `automation`, `swarm`, ...).
  - `/swarm` handler (plugin `c4f-plugin`): `swarm`/empty → status,
    `board [--channel X]` → board snapshot, `close` → close space, anything
    else → `ensureCoordinator(sessionID)` + injects the swarm owner prompt
    (`You are the swarm owner for space sw-...`, includes the task text).
  - **Important:** plain `POST .../prompt` text starting with `/swarm` is not
    parsed as a command; use `POST .../command` with `name: "swarm"`.
  - Command returns no message item; baseline a timestamp from the last
    message before calling it and wait for a newer `idle` message.
- `POST /api/session/{id}/interrupt` → `{interrupted: boolean}`.
- `POST /api/session/{id}/compact` body `{}` (async compaction inbox item).

## Messages and prompting

- `POST /api/session/{id}/prompt` → `{ data: Session.Inbox.User }`
  - Body: `{ text, files?: [{uri, name?, description?}], agents?, skills?,
    metadata?, delivery?: "steer"|"queue", resume?: boolean, id? }`.
  - File `uri`: `file://` URL on the server (file/dir/line range), `data:`
    URL, or `media:` reference. Helper converts local paths to `file://`.
  - Response contains `time.created`; pass it as the lower bound when polling
    for the new `idle` message.
  - Sending is asynchronous; the turn runs in the background.
- `GET /api/session/{id}/inbox` → `{ data: [...] }` pending/queued items.
- `GET /api/session/{id}/message?limit=&order=asc|desc&cursor=&type=` →
  `{ data: [Session.Message.Info], cursor }`.
  - Message types: `user`, `assistant`, `idle`, `system`, `skill`, `shell`,
    `compaction`, `synthetic`, `agentSelected`, `modelSelected`, etc.
  - Assistant `content[]` blocks: `{type:"text", text}`,
    `{type:"reasoning", text}`, `{type:"tool", name, state, ...}`.
  - `idle` message carries `outcome: succeeded|failed|interrupted` and
    optional `error`.
- Completion detection used by the helper: session not in
  `/api/session/active`, inbox empty, newest message is `idle`, and (for a
  fresh prompt) `idle.time.created >= prompt.time.created`.

## Permissions

- `GET /api/permission/request` → all pending requests:
  `{ data: [{id, sessionID, action, resources, save?, metadata?, message?}] }`.
- `GET /api/session/{id}/permission` → pending requests for one session.
- `POST /api/session/{id}/permission/{requestID}/reply`
  body `{ decision: "once"|"always"|"reject", message? }`.

## Helper command map

| `oc.py` command | API calls |
|---|---|
| `models` | `GET /api/model` |
| `agents` | `GET /api/agent` |
| `commands` | `GET /api/command` → `[{name, description}]` |
| `skills` / `skill ID` | `GET /api/skill` → `[{id, name, description, autoinvoke, path, content}]` |
| `mcp` / `mcps` | `GET /api/mcp` → `[{name, status, title?, integrationID?}]` (status: connected/pending/disabled/failed/needs_auth) |
| `catalog [--write]` | Fetch all five endpoints above in one call; `--write` updates SKILL.md snapshot + `references/opencode-catalog.{json,md}` |
| `sessions` | `GET /api/session` |
| `new` | `POST /api/session` |
| `send [--wait]` | `POST .../prompt`, poll active/inbox/messages/permissions |
| `command SID NAME [args] [--wait]` | `POST .../command` (slash commands such as `/swarm`), then wait |
| `run` | `POST /api/session` + prompt + wait |
| `batch FILE` | create + prompt every job, then one shared wait loop |
| `wait` | poll active, inbox, messages, permissions |
| `status` | `GET /api/session/{id}`, active, permissions, messages |
| `messages` | `GET /api/session/{id}/message` |
| `interrupt` | `POST /api/session/{id}/interrupt` |
| `set-model` / `set-agent` | `POST .../model` / `.../agent` |
| `fork` | `POST /api/session/{id}/fork` |
| `permissions [--reply ID once\|always\|reject]` | permission list/reply |
| `delete` | `DELETE /api/session/{id}` |

Exit codes: `0` success, `2` session outcome not `succeeded` (failed,
interrupted, timeout, error), `1` usage/driver error.
