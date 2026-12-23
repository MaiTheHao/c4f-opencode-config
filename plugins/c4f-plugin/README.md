# c4f-plugin

OpenCode plugin for C4F repository hygiene. Features live under `src/modules/`; each module is
independent and is registered in `src/modules/registry.js`.

| Module | Purpose |
| --- | --- |
| `decision` | Code-only Decision Port API (`getDecisionPort(ctx)` / `createDecisionPort`) with multi-provider routing, fallback and cooldown |
| `codeRetrieval` | Native `code_retrieval` tool: Tree-sitter AST + BM25 code/docs search |
| `updateCheck` | Background probe of both C4F config repos, surfaced as an advisory in the next prompt |
| `swarm` | Peer-to-peer swarm board with agent factory (`swarm/<id>` definitions plus native primary/all agents), tools, hooks, and `/swarm`, `/swarm-status`, `/swarm-close` commands |

## Experimental API conventions

Experimental OpenCode surfaces (`ctx.session.hook('experimental.*')`,
`ctx.session.instructions.entry`, `ctx.experimental.generate.decisions`) may be absent, throw
synchronously, reject, return unexpected shapes, or accept registration and never fire. Shared
integration goes through `src/shared/experimental-capability.js`; the decision transport
feature-detects `ctx.experimental.generate.decisions` itself.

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

Degradation coverage lives in `test/shared/experimental-capability.test.js`,
`test/swarm/experimental-degradation.test.js`, `test/plugin.test.js`, and `test/decision/`.

## Module: decision

Code-only **Decision Port API** for calling decision models on `opencode`, `opencode-go`,
`openai` (GPT), `google` (Gemini) and custom providers. `opencode` / `opencode-go` models route
through OpenCode's `ctx.experimental.generate.decisions`; OpenAI/Google/custom providers have
direct HTTP adapters. The module registers **no** OpenCode tools, slash commands, hooks, or
network servers; it only exposes a JavaScript port.

```js
import { createDecisionPort, getDecisionPort } from './src/modules/decision/index.js';

const port = getDecisionPort(ctx); // wired by run(ctx) into a WeakMap, or:
const standalone = createDecisionPort({ models: ['opencode-go/jev-1.14', 'openai/gpt-6-luna'] });

const result = await standalone.predicate({ state: 'Refund requested', instructions: 'Is this urgent?' });
const choice = await standalone.choice({ state: '...', instructions: 'Pick one', criteria: { calm: 'Calm', firm: 'Firm' } });
const score = await standalone.score({ state: '...', instructions: 'Rate severity', criteria: ['low', 'mid', 'high'] });
```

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
transport), `openai` uses the `openai-decisions` direct adapter and `google` uses
`google-decisions`; alias `gemini/<id>` maps to `google` unless `providers.gemini` is configured.
Direct-adapter credentials resolve per provider in isolation: registry `apiKey` / `settings.apiKey`
(`{env:VAR}`) → OpenCode integration or CLI export/SQLite read-only store → legacy `auth.json` →
provider env (`OPENAI_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`).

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
> `ctx.experimental.generate.decisions` in `src/modules/decision/transports/opencode.js`
> (feature-detected; shape faults demote the OpenCode transport for the port instance and fall
> through to Direct HTTP for providers that have one). Verified against `@opencode/plugin@2.6.6`,
> which now exposes it and returns the unwrapped `GenerateDecisionResult`. Required for
> `opencode` / `opencode-go` models. Set `preferOpencodeApi: false` (or
> `providers.<id>.allowOpencodeApi: false`) to bypass it for direct providers entirely. Details:
> [`src/modules/decision/README.md`](src/modules/decision/README.md).

Full usage guide: [`src/modules/decision/README.md`](src/modules/decision/README.md).

## Module: code-retrieval

Registers one first-class tool, `code_retrieval`, backed by the Python indexer in
`src/modules/code-retrieval/scripts/` (the scripts ship with the plugin — there is no separate skill).
Reads go through a readonly FTS5 store; indexing happens exclusively via the
indexer CLI (`scripts/index.py`, incl. `--watch`).

| Action | Purpose |
| --- | --- |
| `search` (only) | Ranked code chunks for a symbol name or technical keyword. To build or refresh the index, run the indexer CLI once, then search again. |

