<div align="center">

# OpenCode Configuration & Agents

**Custom agent definitions, model routing policies, and configuration optimized for OpenCode 2.x**

[![OpenCode 2.x](https://img.shields.io/badge/OpenCode-2.x-1f6feb?style=for-the-badge)](#)

</div>

---

> [!IMPORTANT]
> **OpenCode 2.x Compatibility**
> Agent configs adhere to the **V2 specification** — ordered permissions, action renaming (`shell` / `subagent` / `edit`), and native reasoning settings.

---

## Table of Contents

| Section | Section |
|---|---|
| [Overview](#overview) | [Agents](#agents) |
| [Quick Start](#quick-start) | [Routing & Skills](#routing--skills) |
| [External Skills Setup](#external-skills-setup-required) | [Sync & Update](#sync--update) |
| [Installation](#installation) | [Tooling & Diagnostics](#tooling--diagnostics) |
| [Directory Structure](#directory-structure) | [FAQ & Troubleshooting](#faq--troubleshooting) |

---

## Overview

This repository ships **two families of agents** plus the skills and tooling that keep them honest:

| | Family | What it does |
|:--:|---|---|
| | **Implementation** | Plan-driven and direct-edit build pipelines, split by effort. |
| | **Research** | Web research pipelines with evidence tiering, adversarial checking, and structured reports. |
| | **Routing** | Strict routing for dev and research lanes plus lite delegation for standard tasks; HIGH primaries pin roles and models. |
| | **Tooling** | Model routing table, catalog queries, retrieval indexer, and plugin tests. |

---

## Quick Start

> [!TIP]
> The two commands below are the fastest path to a working global install (Linux / macOS).
> Windows equivalents are in [Installation](#installation).

```bash
# 1) Config
git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode

# 2) Bootstrap: clones c4f-agent-skills, installs deps, seeds opencode.jsonc
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
```

`install` is idempotent — the same command is the first-run bootstrap and the everyday
[sync](#sync--update), so it is safe to re-run at any time.

---

## External Skills Setup (Required)

General agent workflow skills are managed in **[c4f-agent-skills](https://github.com/MaiTheHao/c4f-agent-skills.git)**.
Clone them into your **user agents directory**:

| OS | Target directory |
|---|---|
| Linux / macOS | `~/.agents/skills` |
| Windows | `%USERPROFILE%\.agents\skills` |

<details open>
<summary><b>Linux / macOS</b></summary>

```bash
mkdir -p ~/.agents
git clone https://github.com/MaiTheHao/c4f-agent-skills.git ~/.agents/skills
```

**Update:**

```bash
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install --only skills
```

</details>

<details>
<summary><b>Windows (PowerShell / Command Prompt)</b></summary>

```powershell
# PowerShell
New-Item -ItemType Directory -Force -Path "$HOME\.agents"
git clone https://github.com/MaiTheHao/c4f-agent-skills.git "$HOME\.agents\skills"
```

**Update:**

```powershell
python3 "$HOME\.config\opencode\skills\c4f-update\scripts\c4f_update.py" install --only skills
```

</details>

### Bundled skills in the external repo

| Skill | Purpose |
|---|---|
| `brainstorming` | Design thinking for direct-executor sessions; not for orchestration agents |
| `writing-plans` | Implementation plan drafting standard |
| `executing-plans` | Checkpoint-driven execution process |
| `git-commit` | Conventional commit analysis and staging |
| `mermaid` | Workflow and architectural diagrams |
| `skill-creator` | Skill creation, iteration, and evaluation workflow |
| `find-skills` | Skill discovery and installation |

> [!NOTE]
> `skills/subagent-strict` is the stateful routing skill for dev and research subagents; `skills/subagent-lite` is the lightweight delegation skill for standard tasks.
> Primary agents embed their lane parameters and audit rules in their own files, while research primaries keep a `### Routing` section.
> Source-tiering and confidence rules live inside each research subagent; there is no separate tiering skill.

---

## Installation

### Global Usage (Recommended)

Clone this repository into your **global OpenCode configuration directory**:

| OS | Config directory |
|---|---|
| Linux / macOS | `~/.config/opencode` |
| Windows | `%USERPROFILE%\.config\opencode` *(or `%APPDATA%\opencode`)* |

<details open>
<summary><b>Linux / macOS</b></summary>

```bash
# Clone opencode config
git clone https://github.com/MaiTheHao/c4f-opencode-config.git ~/.config/opencode

# Bootstrap or update: deps, skills repo, opencode.jsonc, verification
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install
```

</details>

<details>
<summary><b>Windows (PowerShell)</b></summary>

```powershell
# Clone opencode config
git clone https://github.com/MaiTheHao/c4f-opencode-config.git "$HOME\.config\opencode"

# Bootstrap or update: deps, skills repo, opencode.jsonc, verification
python3 "$HOME\.config\opencode\skills\c4f-update\scripts\c4f_update.py" install
```

</details>

### Per-Project Usage

1. Place `agents/` inside `.opencode/` at the project root.
2. Ensure skills exist in `~/.agents/skills` (or `.opencode/skills/`).

> [!WARNING]
> `opencode.jsonc` is gitignored and holds machine-local configuration; it is never pushed. Keep a local backup.

---

## Sync & Update

Both C4F repos are synced by **one idempotent script**, not by hand-written `git pull`
sequences — a bare `git pull` skips dependency installs, the skills repo, and `opencode.jsonc`
seeding.

| Command | What it does |
|---|---|
| `status` | Read-only preflight + divergence verdict (`--json`, `--no-fetch`) |
| `install` | Clone what is missing, fast-forward what is behind, install deps, seed `opencode.jsonc` |

```bash
# Am I behind? (read-only, changes nothing)
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py status

# Bootstrap or update both repos
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install

# One repo only
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install --only main
python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install --only skills
```

| Exit | Meaning | Next move |
|:---:|---|---|
| `0` | Done / already up to date | Nothing to pull |
| `10` | Update available (`status` only) | Run `install` |
| `11` | Human decision required | Manual flow in [`references/manual-update.md`](skills/c4f-update/references/manual-update.md) |
| `20` | Fatal precondition | Fix the clone: wrong origin/branch, detached HEAD, merge/rebase in progress |

> [!IMPORTANT]
> The script only fast-forwards. Dirty trees, local commits, diverged branches and untracked
> clashes stop it by design — it never runs `reset --hard`, `checkout -- .`, `clean`, or a blind
> stash. It also never stages, commits or pushes, and never rewrites an existing `opencode.jsonc`,
> `cli.json`, `service.json`, `local/` or `node_modules`.

Windows: run the same commands in PowerShell with the script path
`"$HOME\.config\opencode\skills\c4f-update\scripts\c4f_update.py"`. There is no separate wrapper.

---

## Directory Structure

```text
.
├── agents/                  # OpenCode agent definitions
│   ├── unrestricted.md      # Unrestricted all-mode agent: build-level permissions, empty instruction body
│   ├── slaves/              # Implementation: plan first, then wave builds
│   │   ├── builder.md       # Delegating orchestrator: dispatches approved plans, selective review
│   │   ├── planner.md       # Adversarial planner: evidence, rival designs, critic-audited plans
│   │   └── sub/             # Specialist subagents
│   │       ├── analyzer.md     # Read-only code tracing, `file:line` evidence
│   │       ├── critic.md       # Pre-implementation attack on designs/plans (ATTACK/PREMORTEM/PLAN_AUDIT)
│   │       ├── reviewer.md     # Independent diff review against the plan (EXEC/AUDIT)
│   │       ├── webscout.md     # External evidence: URL-cited API, version and deprecation claims
│   │       └── worker.md       # Executes one unit of an approved plan test-first, edits only its `Files`
│   └── research/            # Web research pipelines
│       ├── research-medium.md # Delegating orchestrator: scouts, units, one selective audit
│       ├── research-high.md   # Master orchestrator: waves, paired independent audits
│       └── sub/               # Research subagents
│           ├── auditor.md     # Independent claim audit (SKEPTIC/VERIFY)
│           ├── researcher.md  # Evidence gathering for one research unit
│           └── scout.md       # Web reconnaissance: tagged sub-questions, no answers
├── skills/                  # Local repo skills
│   ├── c4f-update/          # Bootstrap, update, deps/config seeding
│   ├── subagent-lite/       # Lightweight subagent delegation (standard tasks)
│   └── subagent-strict/     # Stateful routing & session reuse (dev + research lanes)
├── plugins/                 # Native plugins (loaded by OpenCode)
│   ├── model-insights/      # Live availability, pricing, variants, task triggers (read-only)
│   └── c4f-plugin/          # Repo update check + native code_retrieval tool
├── AGENTS.md                # Global working agreement (retrieval, evidence, change, safety rules)
├── package.json             # Dependencies (@opencode/plugin, effect, typescript)
└── opencode.jsonc           # Local OpenCode config (gitignored)
```

---

## Agents

Two agent families plus shared routing. The **authoritative, up-to-date list of primaries and subagents** lives in the [`agents/`](agents/) directory — treat the file tree above as the source of truth rather than duplicating it here.

| Family | Directory | Role |
|---|---|---|
| Implementation | [`agents/slaves/`](agents/slaves/) | Plan-first builds: `planner` produces a critic-audited plan, `builder` runs it in waves with independent review |
| Research | [`agents/research/`](agents/research/) | Effort-tiered research pipelines with shared research subagents |

Installed agent IDs are **namespaced by directory** — e.g. `slaves/builder`, `slaves/planner`, `slaves/sub/critic`, `research/research-high`, `unrestricted`.

> [!NOTE]
> The two primaries split the work: `planner` owns evidence, design and the
> approved plan; `builder` owns waves, workers and review pairing. How many
> workers run in parallel and how reviews pair lives in those agent files;
> `skills/subagent-strict` owns only session identity, model choice, slot limits and
> the ledger — not the split.

---

## Routing & Skills

| Layer | Location | Notes |
|---|---|---|
| Strict routing skill | `skills/subagent-strict/` | Stateful routing for **dev + research** lanes; session reuse |
| Lite delegation skill | `skills/subagent-lite/` | Lightweight subagent delegation for standard tasks |
| Repo update | `skills/c4f-update/` | `status` / `install` for both C4F repos |

**How routing resolves:**

1. Primary agents embed their **lane parameters** and **audit rules** in their own files.
2. **HIGH primaries** pin both roles and models explicitly.
3. All other primaries select the model from the strict routing skill's rules.
4. Research primaries dispatch `research/sub/*` units; each subagent applies the source-tier rubric inline.

---

## Tooling & Diagnostics

| Surface | Purpose |
|---|---|
| `model_insights` tool (`list`, `inspect`, `pricing`, `variants`) | Live models: provider, cost class, cost tier, triggers, variants |
| `code_retrieval` tool (`search`) | Tree-sitter AST + BM25 code search; build or refresh the index with the indexer CLI |

`model-insights` is read-only: it never filters, blocks, enables, or disables models.
Routing policy lives in the agent instructions, `subagent-strict` and `subagent-lite`; availability, pricing,
and variants come from the live OpenCode registry through `model_insights`, not a shell command.

---

## FAQ & Troubleshooting

<details>
<summary><b>Skills aren't being picked up</b></summary>

Verify the skills actually exist at the expected path:

```bash
ls ~/.agents/skills                    # Linux / macOS
dir "%USERPROFILE%\.agents\skills"     # Windows
```

For per-project installs, skills may also live in `.opencode/skills/`.
Update an existing clone with `python3 ~/.config/opencode/skills/c4f-update/scripts/c4f_update.py install --only skills`.

</details>

<details>
<summary><b>Windows paths differ from the docs</b></summary>

Use `%USERPROFILE%\.config\opencode` — or `%APPDATA%\opencode` if your OpenCode build resolves there. Skills go to `%USERPROFILE%\.agents\skills`.

</details>

<details>
<summary><b>Do I need the external skills repo?</b></summary>

Yes. The workflow skills are **required**; the local `skills/` folder only contains routing and repo update.

</details>

---

<div align="center">

**Built for OpenCode 2.x** · Run → ship

[Back to top](#opencode-configuration--agents)

</div>