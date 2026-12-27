# c4f-plugin setup and reference

[![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-1f6feb?style=for-the-badge)](https://opencode.ai)
[![Node.js ESM](https://img.shields.io/badge/Node.js-ESM-339933?style=for-the-badge)](https://nodejs.org)
[![Python 3](https://img.shields.io/badge/Python-3-3776AB?style=for-the-badge)](https://www.python.org)

Installation, the canonical naming/alias table, per-module options and behavior, state paths and
legacy fallbacks, experimental API conventions, and development commands for
[c4f-plugin](README.md).

## Installation

For a global installation, place this plugin directory at `~/.config/opencode/plugins/c4f-plugin/`.
For a project-local installation, use `.opencode/plugins/c4f-plugin/`. Dependencies are managed by
the repository root `package.json`; OpenCode loads local plugin directories from these locations at
startup.

## Modules, registry order, and lifecycle

`c4f-plugin` registers one ordered registry and runs every module sequentially (never in parallel)
through a fixed shell contract:

- Registry order (fixed, tested): `decision`, `codeRetrieval`, `updateCheck`, `modelInsights`,
  `contextMetrics`, `swarm`.
- Every module folder is `src/modules/<kebab>/`, exports `id` (matching `<kebab>`), and
  `run(ctx, options, deps) -> { id, dispose(), diagnostics?, ... }`.
- `setup(ctx)` performs only pure in-memory registration: hook handles, tool/command transforms,
  RAM caches, and the single pipeline-owned `context` hook. No git subprocess, SQLite open/schema
  work, or awaited config read happens before `setup` returns; background reads use unref'd timers
  or first-use lazy initialization.
- Failures are recorded in the diagnostics collector (`{ module, phase, code, message, at }`) and
  never silently swallowed; `options.debug: true` or `C4F_DEBUG=1` mirrors one line per entry to
  stderr. Any module-level `run` failure disposes only that module's partial resources.
- Cleanup is LIFO and idempotent (calling the cleanup twice is a no-op). All timers are `.unref()`'d
  and cleared on dispose; all subprocesses are async with explicit timeouts.
- Only `shared/context-pipeline.js` calls `ctx.session.hook('context', ...)`. Contributors run
  sequentially by fixed slot (`session-gate` 10, `swarm` 20, `model-insights` 30, reserved
  `update-check` 40) and tool policies by priority (`swarm` membership 90, `model-insights` leaf
  gate 100). There is exactly one `context` registration with all six modules enabled.
- `src/modules/registry.js` uses a compatibility loader for transitions: canonical module paths are
  imported first; it falls back to legacy `check-for-update/index.js` and the old standalone
  `plugins/model-insights/src/setup.js` only if the canonical files are absent.

### Canonical naming, options, env, and state paths

| Module | Folder / module id | Registry key / options | Env (canonical; legacy aliases accepted) | Tool / namespace | State or config file (canonical; legacy fallback) | Tests |
| --- | --- | --- | --- | --- | --- | --- |
| decision | `decision` | `decision` | `C4F_DECISION`; `C4F_DECISION_MODELS` (legacy alias `DECISION_MODEL`) | no tool; `c4f.decision` metadata | none persisted | `test/decision/` |
| code-retrieval | `code-retrieval` | `codeRetrieval` (legacy `retrieval`) | `C4F_CODE_RETRIEVAL_TOOL` / `_SCRIPTS` / `_ROOT` / `_DB` / `_CODEMODE`; legacy `C4F_RETRIEVAL_*` | tool `code_retrieval` | DB `<root>/local/agents/code-retrieval/code_bm25.db`; legacy read fallback `<root>/local/agents/retrieval/code_bm25.db` | `test/code-retrieval*.test.js`, `test/test_indexer.py` |
| update-check | `update-check` | `updateCheck` (legacy `update-check`) | `C4F_UPDATE_CHECK` | instruction entry key / hidden metadata `c4f.update-check`; no model tool | `$XDG_CACHE_HOME/opencode/c4f-update-check-state.json` (default `~/.cache/opencode/...`); legacy read fallback `c4f-update-state.json` in the same dir; writes canonical; `STATE_VERSION=1` | `test/update-check*.test.js` |
| model-insights | `model-insights` | `modelInsights` (legacy top-level `configFile` / `overrideFile`) | `C4F_MODEL_INSIGHTS` (`0`, `false`, `off`, `no` disable) | tool `model_insights`; marker `<model_recommendations advisory, priority order>`; entry `c4f.model-insights` | base `src/modules/model-insights/model_insights.json`; override `.../model_insights.override.json` (gitignored); example `.../model_insights.override.example.json`; legacy override fallback `plugins/model-insights/model_insights.override.json` via install root | `test/model-insights/**` |
| context-metrics | `context-metrics` | `contextMetrics` | `C4F_CONTEXT_METRICS` (`0`, `false`, `off`, `no` disable); `OPENCODE_BIN`; options `opencodeBin`, `maxSessions` | tools `context_status`, `context_metric` | none persisted; model catalog cached in RAM (TTL 30 s) | `test/context-metrics/**` |
| swarm | `swarm` | `swarm` | `C4F_SWARM` | tools `swarm`, `post_message`, `read_board`, `swarm_wait`; commands `/swarm`, `/swarm-status`, `/swarm-close`; keys `c4f.swarm`, `c4f.swarm.role`, `c4f.swarm.head-notice` | DB `<root>/local/agents/swarm/board.db`; legacy read/use fallback `<root>/local/agents/swarm_state/bus.db` when canonical absent; dirs created only on activation | `test/swarm/**` |

Notes:

- Env boolean parsing: `enabled: false` or the value `0|false|off|no` (case-insensitive) in
  `enabled` or in the module env var disables the module. Canonical namespaced options always win;
  legacy option aliases are consulted only when the namespaced key is absent and record one
  `legacy-options-alias` diagnostic.
- `update-check` chose canonical state naming with a non-destructive legacy read fallback; the
  legacy filename is never written. `swarm` and `code-retrieval` use legacy database files in place
  when the canonical file does not exist and record a diagnostic; nothing is moved or deleted.
- `model-insights` base/override/example paths are resolved from the module directory itself (not a
  depth-sensitive relative URL). An override is read from the canonical path first; the legacy
  `plugins/model-insights/...` override is tried only when the canonical override is absent, with a
  warning diagnostic. Legacy v1 catalogs are adapted with skipped-entry diagnostics.
- Swarm vocabulary: persisted instance type is `space` (the swarm space id), member `owner` is the
  structural role (`addedBy === null`) and `coordinator` is the reserved owner member name; the
  SQLite table remains `agents`. Version constants are `BOARD_SCHEMA_VERSION = 3` and
  `PROMPT_METADATA_VERSION = 1` in `contract/version.js`; `PLUGIN_ID`/module id is `swarm`.

## Module: decision

Code-only **Decision Port API** for calling decision models on `opencode`, `opencode-go`,
`openai` (GPT), `google` (Gemini), and custom providers. `opencode` and `opencode-go` models route
through OpenCode's `ctx.experimental.generate.decisions`; OpenAI, Google, and custom providers have
direct HTTP adapters. The module registers **no** OpenCode tools, slash commands, hooks, or network
servers; it only exposes a JavaScript port (`getDecisionPort(ctx)` or `createDecisionPort`).

Port methods: `decide(request)`, `predicate(input)`, `choice(input)`, `score(input)`, `ping(opts?)`,
`listModels()`, `health()`, `dispose()`. `health()` exposes only provider/credential metadata
(`configured`, `source`, `kind`, `expiresAt`), never raw keys or tokens.

| Option (`ctx.options.decision`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Disable the module entirely (`C4F_DECISION=0` also disables) |
| `model` / `models` / `fallbacks` | `opencode/jev-1.13-free` | Primary/fallback chain (`C4F_DECISION_MODELS`, `DECISION_MODEL` fallback) |
| `profiles` | `{}` | Named model chains with optional `longContext` and `timeoutMs` |
| `providers` | built-in presets | Per-provider `baseURL`, `protocol`, `apiKey` (`{env:VAR}`), `apiKeyEnv`, headers/limits |
| `preferOpencodeApi` | `true` | Route calls through `ctx.experimental.generate.decisions` when available |
| `cooldownMs` | `3600000` | Per-model cooldown after retryable failure (max `86400000`; `0` disables) |
| `timeoutMs` | `30000` | Per-attempt timeout |
| `allowInsecureHttp` | `false` | Permit non-loopback `http://` base URLs (loopback is always allowed) |

Built-in presets: `opencode` and `opencode-go` require the OpenCode Decision API
(`ctx.experimental.generate.decisions`, available in `@opencode/plugin@2.6.6`; no direct HTTP
transport), `openai` uses the `openai-decisions` direct adapter, and `google` uses
`google-decisions`; alias `gemini/<id>` maps to `google` unless `providers.gemini` is configured.
Direct-adapter credentials resolve per provider in isolation: registry `apiKey` / `settings.apiKey`
(`{env:VAR}`) then OpenCode integration or CLI export/SQLite read-only store then legacy `auth.json`
then provider env (`OPENAI_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`).

| Failure | Kind | Fallback | Cooldown |
| --- | --- | --- | --- |
| `402`, `429` quota | `quota` | yes | yes |
| other `429` | `rate_limit` | yes | yes |
| `413`, `400` context length, request > model cap | `context_overflow` | yes | no |
| `408`, `425`, attempt timeout | `timeout` | yes | yes |
| `5xx`, `422` upstream unavailable | `outage` | yes | yes |
| DNS/socket/network error | `network` | yes | yes |
| `401` (after one CLI/integration refresh), `403`, unknown model `400` | `credential` / `gate` / `model` | no | no |
| refusal, malformed response, invalid request, caller abort | `refusal` / `malformed` / `invalid_request` / `aborted` | no | no |

Startup is non-blocking: catalog discovery (GO limits, models.dev, provider registry, host model
catalog) and credential reads are lazy and single-flight. The module never calls
`ctx.tool.transform`.

> **Experimental dependency:** the only experimental API used is
> `ctx.experimental.generate.decisions` (feature-detected; shape faults demote the OpenCode
> transport for the port instance and fall through to Direct HTTP for providers that have one).
> Verified against `@opencode/plugin@2.6.6`, which exposes it and returns the unwrapped
> `GenerateDecisionResult`. Required for `opencode` / `opencode-go` models. Set
> `preferOpencodeApi: false` (or `providers.<id>.allowOpencodeApi: false`) to bypass it for direct
> providers entirely.

Full usage, provider configuration, error behavior, and lifecycle: [decision module](src/modules/decision/README.md)
and [decision usage guide](src/modules/decision/USAGE.md).

## Module: code-retrieval

Registers one first-class tool, `code_retrieval`, backed by a bundled Python indexer (no separate
skill). Reads go through a readonly FTS5 store; indexing happens exclusively via the indexer CLI
(including `--watch`).

| Action | Purpose |
| --- | --- |
| `search` (only) | Ranked code chunks for a symbol name or technical keyword. To build or refresh the index, run the indexer CLI once, then search again. |

Arguments: `query` (required for search), `top_k` (1-50, default 5), `root` (defaults to the session
directory).

### Supported file types

| Type | Extensions | Chunking |
| --- | --- | --- |
| Java | `.java` | Tree-sitter AST (class, interface, enum, method, constructor) |
| TypeScript / JavaScript | `.ts`, `.js` | Tree-sitter AST (function, class, method, interface, type, arrow function) |
| Python | `.py` | Tree-sitter AST (`class`, `def`, decorated def) when `tree-sitter-python` is installed; otherwise indentation-based `class`/`def` blocks with decorators |
| YAML | `.yml`, `.yaml` | Top-level keys |
| Markdown | `.md`, `.markdown` | Headings (fenced code blocks ignored), preamble before the first heading |
| JSON | `.json` | Top-level object members or array items |
| HTML | `.html`, `.htm` | Semantic containers (`section`, `article`, `main`, `header`, `footer`, `nav`, `aside`, `form`, `table`, `dialog`, `template`, `script`, `style`, and `div` with an id/class), plus fragments outside containers |
| CSS | `.css` | Rules and at-rules (`@media`, `@supports`, `@keyframes` are indexed recursively) |
| XML | `.xml` | Direct children of the root element (for example each bean in a Spring context) |

Java/TypeScript/JavaScript need the base Tree-sitter grammars. The YAML/Markdown/JSON/HTML/CSS/XML
chunkers use the format's own structure and need no extra grammar; Python without
`tree-sitter-python` falls back to indentation parsing. A file that yields no structured chunk is
indexed as one `file_module` chunk, so nothing is silently skipped.

### Workspace changes

The project root is resolved **per tool call**: explicit `root` > plugin option/env > the session's
current location (`session.get(sessionID).location.directory`) > the plugin setup location. Moving a
session to another workspace therefore searches that workspace immediately - the setup location is
only a fallback for runtimes without session lookup.

The startup path does nothing in the background: there is no warm-up, no sync, and no spawned
process. After a workspace switch the first search reads the new workspace's database immediately.

### Index database and canonical paths

The tool does not maintain its own sync flag. The **index database is the flag**:

- `<root>/local/agents/code-retrieval/code_bm25.db` missing means `search` returns
  `NOT_INITIALIZED` and no Python process is spawned. A session that never touches code never pays
  for a repository scan.
- When the canonical database is absent but the legacy `<root>/local/agents/retrieval/code_bm25.db`
  exists, the legacy file is read in place with a `legacy-db-path` diagnostic (no data move; re-index
  under the canonical path is optional).
- Database present (created by an explicit indexer CLI run) means `search` reads it directly.
- `C4F_CODE_RETRIEVAL_DB` (legacy `C4F_RETRIEVAL_DB`) or `codeRetrieval.db` relocate the database if
  needed. Explicit paths bypass the canonical/legacy resolver.

`local/` is gitignored in the target repos, so initialization is per checkout and per worktree.
The repository does not track `__pycache__`/`.pyc` files (`.gitignore` ignores `__pycache__/`);
running the documented Python commands with `PYTHONDONTWRITEBYTECODE=1` is optional to avoid
creating untracked bytecode in the tree.

The FTS5 driver self-test (`CREATE VIRTUAL TABLE ... USING fts5` probe over an in-memory handle) is
cached **once per process per driver**, so repeated searches do not recreate the probe. Only `OK`
stores are cached; non-OK results are ephemeral so a rebuilt database is picked up without restart.

### Indexing with the CLI

The postings live in one FTS5 table (`fts_chunks`); the indexer CLI owns all writes. To repair a
hand-edited or stale database, run
`python3 plugins/c4f-plugin/src/modules/code-retrieval/scripts/index.py --root <root> --rebuild`.
The index remains under the gitignored `local/agents/code-retrieval/` directory.

A no-op indexer pass over an unchanged tree imports no Tree-sitter grammars (the parser loads
lazily only when a file hash actually changed).

### Startup behavior

There is no warm-up and no background sync: setup registers the tool and never spawns the indexer.
`C4F_CODE_RETRIEVAL_TOOL=0` (legacy `C4F_RETRIEVAL_TOOL=0`) disables the tool.

| Option (`ctx.options.codeRetrieval`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Register the tool at all |
| `scriptsDir` | bundled module `scripts/` directory | Python indexer location (`C4F_CODE_RETRIEVAL_SCRIPTS`) |
| `root` | session directory | Default project root (`C4F_CODE_RETRIEVAL_ROOT`) |
| `db` | `<root>/local/agents/code-retrieval/code_bm25.db` (legacy fallback) | Explicit database file (`C4F_CODE_RETRIEVAL_DB`) |
| `codemode` | `false` | First-class tool; `true` moves it into Code Mode (`C4F_CODE_RETRIEVAL_CODEMODE=1`) |

Failures are returned as tool content, never thrown. A search against a missing index explains how
to build it; a stale index names the rebuild command; without a SQLite FTS5 driver the tool reports
which runtime to use.

## Module: update-check

Folder `src/modules/update-check/` (renamed from `check-for-update`; registry key stays `updateCheck`
and `C4F_UPDATE_CHECK` / key `c4f.update-check` remain stable). One cache file, one probe pipeline.
The module probes the C4F repos and surfaces a single advisory through the native channels, so the
model learns about an outdated config through the conversation. The system prompt is never rewritten
and there is no UI notification.

Setup registers hooks immediately and starts `initialize()` in the background (a non-enumerable
`ready` promise for tests); state loading and refresh never block plugin setup:

- On start it reads the cache and schedules the next refresh aligned with `checkedAt + ttlMs`; a
  stale or missing cache arms the **activity gate** instead of fetching.
- **Activity gate:** refresh work only runs after eligible prompt/step hook activity. While the
  server is idle, timer cycles are skipped with an `idle-skipped` diagnostic; when hook activity
  resumes and the last refresh is older than `ttlMs`, a coalesced refresh is scheduled soon. An idle
  server performs **0 git spawns and 0 fetches**.
- Probes both C4F repos with `git fetch` plus ahead/behind comparison. Local git commands use a
  `localTimeoutMs` (default 1500 ms) timeout; `fetch` uses `fetchTimeoutMs` (default 4000 ms), with
  process-group `SIGKILL` on POSIX so a hung git cannot hold a request. Non-interactive git env is
  preserved.
- Resolves the upstream from `@{u}` and caches it for 24 h (invalidated on fetch/rev-parse
  failures); falls back to `origin/<branch>` when no upstream is configured (for example after
  `git init` + `git pull`).
- Behind detection uses one `git rev-list --left-right --count HEAD...<upstream>`; new agent
  changelogs are detected with one `git diff --name-status --diff-filter=A HEAD..<upstream> -- changes`
  filtered to `changes/*.agent.md` (no `ls-tree` and no per-file `stat`). `newChanges` lists sorted
  relative changelog paths absent from the local tree; non-action states store `newChanges: []`.
  `rev-parse --short HEAD` is skipped when up-to-date.
- Offline behavior keeps the previous behind/up-to-date state; reuse is capped by
  `reuseMaxAgeMs` (default 24 h, tracked via `offlineSince`/`checkedAt`). Past the cap the repo
  reports `unknown` with an offline error instead of stale counts forever.
- Writes the cache atomically (temp file plus rename). Canonical file:
  `$XDG_CACHE_HOME/opencode/c4f-update-check-state.json` (`~` in `XDG_CACHE_HOME` is expanded;
  default `~/.cache/opencode/...`). On read, if the canonical file is missing, the legacy
  `c4f-update-state.json` in the same directory is read with a `legacy-state-read` diagnostic.
  Writes always target the canonical file. `STATE_VERSION` stays `1`.

`scripts/c4f_update.py install` drops the entries of the repos it cloned or pulled (canonical file;
legacy file also accepted) so a repo that was just updated is not announced as behind on the next
start. A running server keeps its in-memory state until it restarts.

### Delivery contract and child-session gating

- **Eligibility:** both prompt and step hooks resolve session metadata via
  `ctx.session.get({ sessionID })` (cached in a bounded LRU). By default sessions with a non-empty
  `parentID`/`parent_id` and the 9 leaf agent ids (`slaves/builder/{worker,scout,reviewer}`,
  `slaves/planner/{analyzer,critic,webscout}`, `research/sub/{auditor,researcher,scout}`) are
  **ineligible**: they receive no advisory and perform zero entry/advisory operations. Main sessions
  (no `parentID`) are eligible. Options: `includeSubagents: true` (true = legacy behavior),
  `agents` allowlist, `excludeAgents` denylist. If `ctx.session.get` is missing/throwing, sessions
  default to eligible and one diagnostic is recorded.
- **Turn-1 channel ownership:** prompt/fallback delivery happens at prompt admission; if the entry
  API is available it writes one durable instruction entry (key `c4f.update-check`), otherwise it
  appends a `<c4f-update-check>` block to the prompt. The first live `experimental.step` for that
  session **hands off** the pending fallback: it removes the entry once without pushing a second
  hidden message, so there is no double advisory and no conflicting counts when state flips between
  prompt and step. Subsequent turns deliver the hidden step message once per new advisory signature
  (`repo:state:behind[:agent-files]`). When nothing is pending, stale written entries are removed
  once and no `list`/`remove` calls happen for sessions that never wrote an entry.
- Prompt fallback appends a `<c4f-update-check>` block listing every repo that is `behind` or
  `not-installed`, including its last known count when offline. For repos with pending agent
  changelogs it adds `New agent changelog files: changes/*.agent.md` and tells the model to read
  them after the approved update and execute their step-by-step tasks instead of reading the human
  changelog or stopping at `install`.
- Skips prompts that already carry the marker, which keeps retries and concurrent admissions
  idempotent; per-session single-flight coalesces concurrent prompts. Malformed step events make
  the callback return `false` so liveness is not marked and the fallback remains active.
- Entry API latches unsupported on failure; entry API without `list` relies on the
  `entryWritten` flag so `remove` happens only after our own `put`, exactly once.
- Per-session records and the liveness tracker are bounded LRUs (500 records; 2000 liveness
  sessions); active main sessions are not evicted by child churn, and `dispose` clears them.
- There is no slash command: the user triggers an update by asking the agent in plain language (for
  example "update my C4F config"). The advisory text tells the model not to act on its own.

| Option (`ctx.options.updateCheck`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Disable the whole check |
| `ttlMs` | `1800000` | Cache lifetime and refresh interval |
| `fetchTimeoutMs` | `4000` | Per-repo git fetch timeout |
| `localTimeoutMs` | `1500` | Per-repo local git command timeout |
| `reuseMaxAgeMs` | `86400000` | Maximum offline reuse age for last-known state |
| `includeSubagents` | `false` | Allow subagent/leaf sessions to receive advisories |
| `agents` | unset | Optional agent allowlist |
| `excludeAgents` | empty | Additional agent denylist (leaf set always excluded unless `includeSubagents`) |
| `repos` | the two C4F repos | Override probe targets |
| `stateFile` | `~/.cache/opencode/c4f-update-check-state.json` | Canonical cache location |

`C4F_UPDATE_CHECK=0|false|off|no` disables the check without touching configuration.

## Module: model-insights

Merged into `c4f-plugin` in v3.5 from the former standalone `plugins/model-insights` plugin (that
plugin directory and its tests were moved to `src/modules/model-insights/` and
`test/model-insights/` and removed). Options live under `ctx.options.modelInsights`; `C4F_MODEL_INSIGHTS`
(`0`/`false`/`off`/`no`) or `enabled: false` disables the module before any contributor or tool is
registered.

### Recommendations context (orchestrator gate)

- A pipeline contributor at **slot 30** appends the deterministic `<model_recommendations advisory,
  priority order>` block at the tail of `event.system`, after the slot-20 swarm contributor, using
  marker dedupe (`appendSystemPartOnce`). No module registers a raw context hook.
- **Leaf gating:** the 9 leaf subagent ids are skipped entirely: no system block is appended, and
  the tool policy at priority 100 deletes `model_insights` from `event.tools`. `code_retrieval` is
  kept for leaf agents. The tool's `execute` also refuses a leaf caller in the optional
  `context.agent` as defense in depth (`tool unavailable for leaf agent`).
- **Prompt-cache stability:** the rendered text is snapshotted per session on first context request
  in a bounded LRU (`sessionID -> text`, cap 500). Editing config on disk never rewrites an existing
  session's bytes; a new session picks up the changed config.

### Config ownership and whole-catalog override

| Asset | Canonical path | Notes |
| --- | --- | --- |
| Tracked default catalog | `plugins/c4f-plugin/src/modules/model-insights/model_insights.json` | Shipped catalog (schemaVersion 2, max 20 recommendations, 16 trigger tags each) |
| User override | `plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` | Gitignored user file; when present it **replaces the entire recommendation catalog** (whole-catalog replacement; not a partial merge). `modelInsights.overrideFile` / legacy `overrideFile` can point elsewhere |
| Example override | `plugins/c4f-plugin/src/modules/model-insights/model_insights.override.example.json` | Complete example of the whole-catalog format |
| Legacy override fallback | `plugins/model-insights/model_insights.override.json` | Read only when the canonical override is absent and no explicit custom path was supplied; emits a `legacy-override` diagnostic/warning and stays in place |
| Legacy base | `plugins/model-insights/model_insights.json` | Removed upstream in v3.5; no longer read by the merged module |

Paths resolve from the module directory itself, so the module works from the repo tree or a
relocated install. `scripts/c4f_update.py install` copies a legacy override to the canonical path
non-destructively (copy when destination absent, no-op if equal, conflict report keeping both; never
overwrites or deletes the legacy file).

Configuration refresh is change-driven, not timer-driven: `refreshIfChanged` stats the candidate
paths and compares `mtimeMs` + `size`, negative-caches missing paths until the directory mtime
changes, and keeps the last good rendered text on a config error (diagnostic recorded). There is no
periodic timer by default; if `refreshMs > 0` is explicitly configured, the timer is `.unref()`'d
and cleared on dispose.

### `model_insights` tool: TTL, timeout, stale retention, compact output

- Read-only runtime facts from `ctx.model.list()`: availability, `FREE`/`PAID`/`UNPRICED`
  classification, input/output pricing, and variants. Never enables, disables, or switches models.
- **Snapshot store:** TTL cache default `ttlMs = 30000` (repeated calls within TTL do not call
  `ctx.model.list()` again); `refresh: true` forces one live refresh; concurrent refreshes are
  single-flight; `ctx.model.list()` is raced against `timeoutMs` default `3000` with a cleared,
  unref'd timer.
- **Stale retention:** if a refresh fails after a prior success, the snapshot keeps the last-known
  models with `runtimeStatus: 'stale'`; the tool renders those rows with an explicit banner
  (`_NOTE: live registry refresh failed (...). showing last-known model data from <iso>; verify
  availability before relying on it._`). Only an `unavailable` snapshot or empty model list renders
  the withheld `STALE`/`UNAVAILABLE` status table.
- **Compact output:** default `limit = 20` (max 500; baseline was 100), columns
  `Selector | Class | Input | Output | Variants` (selector combines `provider/id`), no padding around
  pipes, no `-` placeholders (empty cells are empty), dead `name` field removed from the normalizer.
  When rows are truncated the tool appends `_NOTE: showing N of M model(s); narrow with scope/model
  or raise limit._`. Inventory output is ≥25% smaller per row than the baseline padded 6-column
  table; the 500-model default inventory stays ~≤1.5 KB.
- **Schema budget:** description + schema stays ≤700 chars (tested) with inputs `model`, `scope`
  (`all` default | `free`), `limit` (1-500, default 20), and optional `refresh` (boolean, default
  false). Unknown or legacy input keys return an `ERROR` status row.

| Option (`ctx.options.modelInsights`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Disable module (`C4F_MODEL_INSIGHTS=0` also disables) |
| `configFile` | module `model_insights.json` | Custom base catalog |
| `overrideFile` | module `model_insights.override.json` | Custom user override (whole-catalog replacement) |
| `ttlMs` | `30000` | Model registry snapshot TTL |
| `timeoutMs` | `3000` | `ctx.model.list()` timeout race |
| `refreshMs` | `0` | Optional config refresh timer (off by default; unref'd when set) |

## Module: context-metrics

Registers two read-only first-class tools backed by stable OpenCode session/message/model data
(no `/api/experimental/.../context/usage` call):

| Tool | Default target | Output |
| --- | --- | --- |
| `context_status` | current session (`session` optional for a specific id) | derived context percent from the latest completed assistant message: `session=<id> context=<pct>% (<used>/<limit> tokens, derived)` |
| `context_metric` | current session (`sessions` optional array of ids, max 32) | per-session + TOTAL tokens, throughput, latency, and context percent; supports primary/subagent ids and optional `format: "json"` |

Context percent is derived as `(input + cache.read + cache.write) / model.limit.context` from the
latest completed assistant message; it intentionally lags one in-flight step and does not expose
compaction trigger/reserve/buckets. Session messages use paginated `GET /api/session/:id/message`
through `opencode api get`; model limits come from `ctx.model.list()` with `/api/model` fallback and
a 30 s RAM cache. The module spawns no process at setup and persists no state.

| Option (`ctx.options.contextMetrics`) | Env | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | `C4F_CONTEXT_METRICS` | `true` | Disable the module |
| `opencodeBin` | `OPENCODE_BIN` | `opencode` | CLI binary used for `opencode api get` |
| `maxSessions` | - | `32` | Max explicit sessions accepted by `context_metric` |

Tests: `test/context-metrics/**`.

## Module: swarm

Native peer-to-peer board coordination inside `c4f-plugin` (`id: 'swarm'`, `C4F_SWARM=0` disables).
Setup is **RAM-only and lazy** so non-swarm sessions pay no startup tax:

- `setup` registers the four tools (`swarm`, `post_message`, `read_board`, `swarm_wait`), the slash
  commands (`/swarm`, `/swarm-status`, `/swarm-close`), the slot-20 context contributor, the slot-90
  tool policy, and lazy hook facades backed by bounded RAM maps (`activeSessions` 1000, negative
  TTL 60 s / 2000, `openSpaces` 256). It performs **no** `resolveSharedRoot` git spawn, SQLite
  open/schema work, agent scan, `reconcileBoot`, or event subscription.
- `ensureReady()` is memoized and triggered by the `/swarm` command handler (which adds the owner
  session to the RAM active map before prompting) and by authenticated swarm tool/command actions.
  `/swarm-status` and `/swarm-close` degrade gracefully without creating a database. On activation it
  resolves the shared root with a per-call git timeout (default 5000 ms, `timeoutMs` option),
  creates the container/DB lazily, hydrates RAM membership from existing open spaces, and subscribes
  to execution failure/interruption recovery events.
- **Restart / hot-reload continuity:** when an existing state database is already on disk (filesystem
  check only, no git spawn and no SQLite work in fresh repos), setup starts background hydration so
  existing open-space members get their swarm tools back without manual `/swarm-status`; the first
  context request waits for that hydration before tool gating. `/swarm-status` and `/swarm-close`
  also fall back to resolving the shared git root, so they find state from linked worktrees outside
  the main repo.
- **Hook hot path:** `context`, `compaction`, `experimental.step`, `experimental.idle`, and event
  recovery return immediately for non-members (RAM membership check) with **0 SQLite queries**. A
  bounded negative cache keeps closed/killed sessions at 0 SQL after the first check, and
  `wake-engine.resolveSession` never reloads a closed cached space.
- **Tool gating:** the slot-90 policy deletes the four swarm tools from `event.tools` for
  non-members; active members (including active leaf peers) keep them. The fallback when a host does
  not provide mutable `event.tools` is a safe no-op with one diagnostic. `/swarm` remains the
  activation path; `/swarm-status` on a fresh install does not create the database.
- **Canonical database:** `<root>/local/agents/swarm/board.db` (state dir `local/agents/swarm/`).
  When the canonical file is absent and the legacy `<root>/local/agents/swarm_state/bus.db` exists,
  the legacy file is used in place with a `legacy-db-fallback` diagnostic (no destructive migration;
  never creates both). Directories are created only on activation. Schema version
  `BOARD_SCHEMA_VERSION = 3`; `PROMPT_METADATA_VERSION = 1`.
- **SQLite locking & shared worktrees:** `openBoardDatabase` sets `PRAGMA busy_timeout` **first**
  (default `1000` ms via `limits.sqliteBusyTimeoutMs`, configurable; baseline was 5000 ms applied
  afterward), then WAL, synchronous, foreign keys, temp store, and schema. All hooks avoid writes,
  so the max main-thread stall is the busy timeout. Board mutations are short transactions; external
  I/O (workspace git, session create/prompt, wake dispatch) happens outside the per-space mutation
  lock, and wake delivery is chained per space in seq order. Multiple swarm processes sharing one
  checkout/SQLite file still serialize on SQLite's writer lock; keep shared-worktree peers in one
  host process when possible and expect bounded `PERSIST_FAILED`/`SQLITE_BUSY` errors under
  contention (tool writes may retry once after 50 ms).
- **Git:** all swarm git calls are async `execFile` with explicit timeouts (default 5000 ms) and
  process-group `SIGKILL` on POSIX; there are no `execFileSync`/`spawnSync`/`execSync` calls in
  `src/`.
- **Least-privilege hot path:** `swarm` actions use the cached `peekPrimaryAgents()` (no scan);
  `status` performs 0 agent scans; `models`, an empty cache, or a 60 s TTL refresh the list; the
  startup agent-list warm-up is gone.
- **Prompt sizes:** `SWARM_TOOL_REFERENCE` is slimmed to ≤1600 chars (baseline 4096) and the role
  prompts (`swarmSystemPrompt({role:'owner'|'peer'})`) are ≤3200 chars (baseline ~5518/5522),
  preserving critical behavior rules (no cherry-pick, owner/peer rules, wait semantics). The task
  prompt no longer duplicates the tool reference (task prompt ≤700 chars independent of task text).
- **Notice delivery:** primary channel is the hidden `experimental.step` message (validated shape;
  malformed events return `false` and do not mark liveness). Context fallback never mutates
  `event.system`; when a step is not alive it appends the head notice only to the final message if
  that message is a `role: 'user'` message with array content (otherwise skipped with a one-shot
  diagnostic), keeping the system prefix stable across turns. `lastStepNotice` is a bounded LRU
  (1000) cleared on close/kill/dispose.
- **`swarm_wait` is event-driven, not polling:** a non-owner member parks on the board and
  interrupts its turn; wakeups are delivered by the host's prompt/wake lifecycle when a matching
  message arrives. Timer/backoff handles are `.unref()`'d and cleared on dispose. If interrupting the
  turn fails after the park commit, the tool returns the parked result with `interruptWarning`
  instead of throwing.
- **`read_board` bounds:** default limit 20, max 500; response byte cap `readBoardMaxBytes`
  default **65536** (64 KiB, baseline 512 KiB); per-message text preview
  `readBoardMessageTextChars` default 2000 with `textTruncated: true`; `truncateMessages` is a single
  O(n) pass; the truncated-branch unread-mention scan is bounded (`MENTION_SCAN_LIMIT = 100`).
  Default 20×1,000-char reads are unchanged (~22 KB). Message text slice appends `…`.
- **Instructions:** native `ctx.session.instructions.entry` role entries (key `c4f.swarm.role`) are
  used when available with a 1500 ms per-call timeout; on failure/timeout the capability latches
  unsupported and the role prompt falls back to a slot-20 system part. The applied-entry cache is a
  bounded LRU (1000) cleared on close/kill/dispose.
- **Agent definitions:** `registerSwarmAgents` is skipped when the definition list is empty;
  discovery is async and cached. Workspace landing text is included for `workspace: 'share'`.

| Option (`ctx.options.swarm`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Disable the module (`C4F_SWARM=0` also disables) |
| `rootDir` | session directory at setup | Root used to resolve the shared repo root lazily |
| `sharedRoot` | resolved by git (`git rev-parse --show-toplevel` fallback) | Override shared root without running git |
| `workspaceRoot` | `<sharedRoot>/local/agents/worktrees` | Root for `share` worktrees |
| `timeoutMs` | `5000` | Per-call git timeout for shared-root/workspace commands |
| `limits` | `LIMITS` defaults | Overrides including `sqliteBusyTimeoutMs` (1000), `readBoardMaxBytes` (65536), `readBoardMessageTextChars` (2000), `defaultReadLimit` (20) |
| `instructionsTimeoutMs` | `1500` | Timeout for native instruction entry calls |
| `prompts` | built-in prompt bundle | Override prompt strings for tests/customization |

## Experimental API conventions

Experimental OpenCode surfaces (`ctx.session.hook('experimental.*')`,
`ctx.session.instructions.entry`, `ctx.experimental.generate.decisions`) may be absent, throw
synchronously, reject, return unexpected shapes, or accept registration and never fire. Shared
integration goes through the plugin's capability helper; the decision transport feature-detects
`ctx.experimental.generate.decisions` itself.

- **Probe before use.** Check the container and exact method (`typeof ... === 'function'`); a
  missing surface marks the capability `unsupported` and the module falls back immediately.
- **Registration is pending until observed.** A resolved `ctx.session.hook(...)` only means the host
  accepted it. Fallbacks stay active until the experimental callback actually runs for that
  `sessionID` and returns a non-`false` result; a `false` return or throw does not mark liveness.
  Only then does that session's duplicate fallback go quiet, so another session stays on fallback if
  its hook never fires.
- **Bounded liveness.** The per-hook liveness tracker is a bounded LRU (default cap 2000 sessions)
  and is cleared on dispose, so long-lived processes cannot grow memory without bound.
- **Failures latch and never escape.** In the shared helper, synchronous throws, rejected promises,
  and invalid result shapes mark the capability `unsupported` so a removed API is not called again;
  setup and hook callbacks never throw. The decision transport demotes its OpenCode transport on any
  response-shape fault (falling through to direct adapters where configured); rejected calls fail
  closed at the decision port layer as `DecisionError`s.
- **Fallbacks are independent and idempotent.** They rely on stable APIs only (prompt hook, tail
  user-message notice, direct HTTP) and dedupe by session and signature.
- **Timed calls.** Shared `withTimeout(promise, ms, label)` clears and unrefs its timer; module
  timers use `.unref()` and are cleared on dispose.
- **No version-string gating.** OpenCode versions are hints; runtime probing and observed liveness
  decide behavior.

## Development

Run from the repository root:

```bash
npm run typecheck   # node --check on both plugin entrypoints (no TS/tsconfig)
npm run check       # same node --check
npm run test:plugin # node --test "plugins/c4f-plugin/test/**/*.test.js"
npm run test:mcp    # node --test "plugins/opencode-mcp/test/*.test.js"
npm run test:python # python3 -m unittest discover -s plugins/c4f-plugin/test -p "test_*.py"
npm test            # all three suites
```

Individual commands (quoted recursive glob for the plugin suite):

```bash
node --check plugins/c4f-plugin/index.js && node --check plugins/opencode-mcp/index.js
node --test "plugins/c4f-plugin/test/**/*.test.js"
node --test "plugins/opencode-mcp/test/*.test.js"
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s plugins/c4f-plugin/test -p "test_*.py"
```

Test layout: `test/setup.test.js`; `test/shared/**`; `test/decision/**`; `test/update-check*.test.js`;
`test/model-insights/**` (moved from the removed `plugins/model-insights/tests/**`);
`test/swarm/**`; `test/code-retrieval*.test.js`; `test/test_indexer.py`;
`test/test_c4f_update.py`; `test/v35-acceptance.test.js` (v3.5 acceptance gates).

The benchmark harness (not matched by the test glob) runs the v3.5 before/after protocol:

```bash
node plugins/c4f-plugin/test/bench/v35-bench.mjs --root <repo> --mode baseline|after --out <json>
```

The code-retrieval indexer can also be used directly:

```bash
python3 plugins/c4f-plugin/src/modules/code-retrieval/scripts/index.py --root /path/to/repo
python3 plugins/c4f-plugin/src/modules/code-retrieval/scripts/index.py --root /path/to/repo --rebuild
```