Arguments: `query` (required for search), `top_k` (1–50, default 5), `root` (defaults to the session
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
session to another workspace therefore searches that workspace immediately — the setup location is
only a fallback for runtimes without session lookup.

The startup path does nothing in the background: there is no warm-up, no sync and
no spawned process. After a workspace switch the first search reads the new
workspace's database immediately.

### Opt-in flag: the database file

The tool does not maintain its own sync flag. The **index database is the flag**:

- `<root>/local/agents/retrieval/code_bm25.db` missing → `search` returns `NOT_INITIALIZED` and no
  Python process is spawned. A session that never touches code never pays for a repository scan.
- Database present (created by an explicit indexer CLI run) → `search` reads it directly.
- `C4F_RETRIEVAL_DB` / `codeRetrieval.db` relocate the database if needed.

`local/` is gitignored in the target repos, so initialization is per checkout and per worktree.

### Indexing with the CLI

The postings live in one FTS5 table (`fts_chunks`); the indexer CLI owns all writes.
To repair a hand-edited or stale database, run
`python3 src/modules/code-retrieval/scripts/index.py --root <root> --rebuild`.
The index remains under the gitignored `local/agents/retrieval/` directory.

A no-op indexer pass over an unchanged tree imports no Tree-sitter grammars
(the parser loads lazily only when a file hash actually changed).

### Startup behavior

There is no warm-up and no background sync: setup registers the tool and never
spawns the indexer. `C4F_RETRIEVAL_TOOL=0` disables the tool.

| Option (`ctx.options.codeRetrieval`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Register the tool at all |
| `scriptsDir` | `<module>/scripts` | Python indexer location |
| `root` | session directory | Default project root |
| `db` | `<root>/local/agents/retrieval/code_bm25.db` | Explicit database file |
| `codemode` | `false` | First-class tool; `true` moves it into Code Mode |

Failures are returned as tool content, never thrown. A search against a missing
index explains how to build it; a stale index names the rebuild command; without
a SQLite FTS5 driver the tool reports which runtime to use.

## Module: check-for-update

One cache file, one probe pipeline. The module probes the C4F repos and surfaces a single advisory
through the native channels or the next admitted prompt, so the model learns about an outdated
config through the conversation. The system prompt is never rewritten and there is no UI
notification.

The probe runs once at setup and never blocks startup:

- Probes both C4F repos with `git fetch` + ahead/behind (4 s timeout each, in parallel).
- Resolves the upstream from `@{u}` and fetches that remote, so remotes other than `origin` are supported. When a branch has no upstream set (for example after `git init` + `git pull`), it falls back to `origin/<branch>` if that ref exists.
- Caches the result in `~/.cache/opencode/c4f-update-state.json` for 30 minutes, so repeated starts do not hit the network.
- Aligns the next refresh with `checkedAt + ttlMs`, so a warm cache refreshes when it expires instead of one full TTL after startup.
- Keeps the last known state for each repo when `git fetch` fails (offline or timeout), and marks it `offline`.
- Writes the cache atomically (temp file + rename), so a concurrent read never sees partial JSON.

`scripts/c4f_update.py install` drops the entries of the repos it cloned or pulled, so a repo that was
just updated is not announced as behind on the next start. A running server keeps its in-memory state
until it restarts.

Advisory delivery stays on the stable `prompt` hook (`ctx.session.hook('prompt', …)`) until the
native `experimental.step` hook is actually observed running for that session; the
`session.instructions.entry` channel is used opportunistically and latches off on failure (see
[Experimental API conventions](#experimental-api-conventions)). Prompt-fallback behavior:

- Runs at prompt admission, before attachment and skill resolution and durable inbox admission, so the edit becomes the canonical persisted user input.
- Appends a `<c4f-update-check>` block listing every repo that is `behind` or `not-installed`, including its last known count when the fetch was offline.
- Injects once per session per advisory signature (`repo:state:behind`), so the 30-minute refresh never repeats the block for the same counts.
- Clears the per-session memory when nothing is pending, so a later regression with the same counts notifies again.
- Skips prompts that already carry the marker, which keeps retries and concurrent admissions idempotent.
- Degrades to probe-only when the runtime exposes neither the prompt hook nor a live experimental
  step hook.

Because the block is appended to the user's message, the user sees it in the transcript. It never runs
`git pull`, edits files or bypasses approval. After the user agrees, the agent loads the `c4f-update`
skill and runs `scripts/c4f_update.py install`.

There is no slash command: the user triggers an update by asking the agent in plain language (for
example "update my C4F config"). Child sessions are sessions too, so a subagent can receive one block;
the text tells the model not to act on its own.

| Option (`ctx.options.updateCheck`) | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Disable the whole check |
| `ttlMs` | `1800000` | Cache lifetime and background refresh interval |
| `fetchTimeoutMs` | `4000` | Per-repo git timeout |
| `repos` | the two C4F repos | Override the probe targets |
| `stateFile` | `~/.cache/opencode/c4f-update-state.json` | Cache location |

`C4F_UPDATE_CHECK=0` disables the check without touching configuration.

## Layout

```text
c4f-plugin/
├── index.js                          # Server part: Plugin.define({ id: 'c4f-plugin', setup })
├── src/
│   ├── setup.js                      # Sequential registry runner + lifecycle
│   ├── shared/                       # Shared option, env, fs, and lifecycle helpers
│   └── modules/
│       ├── registry.js               # Ordered module registry
│       ├── decision/                 # Code-only Decision Port API (getDecisionPort / createDecisionPort)
│       │   ├── index.js              # Public barrel (createDecisionPort, getDecisionPort, run, DecisionError)
│       │   ├── shared/               # guards, clock, usage, host-client helpers
│       │   ├── core/                 # Pure domain: constants, model-ref, endpoint, options, errors/, schema/, resilience/
│       │   ├── credentials/          # 4-tier provider-isolated resolver + sources/
│       │   ├── catalog/              # Lazy 4-source model/endpoint discovery, snapshot + sources/
│       │   ├── transports/           # OpenCode Decision API + OpenAI / Google HTTP adapters + shared/
│       │   └── runtime/              # port, executor, facade, lifecycle
│       ├── code-retrieval/           # Native tool + Python indexer
│       │   ├── index.js              # run(ctx, options) + tool registration
│       │   ├── config.js             # Options, root/db/scripts resolution
│       │   ├── store.js              # Readonly FTS5 store (node:sqlite, bun:sqlite fallback)
│       │   ├── tokenize.js           # Tokenizer (mirrors the Python side)
│       │   ├── render.js             # Markdown output
│       │   ├── schema.js             # Tool name, description, input schema
│       │   └── scripts/              # Python indexer (config, index, parser, storage, tokenizer)
│       │       └── parsers/          # Một file cho mỗi định dạng (code AST, python, yaml, markdown, json, html, css, xml)
│       ├── check-for-update/         # run(ctx, options) → probe + advisory channels
│       │   ├── index.js              # Probe scheduler + native/fallback advisory hooks
│       │   ├── probe.js              # git probe + state file
│       │   └── warn.js               # Advisory block + signature
│       └── swarm/                    # run(ctx, options) → native swarm plugin module
│           ├── index.js              # Module entry point
│           ├── agents/               # JS agent factory, registry, registration, definitions
│           ├── bootstrap/            # Container wiring + plugin factory
│           ├── contract/             # Constants, schemas, domain errors, version
│           ├── core/                 # Board service, wake engine, spaces, mentions
│           └── adapters/             # OpenCode plugin/runtime, SQLite store, git workspace
└── test/
```

## Module interface

Every directory under `src/modules/` is one module and exposes exactly one entry point:

```js
export async function run(ctx, options) {
  // ...
}
```

`run` may return a handle with `dispose()`; setup collects handles and disposes them in reverse order.
Modules run sequentially in `registry.js` declaration order, and each registry key is the module's
option namespace under `ctx.options` (for example `ctx.options.updateCheck`).

To add a feature:

1. Create `src/modules/<name>/index.js` with `export async function run(ctx, options)`.
2. Import it into `src/modules/registry.js` in the desired execution order.

## Installation

For a global installation, place this directory at `~/.config/opencode/plugins/c4f-plugin/`. For a
project-local installation, use `.opencode/plugins/c4f-plugin/`. Dependencies are managed by the
repository root `package.json`; OpenCode loads local plugin directories from these locations at
startup.

## Development

Run from the repository root:

```bash
node --check plugins/c4f-plugin/index.js
node --test "plugins/c4f-plugin/test/**/*.test.js"
python3 -m unittest discover -s plugins/c4f-plugin/test -p "test_*.py"
```

The indexer can also be used directly:

```bash
python3 src/modules/code-retrieval/scripts/index.py --root /path/to/repo
python3 src/modules/code-retrieval/scripts/index.py --root /path/to/repo --rebuild
```
