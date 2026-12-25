# Install & Update

Installation, bootstrap, and update guide for **C4F OpenCode Config** and the [c4f-agent-skills](https://github.com/MaiTheHao/c4f-agent-skills) skills repo. Back to [README.md](README.md).

## Requirements

- `git` on `PATH` — the script stops immediately if missing.
- `python3` to run `c4f_update.py`.
- Node.js/`npm` when dependencies need to be installed (`npm install`).
- OpenCode 2.x for this configuration.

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

The `install` command sets up the first time and is also used for later updates; it is safe to re-run. The command also installs the process skills from [c4f-agent-skills](https://github.com/MaiTheHao/c4f-agent-skills) into `~/.agents/skills`.

> [!NOTE]
> On Windows, run these same commands in PowerShell using the path `$HOME\.config\opencode\skills\c4f-update\scripts\c4f_update.py`. There is no separate PowerShell wrapper.

### What does `install` do?

| Step | Behavior |
|---|---|
| Path missing or empty | `git clone` (creates parent directories too) |
| Path is a git repo | `git pull --ff-only` when the tree is clean and behind; otherwise, report status and leave the working tree untouched |
| Path is not a git repo and not empty | **Refuse**; do not move, rename, or delete anything, only print manual steps |
| Dependencies | Run `npm install` when `package.json` exists and `node_modules` is missing, or `package.json`/`package-lock.json` changed since the previous install; `--no-deps` skips this |
| Configuration | Create `opencode.jsonc` (`$schema`, `experimental.subagent_depth: 2`) **only when it does not exist**; never overwrite an existing file; `--no-config` skips this |
| Warning cache | Clear entries for the repos that were just cloned/pulled from the update cache (`$XDG_CACHE_HOME/opencode/c4f-update-check-state.json`, reading legacy `c4f-update-state.json` if only that exists) so the next OpenCode launch does not report them as behind |
| Override migration | Non-destructive: if a legacy `plugins/model-insights/model_insights.override.json` exists, copy it byte-for-byte to the canonical merged path `plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` when absent (printing `migrate` lines); the legacy file stays in place. When both exist and differ, keep both and print a conflict line; never overwrite |

The two repos are handled independently: `main` being blocked does not stop the `skills` install.

The first `install` run may take a few minutes due to `npm install`. If it times out, run `install` again — the script skips parts that already completed.

## Install via AI agent

Paste this prompt into an AI agent with terminal command permissions:

```text
Install C4F OpenCode Config on this machine.

1. If ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py does not exist yet, clone the repo:
   git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode
2. Run:
   python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
3. Read the result and clearly report the status of each repo. Only report installation success if the command returns exit code 0. If there is an error or a status that needs manual handling, state the exact cause and next step; do not reset, clean, stash, or overwrite local data on your own.
```

## Update

```bash
# Check status without changing anything
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py status

# Sync configuration, skills, and dependencies
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
```

Update only one repo with `install --only main` or `install --only skills`. The script only fast-forwards; if there are local changes or the branch has diverged, see the [manual update guide](skills/c4f-update/references/manual-update.md).

### Flags and exit codes

| Command | Flag | Meaning |
|---|---|---|
| `status` | `--json` | Output status as JSON |
| `status` | `--no-fetch` | Skip `git fetch` (use when offline) |
| `install` | `--only both\|main\|skills` | Limit to one of the two repos (default `both`) |
| `install` | `--no-deps` | Skip `npm install` |
| `install` | `--no-config` | Do not create `opencode.jsonc` |

`--repo PATH` is a global flag placed before the command (`… --repo /path/to/clone install`), used to target another clone and skip the origin/expected-branch checks.

| Exit code | Meaning |
|---|---|
| `0` | Success / update completed |
| `10` | Updates available (`status`) — run `install` |
| `11` | Manual decision required |
| `20` | Precondition error (wrong origin/branch, detached HEAD, merge/rebase in progress…) |

## Update safety

- The script is **fast-forward only**. A tree with local changes (`dirty`), a diverged branch (`diverged`), an untracked file clash (`untracked-clash`), unpushed local commits (`ahead-only`), or an in-progress merge/rebase will stop so the user can decide.
- The script does not automatically `stash`, `reset`, `clean`, `checkout`, or resolve conflicts; it does not stage, commit, or push. Do not use `git reset --hard`, `git checkout -- .`, `git clean -fd`, or `git stash drop` without per-path approval.
- Never overwrite `opencode.jsonc`, `cli.json`, `service.json`, `local/`, or a user model-insights override (`plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` and the legacy `plugins/model-insights/model_insights.override.json`); do not delete `node_modules` (`npm install` runs only when missing or when manifests changed).
- Do not modify agent, skill, or plugin files during install/update.
- In v3.5 the tracked `plugins/model-insights/*.json` files are removed upstream because `model-insights` is now a module inside `c4f-plugin`. Before updating, copy any local customizations of the old tracked `model_insights.json` into `model_insights.override.json` (legacy or canonical path); the installer's non-destructive migration copies the legacy override to the canonical module directory and never deletes the legacy copy.
- Only report installation success when the command returns **exit code 0**. If there is an error or a status that needs manual handling, state the exact cause and next step; do not reset, clean, stash, or overwrite local data on your own.

The detailed manual handling procedure is in [`skills/c4f-update/references/manual-update.md`](skills/c4f-update/references/manual-update.md).

## Local configuration

- `opencode.jsonc` contains machine-specific settings and is not committed to Git. Keep a backup if needed; the script only creates the file when it does not yet exist and never overwrites it.
- `cli.json` and `service.json` are credentials created by the OpenCode CLI and do not come from Git.
- `local/` is gitignored and used for runtime data. v3.5 canonical runtime paths are `local/agents/swarm/board.db` and `local/agents/code-retrieval/code_bm25.db`; existing legacy files (`local/agents/swarm_state/bus.db`, `local/agents/retrieval/code_bm25.db`) are read in place when the canonical file is absent, with no destructive move.
- `plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json` is gitignored and is the canonical user override for model recommendations (whole-catalog replacement). The legacy `plugins/model-insights/model_insights.override.json` is read only when the canonical override is absent.
- `plugins/c4f-plugin/src/modules/model-insights/model_insights.json` is the tracked default catalog; `model_insights.override.example.json` beside it is the documented example override format.

## Troubleshooting

- If skills are not recognized, check `~/.agents/skills` and then run `install --only skills` again.
- If `status` reports `dirty`, `diverged`, `untracked-clash`, or `ahead-only`, follow the [manual update guide](skills/c4f-update/references/manual-update.md).
