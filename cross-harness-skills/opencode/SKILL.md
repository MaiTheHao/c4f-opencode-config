---
name: opencode
description: >-
  Delegate work to local OpenCode agents and manage OpenCode sessions via
  `scripts/oc.py`. Use whenever the user mentions OpenCode (or "giao cho
  opencode", "dùng opencode"), asks for an OpenCode-only model, variant, custom
  agent, skill, or slash command (e.g. `/swarm`), wants parallel `batch` runs
  through OpenCode, or needs to continue or inspect an existing OpenCode
  `sessionID`.
---

# OpenCode Orchestrator

Drive the local OpenCode service through `scripts/oc.py`, which wraps `opencode api`. Never call HTTP endpoints directly, hard-code ports, or read OpenCode DBs/config files.

```bash
python3 ~/.gemini/config/skills/opencode/scripts/oc.py --help
```

(On Windows PowerShell: `python "$env:USERPROFILE\.gemini\config\skills\opencode\scripts\oc.py" --help`. Requires `opencode` on `PATH` or `OPENCODE_BIN` and a running service via `opencode service status` / `opencode serve`.)

## When to use OpenCode vs. native Antigravity tools

- **Use OpenCode** when the user explicitly requests OpenCode, targets an OpenCode-only model/variant, asks for a specific OpenCode agent, OpenCode slash command (e.g. `/swarm`), or OpenCode skill, or continues an existing OpenCode `sessionID`.
- **Stay native** (direct tools or `invoke_subagent`) for trivial edits, quick file lookups, or general delegation when OpenCode adds no specific model/agent/capability benefit.

## Antigravity execution rules

- **Literal command paths**: invoke `python3 ~/.gemini/config/skills/opencode/scripts/oc.py ...` directly (avoid `OC=...` / `$OC` expansions) so shell commands remain prefix-matchable for approval.
- **Sandbox fallback**: try `run_command` sandboxed first (`BypassSandbox: false`). If `opencode api` fails with `EROFS: read-only file system, mkdir '.../.config/opencode'` or cannot reach the local service, retry that single `oc.py` call with `BypassSandbox: true` and the identical `toolSummary`.
- **Async / no polling**: for long-running `run`, `batch`, `send --wait`, or `command ... swarm --wait` calls, set `NotificationTimeoutSeconds` on `run_command` and let reactive wakeup resume you. Never poll in a loop or sleep in the shell.
- **Always pass `--json`** when parsing `sessionID`, `outcome`, `text`, or `error` programmatically.

## Workflow

1. **Read the embedded catalog snapshot first** (below) to avoid an extra discovery round-trip. Never invent model, variant, agent, command, or skill IDs. Only run `catalog --write` (or `models` / `agents` / `commands` / `skills` / `mcp`) if the snapshot is stale, missing a newly added capability, or the API rejects an ID.
2. **Choose the right shape**:
   - `run` — one-shot session + prompt + wait.
   - `send <SID> --wait` — follow-up or steer an existing session.
   - `batch <jobs.json>` — parallel fan-out across independent sessions.
   - `command <SID> <NAME> ...` — invoke a registered slash command (such as `/swarm`).
3. **Track `sessionID`**: capture it from every JSON result, include it in your reply to the user, and reuse it for follow-ups. On `wait` timeout, the session keeps running in the background — resume with `status` or `wait` instead of restarting.

Model syntax: `provider/model#variant` (variant optional; use only variants listed in the catalog). **Default to `--agent general` unless the user explicitly asks for another agent** (do not pick specialized agents on your own; only select another agent ID from the catalog when requested).

## Core commands

```bash
# One-shot (--prompt-file FILE or - for stdin; repeat --file PATH to attach)
python3 ~/.gemini/config/skills/opencode/scripts/oc.py run \
  --dir /abs/repo --title "short label" --agent general \
  --model "provider/model#variant" --timeout 900 --json "Task prompt."

# Continue/steer (omit --wait to queue; --delivery steer|queue, --no-resume)
python3 ~/.gemini/config/skills/opencode/scripts/oc.py send ses_abc123 \
  --wait --timeout 600 --json "Follow-up."

# Parallel batch (array of {id, title, text|prompt_file, dir, agent, model, files, skills, delivery, allow_all, answer, metadata})
python3 ~/.gemini/config/skills/opencode/scripts/oc.py batch jobs.json \
  --timeout 900 --interval 1 --json

# Slash command (MUST use `command`, not `send` — `session.prompt` treats "/swarm ..." as plain text)
python3 ~/.gemini/config/skills/opencode/scripts/oc.py command ses_abc123 swarm \
  --wait --timeout 1800 --json "Split task X across workers and synthesize."
python3 ~/.gemini/config/skills/opencode/scripts/oc.py command ses_abc123 swarm \
  --wait --json "status"   # or board | close

# Attach an OpenCode skill explicitly when requested
python3 ~/.gemini/config/skills/opencode/scripts/oc.py run \
  --dir /abs/repo --agent general --model "provider/model#variant" \
  --skill <skill-id> --allow-all --json "Task prompt."
```

**Why `command` matters for slash commands:**
- `POST .../prompt` (`send` / `run`) passes `/swarm ...` as plain user text with no coordinator prompt.
- `POST .../command` (`oc.py command SID NAME ...`) runs the registered handler (for `/swarm`, it creates/attaches the swarm space and injects the coordinator prompt). Use `send` only for normal follow-ups inside an already-active swarm.
- Swarm sessions are long-running and quota-heavy: use `--allow-all` only when authorized, give a generous `--timeout` (or omit `--wait` and call `wait SID` later), and run `command SID swarm --wait --json "close"` when finished.

**Result contract:** exit `0` = `succeeded`, exit `2` = not succeeded (inspect `outcome`: `failed|interrupted|timeout|error` and `error`), exit `1` = CLI/driver error. Key fields: `sessionID`, `outcome`, `text`, `model`, `agent`, `directory`, `elapsedMs`.

For parallel writers in `batch`, prefer disjoint directories or coordinate strict file ownership in prompts. Top-level flags (`--dir`, `--agent`, `--model`, `--allow-all`, `--approve`, `--approve-always`, `--reject`) set batch defaults.

| Command | Purpose |
|---|---|
| `sessions [--directory DIR] [--search Q] [--limit N] [--json]` | List sessions |
| `new --dir DIR --agent A --model P/M#V [--title T] [--allow-all] [--json]` | Create idle session |
| `command SID NAME [text...] [--wait] [--json]` | Invoke slash command (`POST .../command`), e.g. `swarm task\|status\|board\|close` |
| `run ... [--skill ID]` / `send SID ... [--skill ID]` | Delegate prompt with optional OpenCode skill(s) |
| `status SID... [--json]` | Active flag, pending permissions, last reply |
| `wait SID... [--timeout S] [--approve\|--approve-always\|--reject] [--json]` | Block until idle/timeout |
| `messages SID [--last N] [--type assistant\|user\|all] [--json]` | Read session messages |
| `interrupt SID` | Stop running turn |
| `set-model SID P/M#V` / `set-agent SID AGENT` | Switch for next turn |
| `fork SID [--before MSG_ID]` | Fork session |
| `permissions [SID]` / `permissions SID --reply REQ_ID once\|always\|reject` | Inspect/answer permissions |
| `models` / `agents [--all]` / `commands` / `skills [--brief\|--full]` / `skill ID` / `mcp` | Discover individual OpenCode capabilities |
| `catalog [--write] [--json]` | One-shot discovery; `--write` refreshes the snapshot below and `references/opencode-catalog.{json,md}` |
| `delete SID...` | Delete (only when asked or cleaning your own test sessions) |

## OpenCode catalog port

`oc.py catalog --write` refreshes the snapshot below alongside [references/opencode-catalog.md](./references/opencode-catalog.md) and `references/opencode-catalog.json`. Keep the `OPENCODE-CATALOG` markers intact so future refreshes update this block in place.

<!-- OPENCODE-CATALOG:START -->
## OpenCode catalog snapshot

_Generated 2026-12-21 14:17:14 by `oc.py catalog --write`. Refresh when OpenCode configuration changes._

### Commands
- `/init` — guided AGENTS.md setup
- `/review` — review changes [commit|branch|pr], defaults to uncommitted
- `/goal` — keep working until an objective is met [pause|resume|clear]
- `/automation` — create an automation, or list, update, pause, resume and delete this project's automations
- `/swarm` — Manage the swarm: /swarm <task> starts or continues work, /swarm status and /swarm board show the space, /swarm close closes the current space.

### Agents
- `build` [primary] — The default agent. Executes tools based on configured permissions.
- `general` [subagent] — General-purpose agent for researching complex questions and executing multi-step tasks. Use this agent to execute multiple units of work in parallel.
- `explore` [subagent] — Read-only search agent for broad searches, when an answer means looking across many files, directories, or naming conventions and you only need the conclusion,…
- `compaction` [primary, hidden] — 
- `title` [primary, hidden] — 
- `summary` [primary, hidden] — 
- `plan` [primary] — Read-only agent for exploring the codebase and planning work before implementation.
- `research/research-high` [primary] — Master research orchestrator. Pure coordination: never searches or fetches itself. Scopes, plans (user-approved), dispatches research units in waves, runs pair…
- `research/research-medium` [primary] — Delegating research orchestrator. Never searches or fetches itself. Plans, dispatches research units, runs one selective independent audit, synthesizes. Use fo…
- `research/sub/auditor` [subagent] — auditor: independent audit of research claims; does not produce the research it audits. Route: deep-research (`SKEPTIC`) | document-research (`VERIFY`). INPUT:…
- `research/sub/researcher` [subagent] — researcher: gathers evidence for ONE research unit and returns a `ResearchUnitReport`; does not audit its own work. Route: deep-research (`fast` depth: documen…
- `research/sub/scout` [subagent] — scout: web reconnaissance; maps territory and returns tagged sub-questions, never answers them. Route: exploration. INPUT: UNIT; Angle; Question; Depth (opt);…
- `slaves/builder` [primary] — Autonomous execution orchestrator. Accepts any executable request (direct prompt, spec, or approved blueprint), splits work into conflict-free parallel waves a…
- `slaves/builder/reviewer` [subagent] — slaves/builder/reviewer: Review the working-tree diff against Goal/Acceptance and return a verdict. Route: EXEC = run build/tests, report exit status, totals a…
- `slaves/builder/scout` [subagent] — slaves/builder/scout: Fast read-only probe of files, symbols and direct dependencies before wave splitting. Route: Boundary probe before splitting work into wa…
- `slaves/builder/worker` [subagent] — slaves/builder/worker: Execute ONE code unit from the self-contained payload sent by slaves/builder. Route: Implement a well-specified feature or bug-fix unit.…
- `slaves/planner` [primary] — Adversarial planner for ambiguous, risky, or complex work. Grounds claims in codebase and external evidence, stress-tests designs against rivals and critics, a…
- `slaves/planner/analyzer` [subagent] — slaves/planner/analyzer: Trace code read-only and return file:line evidence. Route: Deep codebase exploration: locate files, functions, project structure, veri…
- `slaves/planner/critic` [subagent] — slaves/planner/critic: Attack a design or plan BEFORE implementation and return evidence-backed findings. Route: static-audit of designs and plans (different m…
- `slaves/planner/rival` [subagent] — slaves/planner/rival: Independent architect returning a blind rival design (read-only). Route: Blind rival design when architectural uncertainty or competing a…
- `slaves/planner/webscout` [subagent] — slaves/planner/webscout: Retrieve external evidence from the web and return URL-cited claims. Route: Engineering fact lookup: library API, version behavior, co…
- `unrestricted` [primary] — unrestricted: Unrestricted general-purpose agent with build-level permissions and no agent instruction body. Use when a task needs full read/edit/shell/web/sub…

### Skills
- `opencode` — Use this skill for any question about OpenCode itself, including how OpenCode works, using or configuring it, migrating from V1 to V2, troubleshooting it, developing plugins or in…
- `report` — Use when the user wants to report an opencode issue or bug. Collect standard diagnostics, add user-specific reproduction context, and publish the issue with GitHub CLI.
- `browser` — Use the in-app browser: open and read pages, click and fill forms, take screenshots, check console and network logs, and profile performance and memory. Load it before your first…
- `brainstorming` — Use before implementing non-trivial changes to behavior, interfaces, data, or architecture—even if the user does not say "brainstorm". Classifies scope, inspects context, aligns o…
- `code-review` — Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo's documented coding standards?) and Spec (doe…
- `executing-plans` — Use to execute, resume, or continue an implementation plan created by writing-plans (plan.md or fix<N>.md). Validates prerequisites, implements each unit test-first, verifies with…
- `git-commit` — Use when reviewing Git diffs, selecting and staging changes, generating Conventional Commit messages, or creating commits. Also use when invoked via `/commit`.
- `skill-creator` — Create new skills, modify and improve existing skills, and measure skill performance. Use when users want to create a skill from scratch, edit, or optimize an existing skill, run…
- `writing-plans` — Use when turning an approved design, spec, or agreed requirement into an executable implementation plan before coding—including when the user asks to plan or break down tasks. Pro…
- `agent-team` — Lightweight runtime discipline for multi-model subagent dispatch and true session reuse. Ensures valid model selection via model_insights, real sessionID-based resumption to save…
- `c4f-agent-optimize` — Audit, refactor, and score multi-agent configurations (frontmatter permissions, system prompts, and skills) for OpenCode-based systems. Diagnoses both runtime/security flaws and c…
- `c4f-update` — Bootstrap and update the two C4F config repos: ~/.config/opencode (c4f-opencode-config) and ~/.agents/skills (c4f-agent-skills). Use to install or configure OpenCode, update or sy…
- `metric` — OpenCode session metrics: token delta, throughput, latency. Use when the user asks for số liệu/metrics, token usage/token delta, throughput (tok/s), latency/TTFT, or a performance…

### MCP servers
- (none configured)

### Models
- `opencode-go/deepseek-v4.1-flash#low,high,max` — DeepSeek V4.1 Flash 1214
- `opencode/deepseek-v4.1-flash-free#low,high,max` — DeepSeek V4.1 Flash 1214 Free
- `opencode-go/iceman-contributor-free` — Iceman Contributor Free
- `opencode/nemotron-3.5-super-vl-free#none,minimal,low,medium,high,xhigh` — Nemotron 3.5 Super VL Free
- `opencode/mimo-v2.6-flash-free` — MiMo-V2.6-Flash Free
- `opencode/nemotron-3.5-lightning-free` — Nemotron 3.5 Lightning Free
- `opencode/big-pickle` — Big Pickle

<!-- OPENCODE-CATALOG:END -->

## Safety

- Always pass an explicit `--dir` so edits land in the intended workspace.
- Use `--allow-all` only when the user authorized autonomous edits/commands in that directory; otherwise use `--approve` (`once`), `--approve-always`, `--reject`, or `permissions --reply`.
- Never delete, fork, or switch models on user sessions unless asked.
- On `failed` / `interrupted`, report `sessionID` and `error` instead of silently retrying.

## Troubleshooting

- `EROFS` on `~/.config/opencode` or connection error inside sandbox → retry that single `oc.py` call with `BypassSandbox: true` (same `toolSummary`).
- `opencode` not found → install or set `OPENCODE_BIN`.
- Auth/connection errors outside sandbox → check `opencode service status`.
- Empty final text → check `messages SID --last 10` and `status SID` (tool-only turns).
- API schemas: [references/api.md](./references/api.md).
