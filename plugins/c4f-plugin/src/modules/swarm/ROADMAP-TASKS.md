# Swarm Tasks Roadmap: Local-First Issue UI → GitHub CI/CD

This document captures the durable task-ledger architecture and the staged path from
the in-session board to a repository-scoped issue tracker with GitHub CI/CD. The
guiding rule: **the task ledger is the source of truth, and every surface (tools,
local UI, CI) goes through `BoardService`, never raw SQLite.**

## Phase 1 — Durable Task Ledger & Authz Matrix (implemented in v4)

Storage (`SQLite schema v4`, owned by `adapters/storage-sqlite`):

- **`tasks`**: status lifecycle `draft → pending → ready → in_progress → review →
  completed | failed | cancelled`, priority, labels, acceptance criteria, owner,
  timestamps, `attempt_count`, `last_error`, `blocked_reason`, `version` (OCC),
  `source` (`local` | `github`), `external_ref`, and `metadata_json`.
- **`task_deps`**: normalized dependency DAG (reverse index for unblocking),
  cycle detection at creation; completion auto-unblocks `pending → ready`, while
  upstream `fail`/`cancel` propagate `upstream_<state>:<taskId>` as
  `blocked_reason`.
- **`task_events`**: append-only audit log with `actor_type` (`user` | `ui` |
  `owner` | `peer` | `ci` | `system`) so local humans, agents, and CI are
  distinguishable.
- **Non-pruning guarantee**: closed-space pruning never deletes a space that still
  owns tasks (`pruneClosedToNeverDeletesClosedSpacesWithTasks`), preserving durable
  work even while spaces remain session-scoped.
- **Transactional outbox (`wake_deliveries`)**: generic `delivery_key` (no board
  `seq` required) supports `task_ready` deliveries keyed `task:<id>:ready` with
  `payload: { taskId, title }`, enqueued in the same transaction as the mutation
  that made a task newly `ready` (accept, approve/complete unblock, reject, release).

Service (`core/board-tasks.js`): explicit, code-enforced authorization matrix —
never prompt-only.

| Operation | Owner (coordinator) | Peer (live member) |
| :--- | :--- | :--- |
| `create` | `accept: true` default, or `accept: false` draft | draft only (`accept: true` → `OWNERSHIP_DENIED`) |
| `accept` | allowed | `OWNERSHIP_DENIED` (`reason: owner_only`) |
| `approve` / `reject` / `cancel` | allowed | `OWNERSHIP_DENIED` |
| `claim` | allowed | allowed (atomic `ready → in_progress`) |
| `complete` / `fail` | allowed (coordinator override) | task `owner` only |
| `release` | allowed | task `owner` or direct parent of task `owner` |
| `list` / `get` | allowed | allowed (read-only also works on closed space) |

`swarm{action:"task", task_op, task?}` exposes the same operations to agents and
`boardService.tasks.*` / `boardService.taskAction()` expose a clean facade for a
future UI or CLI.

Pre-merge safety: `workspaceManager.inspectDetailed()` adds `aheadCount`,
`changedFiles`, `diffStat`, `mergeable`, and `conflictFiles`, surfaced through
`swarm{action:"inspect", name}`. `inspect` runs outside the per-space DB mutation
queue so slow git subprocesses never block board posts or task claims.

Status snapshots stay compact: `deliveries` appears only when pending/in-flight/dead
rows exist, `tasks` only when `total > 0`, and `stalled` only flags `working` members
idle past `LIMITS.stallThresholdMs` (default 5 min).

## Phase 2 — Local Swarm Issue UI (implemented in v3.8.0)

- **Dedicated local Web UI & CLI** (`adapters/issue-ui/{security,ui-assets,server}.js`
  and `plugins/c4f-plugin/bin/swarm-ui.js`, launched via `npm run swarm:ui`)
  consuming `BoardService` directly; no component reads/writes SQLite or calls hooks.
  Loopback-only (`127.0.0.1`), Host/Origin DNS-rebinding guards, timing-safe Bearer +
  `HttpOnly; SameSite=Strict` cookie + Synchronizer CSRF token, rate limiting, strict
  CSP nonce, and pure-DOM XSS-safe rendering.
- **Repo/Project-scoped persistent spaces** (`core/spaces.js`:
  `deriveProjectSpaceId`, `ensureProjectSpace`): deterministic `prj-<sha256[:16]>`
  spaces keyed by repo root so issues and history survive session churn, while
  session spaces (`sw-*`) remain backward compatible.
- **Human triage & review queue**: read `draft` tasks from peers, `accept`
  (owner/user only), inspect `diffStat`/`changedFiles`/`mergeable`/`conflictFiles`,
  and `approve` or `reject` (`reopen_to: ready | in_progress`) with feedback.
- **Serialized `task land` + Verify Gate** (`adapters/workspace-git/workspace.js`
  `land()`, `core/board-tasks.js` `task_op: "land"`): per-repo landing mutex,
  clean-root & `baseHead` CAS check, mergeability precheck, `git merge --no-edit`,
  server-allowlisted Verify Gate (`execFile`, `shell: false`) with automatic
  `git reset --hard` rollback on verification failure, and atomic DB completion +
  downstream DAG unblock.
- **Outbox `task_ready` delivery worker** (`core/wake-dispatch.js`
  `createDeliveryPump` + `retryDeadLetters`): drains `task_ready` outbox rows into
  live peers, skips obsolete already-claimed/cancelled tasks with zero phantom wakes,
  and supports UI dead-letter retry.

## Phase 3 — GitHub CI/CD Bridge (pending — long-term)

- **Bidirectional sync** on the existing `source` / `external_ref` columns with
  the partial unique index on `(space, source, external_ref)`: imported GitHub
  issues become local tasks (`source: "github"`), while local tasks can be pushed
  as issues. Updates reconcile by `external_ref` without duplicate rows.
- **Automatic branch push and Draft PR creation** when a task enters `review` or
  is approved (configurable): task `branch`/`commit_sha` link to the PR, and the
  PR URL is stored in metadata/external reference.
- **GitHub Actions webhook/poller** feeds results back into `task_events` with
  `actor_type: "ci"` (checks passed/failed, PR merged/closed, review comments),
  transitioning tasks through the same service and authz matrix as local actors
  (CI acts as a system actor, never as an owner shortcut).
- **Observability**: task status, delivery backlog, and stall warnings already
  surface through `swarm{action:"status"}` and `statusText`, so CI-driven changes
  and stuck work are visible in both the local UI and agent status.
