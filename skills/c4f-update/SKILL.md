---
name: c4f-update
description: "Bootstrap and update the two C4F config repos: ~/.config/opencode (c4f-opencode-config) and ~/.agents/skills (c4f-agent-skills), plus approval-gated cross-harness sync into Claude Code, Codex, and Antigravity. Use to install or configure OpenCode, update or sync either repo, sync cross-harness skills or the opencode MCP config, check whether it is behind, unblock an update, or explain changes after a pull."
---

# c4f-update

Three commands, one script. `install` is idempotent: it is both the first-run bootstrap and the everyday update, so the same command works on an empty machine, a half-installed one and a healthy one. `cross` is the approval-gated cross-harness branch.

**Bootstrap check.** The script ships inside the config repo. When `~/.config/opencode/skills/c4f-update/scripts/c4f_update.py` is missing, clone first — `git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode` — then run the command below.

## Targets

| Repo | Role | Path (Linux/macOS) | Windows | Origin | Branch |
|---|---|---|---|---|---|
| `c4f-opencode-config` | `main` | `~/.config/opencode` | `%USERPROFILE%\.config\opencode` (fallback `%APPDATA%\opencode`) | `https://github.com/MaiTheHao/c4f-opencode-config.git` | `master` |
| `c4f-agent-skills` | `skills` | `~/.agents/skills` | `%USERPROFILE%\.agents\skills` | `https://github.com/MaiTheHao/c4f-agent-skills.git` | `master` |

`--repo PATH` (repeatable, global) targets another clone and skips the expected-origin/branch checks.

## Cross-harness branch (approval required)

`~/.config/opencode/cross-harness/` ships the `opencode` MCP skill and `sync.py`. `c4f_update.py cross` mirrors those skill folders and merges the `opencode` MCP entry into external harnesses:

| Harness (`--harnesses` key) | Skills directory | MCP config |
|---|---|---|
| Claude Code (`claude`) | `~/.claude/skills/` | `~/.claude.json` |
| Codex (`codex`) | `~/.codex/skills/` | `~/.codex/config.toml` |
| Antigravity (`antigravity`) | `~/.gemini/config/skills/` | `~/.gemini/config/mcp_config.json` |

