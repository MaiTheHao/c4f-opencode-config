---
name: c4f-agent-optimize
description: Audit, refactor, and optimize multi-agent frontmatter permissions and instructions for OpenCode-based agent systems. Use when reviewing agent permission matrices, fixing command bypasses, balancing model agency with safety guardrails, or scoring restructuring proposals against hard security/runtime constraints.
---

# Agent Permission & Architecture Optimization (`c4f-agent-optimize`)

Optimize multi-agent frontmatter configurations (`permissions` and system prompt instructions) to maximize model agency, role separation, and token efficiency while strictly enforcing runtime safety invariants.

---

## 1. Execution Workflow

Execute these 4 phases in strict order:

1. **Audit & Parse Runtime Semantics:**
   - Read frontmatter `permissions` and body instructions of all target agents.
   - Trace rule evaluation order using **`findLast` wins** semantics (last matching rule takes precedence).
   - Classify each agent's execution mode: **Primary** (human-supervised) vs. **Headless Subagent** (autonomous; `ask` silently resolves to `allow`).
2. **Candidate Generation & Gate/Rubric Evaluation (Deterministic Script):**
   - Formulate 2–3 distinct refactoring proposals (e.g., *Minimal Diff Fix*, *Balanced Agency + Scoped Cleanup*, *Strict Isolation*).
   - **CRITICAL — NEVER compute scores or gate verdicts manually via LLM reasoning.** Construct a JSON input of gate booleans (`K1`–`K10`) and raw criterion scores (`C1`–`C9`, scale `0`–`5`) for every proposal, then execute `scripts/score_proposal.py` to enforce Blocker gates, compute exact weighted totals, and apply tie-breakers.
3. **Select Winning Proposal:**
   - Adopt the highest-ranked proposal returned with status `ACCEPTED` (`Total Score >= 85` and `0` Blocker violations). If none pass, iterate on the failing gates identified by the script and re-run.
4. **Deliver Diff, Matrix & Verification:**
   - Output exact YAML/Markdown diffs for each modified agent file.
   - Provide the updated **Permission Matrix** and runnable **Smoke/Bypass Verification Commands**.

---

## 2. Hard Design Constraints (Gates: `K1`–`K10`)

| ID | Constraint | Weight | Level | Pass Condition (`true` required) |
| :--- | :--- | :---: | :---: | :--- |
| **K1** | **No `allow` after Safety Floor `deny`** | 15 | **Blocker** | Safety floor `deny` rules sit last in matching order, or are enforced externally (sandbox/worktree/credential isolation). |
| **K2** | **Zero Partial / Bypassable Blocklists** | 15 | **Blocker** | No broad `allow` paired with narrow flag `deny` (e.g., `rm * allow` + `rm -rf deny`). Handle entire command families uniformly. |
| **K3** | **No `ask` Reliance on Headless Subagents** | 15 | **Blocker** | Subagents use `deny` or strict `allowlist` (since `ask` = `allow` in headless runs). Reserve `ask` for Primary agents only. |
| **K4** | **Secrets are Hard `deny`** | 10 | **Blocker** | `.env*`, private keys, tokens, and credential paths are `deny` (never `allow` or `ask`). |
| **K5** | **Role Boundaries Enforced via Permissions** | 10 | **Blocker** | Read-only agents have no `edit` or unrestricted `shell`; orchestrators/planners cannot `edit` source files; subagents cannot dispatch subagents. |
| **K6** | **Explicit Handling of Destructive Families** | 10 | **Blocker** | Explicit policy (`allow`/`ask`/`deny`) defined for: `rm *`, `rmdir`, `unlink`, `shred`, `git clean`, `git reset --hard`, `git restore`, `git checkout`, `git worktree remove`, `find -delete`, `find -exec rm`, `xargs rm`, and wrappers (`flock`, `xargs`, `env`, `bash -c`, `sh -c`, `timeout`, `nohup`, `setsid`). |
| **K7** | **No Inert `write`/`patch` Guards** | 5 | Mandatory | Use `action: edit` for file-modification rules; remove or annotate inert `write`/`patch` rules. |
| **K8** | **No Unintended Tool Hiding** | 5 | Mandatory | Only use `deny` on `resource: '*'` when intentionally hiding the entire tool category for that role. |
| **K9** | **No Impossible Prose Rules** | 5 | Mandatory | Every "never/must" rule in the agent body maps to a real permission rule or is explicitly labeled as a soft review/owner constraint. |
| **K10** | **Verification & Updated Matrix** | 10 | Mandatory | Include runnable verification checks (`opencode debug agents` / dispatch tests) and an updated permission matrix reflecting final rules. |

