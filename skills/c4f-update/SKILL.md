---
name: c4f-update
description: "Bootstrap and update the two C4F config repos: ~/.config/opencode (c4f-opencode-config) and ~/.agents/skills (c4f-agent-skills). Use to install or configure OpenCode, update or sync either repo, check whether it is behind, unblock an update, or explain changes after a pull."
---

# c4f-update

Two commands, one script. `install` is idempotent: it is both the first-run bootstrap and the everyday update, so the same command works on an empty machine, a half-installed one and a healthy one.

**Bootstrap check.** The script ships inside the config repo. When `~/.config/opencode/skills/c4f-update/scripts/c4f_update.py` is missing, clone first — `git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode` — then run the command below.

## Targets

| Repo | Role | Path (Linux/macOS) | Windows | Origin | Branch |
|---|---|---|---|---|---|
| `c4f-opencode-config` | `main` | `~/.config/opencode` | `%USERPROFILE%\.config\opencode` (fallback `%APPDATA%\opencode`) | `https://github.com/MaiTheHao/c4f-opencode-config.git` | `master` |
| `c4f-agent-skills` | `skills` | `~/.agents/skills` | `%USERPROFILE%\.agents\skills` | `https://github.com/MaiTheHao/c4f-agent-skills.git` | `master` |

`--repo PATH` (repeatable, global) targets another clone and skips the expected-origin/branch checks.

## What install does, per repo

| Step | Behaviour |
|---|---|
| Path missing or empty | `git clone` (creates parent dirs) |
| Path is a git repo | `pull --ff-only` when clean and behind, otherwise report and leave the tree untouched |
| Path is not a git repo and not empty | **Refuse.** Nothing is moved, renamed or deleted; print the one manual step |
| Deps | `npm install` when `package.json` exists and either `node_modules` is missing or `package.json`/`package-lock.json` changed since the last install (fingerprint stamped in `node_modules/.c4f-deps.json`); `--no-deps` skips |
| Config | Create `opencode.jsonc` (`$schema`, `experimental.subagent_depth: 2`) **only when absent**; an existing file is never rewritten (`--no-config` skips) |
| Advisory cache | Drop the entries of the repos this run cloned or pulled from `$XDG_CACHE_HOME/opencode/c4f-update-state.json`, so the next session is not told they are behind |

Repos are handled independently: a blocked `main` does not stop `skills` from being installed.

The advisory cache is best-effort: entries of repos this run did not touch are left alone, and the drop applies from the next server start.

## Contract

Priority when two rules disagree: this Contract > an explicit user request > the Workflow defaults.

| Forbidden in these repos | Why |
|---|---|
| `git reset --hard`, `git checkout -- .`, `git clean`, blind `git stash --include-untracked`, wholesale `--ours`/`--theirs` | Discards user work the script cannot restore |
| Overwriting `opencode.jsonc`, `cli.json`, `service.json`, `local/`, deleting `node_modules`, tracked `plugins/model-insights/*.json` | Runtime state and credentials, not repo content |
| Editing agent, skill or plugin files during an install/update | Upstream content is reported as drift, not repaired |

- **Fast-forward only.** Dirty, diverged, untracked-clash and in-progress states are user decisions: `references/manual-update.md`.
- The script never stages, commits or pushes; do not add it. Preserving local commits is the manual flow.

## Workflow

1. **Install** — `python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install`. Add `--only main` or `--only skills` when the user asks for one repo. On a machine with no clone this must be the first command.
2. **Read the output before reporting.** Each repo prints one block: `clone` / `update` / `state`, then `deps`, `config`, `local`. Report a run as successful only when its exit code is `0`; anything else is a verdict to report, never to smooth over.
3. **Report and stop.** Do not re-run `status` afterwards: `install` already printed the resulting state.

Use `status` only when the user asks a read-only question ("am I behind?"). Report like this:

```markdown
| Repo | Result | State |
|---|---|---|
| `~/.config/opencode` | cloned → `18d1ef8` | clean, deps installed, `opencode.jsonc` created |
| `~/.agents/skills` | updated `a0cfee8` → `fe110c0` (4 commits) | clean |

Local-only: `cli.json` / `service.json` are credentials, created by the OpenCode CLI.
```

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
| `status` | `--json` (machine-readable), `--no-fetch` (offline) |

`--repo PATH` is global: place it before the command (`… --repo /path/to/clone install`).

## Notes

- The first `install` on a fresh clone runs `npm install`; give the tool call a generous timeout (5-10 minutes) instead of killing it. Later runs re-run `npm install` only when `package.json`/`package-lock.json` changed since the last successful install, and skip it otherwise. Re-running `install` skips what is already done, so after a timeout simply run it again.
- Windows: run the same `python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py …` commands in PowerShell. There is no separate PowerShell wrapper.

**Final reminder:** fast-forward only — never `reset --hard`, `checkout -- .` or `clean` in these repos; report the drift, do not repair it.