Env overrides `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `ANTIGRAVITY_CONFIG_DIR` are honored. Default selection is the harness folders that exist on this machine (`--harnesses all` or a comma list overrides).

- **Approval gate:** run `cross` only after the user explicitly approves it in the conversation and names which harnesses to sync. `install` never writes harness files; it only prints a `cross ...` hint when at least one harness is detected. If the user declines, skip and do not ask again this session.
- **What it writes:** copies `cross-harness/<skill>/` into each selected harness skills folder and safely merges `opencode` into that harness's MCP config (`mcpServers.opencode`, stdio proxy by default); other MCP servers/comments are preserved, and `opencode.jsonc` is never modified. `--no-mcp` syncs skills only; `--mcp-only` syncs MCP config only; `--mcp-transport stdio|http` picks the transport.

## What install does, per repo

| Step | Behaviour |
|---|---|
| Path missing or empty | `git clone` (creates parent dirs) |
| Path is a git repo | `pull --ff-only` when clean and behind, otherwise report and leave the tree untouched |
| Path is not a git repo and not empty | **Refuse.** Nothing is moved, renamed or deleted; print the one manual step |
| Deps | `npm install` when `package.json` exists and either `node_modules` is missing or `package.json`/`package-lock.json` changed since the last install (fingerprint stamped in `node_modules/.c4f-deps.json`); `--no-deps` skips |
| Config | Create `opencode.jsonc` (`$schema`, `experimental.subagent_depth: 2`) **only when absent**; an existing file is never rewritten (`--no-config` skips) |
| Cross-harness | Print `cross available ...` (detected harnesses) or `no external harness folder found` for `main`; never writes harness folders/configs without approval |
| Advisory cache | Drop the entries of the repos this run cloned or pulled from `$XDG_CACHE_HOME/opencode/c4f-update-check-state.json` (canonical; legacy `c4f-update-state.json` is also read/dropped if only it exists), so the next session is not told they are behind |
| Override migration | Non-destructive: when `plugins/model-insights/model_insights.override.json` exists, copy it to the canonical merged path `plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` if absent (prints `migrate` lines); leave the legacy copy in place. Never overwrite an existing canonical file: equal bytes print an "already canonical" line, different bytes print a conflict line and keep both |

Repos are handled independently: a blocked `main` does not stop `skills` from being installed.

The advisory cache is best-effort: entries of repos this run did not touch are left alone, and the drop applies from the next server start.

## Contract

Priority when two rules disagree: this Contract > an explicit user request > the Workflow defaults.

| Forbidden in these repos | Why |
|---|---|
| `git reset --hard`, `git checkout -- .`, `git clean`, blind `git stash --include-untracked`, wholesale `--ours`/`--theirs` | Discards user work the script cannot restore |
| Overwriting `opencode.jsonc`, `cli.json`, `service.json`, `local/`, deleting `node_modules`, or writing user model-insights overrides (`plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` canonical, legacy `plugins/model-insights/model_insights.override.json`) | Runtime state and credentials, not repo content. The tracked `plugins/model-insights/*.json` files are intentionally removed upstream in v3.5 when the module moved into `c4f-plugin`; copy local customizations into the override before updating |
| Editing agent, skill or plugin files during an install/update | Upstream content is reported as drift, not repaired |
| Writing into harness folders/configs (`~/.claude`, `~/.codex`, `~/.gemini/config`, or env overrides) without explicit user approval | Cross-harness sync is opt-in per run via `cross` |

- **Agent changelogs are part of the update.** Every release ships a human changelog (`changes/<version>.md`) and an agent task file (`changes/<version>.agent.md`). Read every `changes/*.agent.md` file the advisory names for a repo you updated (the human `changes/*.md` remains for humans; do not substitute it), and execute the step-by-step tasks it describes, including breaking or multi-step follow-ups, instead of stopping at `install`. Approval-gated actions (such as `cross`) still require explicit user approval.
- **Fast-forward only.** Dirty, diverged, untracked-clash and in-progress states are user decisions: `references/manual-update.md`.
- The script never stages, commits or pushes; do not add it. Preserving local commits is the manual flow.
- `cross` is the only command that writes outside the two repos, and only after approval; it delegates to `cross-harness/sync.py` (atomic writes, safe MCP merge).

## Workflow

1. **Install** — `python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install`. Add `--only main` or `--only skills` when the user asks for one repo. On a machine with no clone this must be the first command.
2. **Read the output, then any new agent changelogs.** Each repo prints one block: `clone` / `update` / `state`, then `deps`, `config`, `local`, and `main` may print `cross` plus any `migrate` lines (legacy model-insights override copied to the canonical module path, already canonical, or conflict keeping both — report the line and never resolve a conflict by overwriting). Report a run as successful only when its exit code is `0`; anything else is a verdict to report, never to smooth over. When the update advisory named new agent changelog files (`changes/*.agent.md`, paths relative to each repo root), read those files after `install` succeeds instead of the human `changes/<version>.md`; execute the step-by-step tasks they describe, including breaking or multi-step follow-ups, instead of stopping at `install` (approval-gated actions still follow the Contract).
3. **Cross-harness (only with approval).** When `install` exits `0` and the `main` block printed `cross      available for ...`, proactively ask the user once whether to sync cross-harness to the named harnesses (mention that it copies the `opencode` skill and merges the `opencode` MCP entry into their configs). If they approve, run `python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py cross` — add `--harnesses <subset>` if they chose specific harnesses, or `--no-mcp` / `--mcp-only` if requested. If they decline, skip; never run `cross` unapproved.
4. **Report and stop.** Do not re-run `status` afterwards: `install` already printed the resulting state. Include what each named agent changelog required and what you completed.

Use `status` only when the user asks a read-only question ("am I behind?"). Report like this:

```markdown
| Repo | Result | State |
|---|---|---|
| `~/.config/opencode` | cloned → `18d1ef8` | clean, deps installed, `opencode.jsonc` created |
| `~/.agents/skills` | updated `a0cfee8` → `fe110c0` (4 commits) | clean |

Cross-harness: not synced (approval not requested).
Local-only: `cli.json` / `service.json` are credentials, created by the OpenCode CLI.
```

When the user approved `cross`, add its result line, e.g. `Cross-harness: synced opencode skill + MCP (stdio) → Claude Code, Codex` (or the exact failure/verdict when `cross` exits non-zero).

A blocked or fatal repo gets its verdict and one next move, never a success table:

| Repo | Verdict | Exit | Next move |
|---|---|---|---|
| `~/.agents/skills` | `dirty` | 11 | commit or stash tracked edits, then `install` |

## Verdicts (`status`)

| Verdict | Exit | Meaning and next move |
|---|---|---|
| `up-to-date` | 0 | Nothing to pull, no local work |
| `local-changes` | 0 | Nothing to pull; local edits or untracked files only |
| `ready` | 10 | Clean and behind → `install` |
| `ahead-only` | 11 | Local commits not pushed; ask whether they are intentional |
| `diverged` | 11 | Local commits plus incoming; manual rebase flow |
| `dirty` | 11 | Behind, but modified tracked paths; commit or stash deliberately first |
| `untracked-clash` | 11 | An untracked file also exists upstream; rename it first |
| `wrong-origin`, `wrong-branch`, `no-origin` | 20 | Fix the clone before anything else |
| `in-progress`, `detached-head` | 20 | Finish/abort the merge/rebase, or check out the branch |
| `not-a-repo` | 20 | Path missing or not a git work tree |

## Flags

| Command | Flags |
|---|---|
| `install` | `--only both\|main\|skills` (default `both`), `--no-deps`, `--no-config` |
| `cross` | `--harnesses all\|claude,codex,antigravity` (default: detected), `--no-mcp`, `--mcp-only`, `--mcp-transport stdio\|http` |
| `status` | `--json` (machine-readable), `--no-fetch` (offline) |

`--repo PATH` is global: place it before the command (`… --repo /path/to/clone install`).

## Notes

- The first `install` on a fresh clone runs `npm install`; give the tool call a generous timeout (5-10 minutes) instead of killing it. Later runs re-run `npm install` only when `package.json`/`package-lock.json` changed since the last successful install, and skip it otherwise. Re-running `install` skips what is already done, so after a timeout simply run it again.
- Windows: run the same `python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py …` commands in PowerShell. There is no separate PowerShell wrapper.

**Final reminder:** fast-forward only — never `reset --hard`, `checkout -- .` or `clean` in these repos; report the drift, do not repair it. Run `cross` only after explicit user approval.
