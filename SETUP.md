# SETUP CỦA C4F

> **SETUP CỦA C4F** — MaiTheHao's personal OpenCode setup. Tightly coupled to C4F's workflow; it changes continuously and is not a stable public product. Copy, adapt, self-optimize, or share freely under MIT. No compatibility or support guarantee.

Setup, bootstrap, and update guide for MaiTheHao's personal C4F OpenCode setup and the [c4f-agent-skills](https://github.com/MaiTheHao/c4f-agent-skills) repo. Back to [README.md](README.md).

## Requirements

- `git` on `PATH` — the script stops immediately if missing.
- `python3` to run `c4f_update.py`.
- Node.js/`npm` when dependencies need installing (`npm install`).
- OpenCode 2.x.

## Target paths

| Repo | Role | Linux/macOS | Windows |
|---|---|---|---|
| `c4f-opencode-config` | `main` | `~/.config/opencode` | `%USERPROFILE%\.config\opencode` (fallback `%APPDATA%\opencode`) |
| `c4f-agent-skills` | `skills` | `~/.agents/skills` | `%USERPROFILE%\.agents\skills` |

Both repos use the `master` branch.

## Manual installation

```bash
git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
```

`install` sets up the first time, is safe to re-run for updates, and also installs process skills from [c4f-agent-skills](https://github.com/MaiTheHao/c4f-agent-skills) into `~/.agents/skills`.

> [!NOTE]
> On Windows, run the same commands in PowerShell using the path `$HOME\.config\opencode\skills\c4f-update\scripts\c4f_update.py`. There is no separate wrapper.

### What does `install` do?

| Step | Behavior |
|---|---|
| Path missing or empty | `git clone` (creates parent directories). |
| Path is a git repo | `git pull --ff-only` when clean and behind; otherwise report status and leave the tree untouched. |
| Path is not a git repo and not empty | **Refuse**; print manual steps only, without moving, renaming, or deleting anything. |
| Dependencies | Run `npm install` when `package.json` exists and `node_modules` is missing, or manifests changed since the previous install; `--no-deps` skips. |
| Configuration | Create `opencode.jsonc` (`$schema`, `experimental.subagent_depth: 2`) only when absent; never overwrite; `--no-config` skips. |
| Warning cache | Clear entries for just-cloned/pulled repos in `$XDG_CACHE_HOME/opencode/c4f-update-check-state.json` (legacy `c4f-update-state.json` fallback) so the next launch does not report them as behind. |
| Override migration | If legacy `plugins/model-insights/model_insights.override.json` exists, copy it byte-for-byte to canonical `plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` when absent; keep the legacy file. If both differ, keep both and print a conflict line; never overwrite. |

The two repos are handled independently: a blocked `main` does not stop `skills`. The first `install` may take a few minutes; if it times out, rerun it to skip completed parts.

## Install via AI agent

```text
Install C4F OpenCode Config on this machine.

1. If ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py does not exist yet, clone the repo:
   git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode
2. Run:
   python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
3. Report each repo's status. Only report success when exit code is 0. On error or a status needing manual handling, state the exact cause and next step; do not reset, clean, stash, or overwrite local data.
```

## Update

```bash
# Check status without changing anything
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py status

# Sync configuration, skills, and dependencies
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
```

Update one repo with `install --only main` or `install --only skills`. The script only fast-forwards; if local changes exist or branches diverged, see the [manual update guide](skills/c4f-update/references/manual-update.md).

### Flags and exit codes

| Command | Flag | Meaning |
|---|---|---|
| `status` | `--json` | Output status as JSON. |
| `status` | `--no-fetch` | Skip `git fetch` (use offline). |
| `install` | `--only both\|main\|skills` | Limit to one repo (default `both`). |
| `install` | `--no-deps` | Skip `npm install`. |
| `install` | `--no-config` | Do not create `opencode.jsonc`. |

`--repo PATH` is a global flag placed before the command (`… --repo /path/to/clone install`); it targets another clone and skips origin/expected-branch checks.

| Exit code | Meaning |
|---|---|
| `0` | Success / update completed |
| `10` | Updates available (`status`) — run `install` |
| `11` | Manual decision required |
| `20` | Precondition error (wrong origin/branch, detached HEAD, merge/rebase in progress…) |

## Update safety

- **Fast-forward only**: dirty state, diverged branches, untracked-file clashes, ahead-only commits, or in-progress merge/rebase stop for the user to decide.
- The script never automatically stashes, resets, cleans, checks out, resolves conflicts, stages, commits, or pushes. Do not use `git reset --hard`, `git checkout -- .`, `git clean -fd`, or `git stash drop` without per-path approval.
- Never overwrite `opencode.jsonc`, `cli.json`, `service.json`, `local/`, or model-insights overrides (`plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` and legacy `plugins/model-insights/model_insights.override.json`); do not delete `node_modules`.
- Do not modify agent, skill, or plugin files during install/update.
- In v3.5 the tracked `plugins/model-insights/*.json` files were removed upstream (`model-insights` is now a module in `c4f-plugin`). Copy local customizations of the old tracked `model_insights.json` into `model_insights.override.json`; the installer migrates the legacy override non-destructively and never deletes the legacy copy.
- Only report success on **exit code 0**. On error or a status needing manual handling, state the exact cause and next step; do not reset, clean, stash, or overwrite local data.

Detailed manual handling: [`skills/c4f-update/references/manual-update.md`](skills/c4f-update/references/manual-update.md).

## Local configuration

- `opencode.jsonc` holds machine-specific settings and is not committed; keep a backup if needed. The script creates it only when absent and never overwrites it.
- `cli.json` and `service.json` are credentials created by the OpenCode CLI, not from Git.
- `local/` is gitignored runtime data. Canonical swarm runtime path: `local/agents/swarm/board.db`; legacy `local/agents/swarm_state/bus.db` is read in place when the canonical file is absent, with no destructive move.
- `plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` is the gitignored canonical user override (whole-catalog replacement); legacy `plugins/model-insights/model_insights.override.json` is read only when the canonical override is absent. `model_insights.json` is the tracked default catalog; `model_insights.override.example.json` beside it documents the override format.

## Troubleshooting

- If skills are not recognized, check `~/.agents/skills` and rerun `install --only skills`.
- If `status` reports `dirty`, `diverged`, `untracked-clash`, or `ahead-only`, follow the [manual update guide](skills/c4f-update/references/manual-update.md).