---

## 3. Evaluation Rubric (`C1`–`C9`, Scale `0`–`5`, Total `100`)

| ID | Criterion | Weight | High-Score Standard (`5/5`) | Verification Method |
| :--- | :--- | :---: | :--- | :--- |
| **C1** | **Irreversible Action Safety** | 20 | Blocks/asks all destructive families (`rm`, destructive `git`, `find -delete`, wrappers) and secret paths. | Audit rules by command family; test flag/wrapper variants. |
| **C2** | **Bypass & Partial-Block Elimination** | 15 | Zero broad-allow + narrow-deny pairs; entire command families handled consistently. | Test `rm -fr`, `rm -R`, `rm --recursive`, `find -exec rm`, `flock ...`. |
| **C3** | **Least Privilege & Role Separation** | 15 | `analyzer`/`critic`/`reviewer`/`webscout` strictly read/network-only; `builder`/`planner` no source edits; `worker` scoped to source+test; no privilege escalation. | Cross-check permission matrix against role definitions. |
| **C4** | **Runtime Semantics Accuracy** | 10 | Respects `findLast` wins; uses `action: edit`; intentional `resource: '*'`; proper Primary vs. Headless `ask` handling. | Trace rule evaluation order; run `opencode debug agents`. |
| **C5** | **Model Agency & Natural Flow** | 10 | Agents retain tools needed for core tasks (e.g., read-only shell allowlist for `builder`/`planner`); avoids permission-denied retry loops. | Count forced handoffs; check for prose-vs-permission friction. |
| **C6** | **Prose ↔ Permission Consistency** | 10 | Zero "illusion of safety"; every prompt constraint aligns with actual tool permissions. | Line-by-line audit of system prompt rules vs. frontmatter. |
| **C7** | **Context, Token & Delegation Efficiency** | 8 | Orchestrators stay lean to delegate heavy stdout tasks to `worker`, without forcing multi-round handoffs for trivial checks. | Measure tool-list prompt overhead and average round-trips. |
| **C8** | **Project / Owner Extensibility** | 7 | Global config defines Role Capabilities; Project config can override Context Guardrails without breaking the Safety Floor. | Test repo-level config merge order. |
| **C9** | **Maintainability & Auditability** | 5 | Concise, non-redundant rules; minimal, clean diffs; clear verification coverage. | Rule count, diff size, and test coverage. |

---

## 4. Architectural Reference Patterns

- **Global Agent Config = Role Capabilities:** Grant safe read-only `shell` allowlists (`git status`, `git diff *`, `git log *`, `ls *`) to `builder`/`planner` instead of `shell: '*' deny` so they don't waste delegation round-trips for simple state inspection.
- **Project / Owner Config = Context Guardrails:** Defer repo-specific restrictions (production locks, directory-specific write protections) to project-level overrides.
- **Scoped Cleanup for `worker`:** Deny `rm *` globally and allow only scoped artifact paths (e.g., `rm local/agents/work/*`) or rely on `edit` tools instead of pairing `rm * allow` with `rm -rf deny`.
- **Restrict `find` on Read-Only Agents:** Never grant bare `find * allow`. Replace with `glob`/`grep` tools or place explicit `deny` rules for `find * -delete*`, `find * -exec*`, `find * -execdir*`, `find * -ok*` after `find * allow`.
- **Safety Floor Placement:** Place hard `deny` rules (secrets, destructive families on subagents) at the **very bottom** of the `permissions` block so `findLast` wins guarantees they cannot be shadowed.