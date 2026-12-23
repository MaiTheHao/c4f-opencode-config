# c4f-plugin setup and reference

[![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-1f6feb?style=for-the-badge)](https://opencode.ai)
[![Node.js ESM](https://img.shields.io/badge/Node.js-ESM-339933?style=for-the-badge)](https://nodejs.org)
[![Python 3](https://img.shields.io/badge/Python-3-3776AB?style=for-the-badge)](https://www.python.org)

Installation, per-module options and behavior, experimental API conventions, and development
commands for [c4f-plugin](README.md).

## Installation

For a global installation, place this plugin directory at `~/.config/opencode/plugins/c4f-plugin/`.
For a project-local installation, use `.opencode/plugins/c4f-plugin/`. Dependencies are managed by
the repository root `package.json`; OpenCode loads local plugin directories from these locations at
startup.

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

### Opt-in flag: the database file

The tool does not maintain its own sync flag. The **index database is the flag**:

- `<root>/local/agents/retrieval/code_bm25.db` missing means `search` returns `NOT_INITIALIZED` and
  no Python process is spawned. A session that never touches code never pays for a repository scan.
- Database present (created by an explicit indexer CLI run) means `search` reads it directly.
- `C4F_RETRIEVAL_DB` / `codeRetrieval.db` relocate the database if needed.

`local/` is gitignored in the target repos, so initialization is per checkout and per worktree.

### Indexing with the CLI

The postings live in one FTS5 table (`fts_chunks`); the indexer CLI owns all writes. To repair a
hand-edited or stale database, run
`python3 src/modules/code-retrieval/scripts/index.py --root <root> --rebuild`. The index remains
under the gitignored `local/agents/retrieval/` directory.

A no-op indexer pass over an unchanged tree imports no Tree-sitter grammars (the parser loads
lazily only when a file hash actually changed).

### Startup behavior

There is no warm-up and no background sync: setup registers the tool and never spawns the indexer.
`C4F_RETRIEVAL_TOOL=0` disables the tool.

| Option (`ctx.options.codeRetrieval`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Register the tool at all |
| `scriptsDir` | bundled scripts directory | Python indexer location |
| `root` | session directory | Default project root |
| `db` | `<root>/local/agents/retrieval/code_bm25.db` | Explicit database file |
| `codemode` | `false` | First-class tool; `true` moves it into Code Mode |

Failures are returned as tool content, never thrown. A search against a missing index explains how
to build it; a stale index names the rebuild command; without a SQLite FTS5 driver the tool reports
which runtime to use.

## Module: check-for-update

One cache file, one probe pipeline. The module probes the C4F repos and surfaces a single advisory
through the native channels or the next admitted prompt, so the model learns about an outdated
config through the conversation. The system prompt is never rewritten and there is no UI
notification.

The probe runs once at setup and never blocks startup:

- Probes both C4F repos with `git fetch` plus ahead/behind (4 s timeout each, in parallel).
- Resolves the upstream from `@{u}` and fetches that remote, so remotes other than `origin` are supported. When a branch has no upstream set (for example after `git init` + `git pull`), it falls back to `origin/<branch>` if that ref exists.
- Detects new agent changelogs: for a behind repo it lists `changes/` files in the fetched upstream ref with `git ls-tree` and records the sorted relative paths matching `changes/*.agent.md` (for example `changes/3.4.1.agent.md`) that are absent from the local working tree as `newChanges`; human `changes/*.md` files are never listed. It checks presence only; git owns the ref comparison. Non-action states store `newChanges: []`, and offline reuse keeps the previous list.
- Caches the result in `~/.cache/opencode/c4f-update-state.json` for 30 minutes, so repeated starts do not hit the network.
- Aligns the next refresh with `checkedAt + ttlMs`, so a warm cache refreshes when it expires instead of one full TTL after startup.
- Keeps the last known state for each repo when `git fetch` fails (offline or timeout), and marks it `offline`.
- Writes the cache atomically (temp file plus rename), so a concurrent read never sees partial JSON.

`scripts/c4f_update.py install` drops the entries of the repos it cloned or pulled, so a repo that
was just updated is not announced as behind on the next start. A running server keeps its in-memory
state until it restarts.

Advisory delivery stays on the stable `prompt` hook (`ctx.session.hook('prompt', ...)`) until the
native `experimental.step` hook is actually observed running for that session; the instruction-entry
channel is used opportunistically and latches off on failure (see
[Experimental API conventions](#experimental-api-conventions)). Prompt-fallback behavior:

- Runs at prompt admission, before attachment and skill resolution and durable inbox admission, so the edit becomes the canonical persisted user input.
- Appends a `<c4f-update-check>` block listing every repo that is `behind` or `not-installed`, including its last known count when the fetch was offline. For repos with pending agent changelogs it adds `New agent changelog files: changes/*.agent.md` and tells the model to read them after the approved update and execute their step-by-step tasks (breaking or multi-step follow-ups) instead of reading the human changelog or stopping at `install`.
- Injects once per session per advisory signature (`repo:state:behind` with `:agent-file1,agent-file2` appended when `newChanges` is non-empty), so the 30-minute refresh never repeats the block for the same state.
- Clears the per-session memory when nothing is pending, so a later regression with the same counts notifies again.
- Skips prompts that already carry the marker, which keeps retries and concurrent admissions idempotent.
- Degrades to probe-only when the runtime exposes neither the prompt hook nor a live experimental step hook.

Because the block is appended to the user's message, the user sees it in the transcript. It never
runs `git pull`, edits files, or bypasses approval. After the user agrees, the agent loads the
`c4f-update` skill and runs `scripts/c4f_update.py install`.

There is no slash command: the user triggers an update by asking the agent in plain language (for
example "update my C4F config"). Child sessions are sessions too, so a subagent can receive one
block; the text tells the model not to act on its own.

| Option (`ctx.options.updateCheck`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Disable the whole check |
| `ttlMs` | `1800000` | Cache lifetime and background refresh interval |
| `fetchTimeoutMs` | `4000` | Per-repo git timeout |
| `repos` | the two C4F repos | Override the probe targets |
| `stateFile` | `~/.cache/opencode/c4f-update-state.json` | Cache location |

`C4F_UPDATE_CHECK=0` disables the check without touching configuration.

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
  `sessionID`; only then does that session's duplicate fallback go quiet, so another session stays
  on fallback if its hook never fires.
- **Failures latch and never escape.** In the shared helper, synchronous throws, rejected promises,
  and invalid result shapes mark the capability `unsupported` so a removed API is not called again;
  setup and hook callbacks never throw. The decision transport demotes its OpenCode transport on any
  response-shape fault (falling through to direct adapters where configured); rejected calls fail
  closed at the decision port layer as `DecisionError`s.
- **Fallbacks are independent and idempotent.** They rely on stable APIs only (prompt hook, context
  system part, direct HTTP) and dedupe by session and signature.
- **No version-string gating.** OpenCode versions are hints; runtime probing and observed liveness
  decide behavior.

## Development

Run from the repository root:

```bash
node --check plugins/c4f-plugin/index.js
node --test "plugins/c4f-plugin/test/**/*.test.js"
python3 -m unittest discover -s plugins/c4f-plugin/test -p "test_*.py"
```

The code-retrieval indexer can also be used directly:

```bash
python3 src/modules/code-retrieval/scripts/index.py --root /path/to/repo
python3 src/modules/code-retrieval/scripts/index.py --root /path/to/repo --rebuild
```
