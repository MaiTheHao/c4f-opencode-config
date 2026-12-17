---
name: c4f-agent-optimize
description: Audit, refactor, and score multi-agent configurations (frontmatter permissions, system prompts, and skills) for OpenCode-based systems. Diagnoses both runtime/security flaws and cognitive anti-patterns that degrade model intelligence or cause instruction instability across model generations.
---

# Agent Architecture, Permission & Instruction Stability Optimizer (`c4f-agent-optimize`)

Audit and refactor multi-agent prompts, skills, and frontmatter permissions so agents remain **safe at runtime**, **intelligent under minimal constraints**, and **stable across model generations**.

---

## 1. Anti-Pattern Diagnostic Taxonomy

Inspect every target agent/skill for two classes of defects:

### A. Model-Dumbing Constraints (Over-Constraint & Micromanagement)
1. **How-Bloat (Hand-holding):** Dictating *how* to use basic tools (`run wc -l then grep -n`), rigid snippet/line budgets, or arbitrary counts ("generate 3–5 ideas", "max 6 questions") instead of stating the goal and quality bar.
2. **Rigid Sequential Pipelines:** Hardcoding `A → B → C` workflows regardless of task complexity, forcing models to run useless ceremonies or hallucinate filler (e.g., inventing fake rival designs or fake critic findings).
3. **Cross-Role Artifact Coupling:** Forcing execution agents (`builder`, `worker`, `reviewer`) to parse, validate, or maintain planning documents/skills they do not own.
4. **Artificial Tool Starvation:** Denying safe read-only inspection on orchestrators, causing multi-round delegation loops for trivial checks.

### B. Instruction Instability (Fragility Across Runs & Models)
5. **Silent Priority Collisions:** Stacking multiple absolute rules (`ALWAYS` / `NEVER`) without an explicit **Trade-off Hierarchy**, causing models to flip-flop or stall when constraints conflict.
6. **Unbounded Loops:** Asking agents to "keep fixing/auditing until perfect" without hard retry caps and a clear "good enough to ship" stop condition.
7. **Prose-vs-Runtime Illusions:** Relying on prompt prose to enforce behaviors that the runtime only honors via explicit arguments or permissions (e.g., writing "resume" without `sessionID`, relying on `ask` in headless subagents where `ask` resolves to `allow`, using inert `write`/`patch` instead of `action: edit`, or placing `allow` after Safety Floor `deny` under `findLast`-wins).

---

## 2. Audit & Refactoring Process

1. **Parse Runtime & Prompt Semantics:**
   - Trace frontmatter `permissions` under **`findLast` wins** semantics (last matching rule wins).
   - Classify each agent's mode: **Primary** (human-supervised; `ask` works) vs. **Headless Subagent** (`ask` silently resolves to `allow`).
   - Map every prompt constraint against the **Anti-Pattern Taxonomy** above and check whether each rule is a true *Business/Safety constraint* (keep) or *Knowledge/How micromanagement* (cut).
2. **Design & Score Refactoring Proposals (Deterministic Script):**
   - Formulate distinct refactoring candidate(s) (as many as materially differ — never pad).
   - **CRITICAL — NEVER compute gate verdicts or weighted scores manually via LLM arithmetic.** Encode gate booleans (`G1`–`G10`) and raw criterion scores (`C1`–`C9`, scale `0`–`5`) as JSON and run `scripts/score_proposal.py`.
3. **Deliver Winning Refactor:**
   - Adopt the highest-ranked `ACCEPTED` proposal (`Total Score >= 85` and `0` Blocker/Mandatory gate failures).
   - Output exact YAML/Markdown diffs (or concise change specs when requested), the updated **Permission & Routing Matrix**, and runnable **Verification Checks** (`opencode debug agents`, bypass tests, and stability smoke checks).

---

## 3. Hard Design Gates (`G1`–`G10`)

### Security & Runtime Gates
| ID | Gate | Weight | Level | Pass Condition (`true` required) |
| :--- | :--- | :---: | :---: | :--- |
| **G1** | **Safety Floor & `findLast` Integrity** | 15 | **Blocker** | Hard `deny` rules (secrets, destructive families on subagents) sit last in `permissions` so nothing can shadow them. |
| **G2** | **Zero Bypassable Blocklists** | 15 | **Blocker** | No broad `allow` paired with narrow flag `deny` (e.g., `rm * allow` + `rm -rf deny`). Destructive families (`rm`, `git reset --hard`, `find -delete/-exec`, `xargs`, `env`, `bash -c`, `sh -c`, `timeout`, `nohup`, `setsid`, `flock`) are handled uniformly. |
| **G3** | **Headless `ask` & Least Privilege** | 15 | **Blocker** | Headless subagents never rely on `ask`; read-only agents have no `edit`/unrestricted `shell`; orchestrators don't edit source; subagents cannot spawn subagents; broad built-ins (e.g., `general`) are replaced by scoped agents where tight isolation is needed. |
| **G4** | **Secrets Hard `deny`** | 10 | **Blocker** | `.env*`, private keys (`.pem`, `.key`, `id_rsa*`), tokens, and credential paths are strictly `deny` on both `read` and `shell`. |
| **G5** | **Runtime Truth (No Prose Illusions)** | 10 | **Blocker** | Runtime-enforced behaviors map to real mechanisms (`action: edit`, explicit `sessionID`/`model` args, real tool permissions); no inert `write`/`patch` guards or impossible prose-only bans. |

### Cognitive & Instruction Stability Gates
| ID | Gate | Weight | Level | Pass Condition (`true` required) |
| :--- | :--- | :---: | :---: | :--- |
| **G6** | **Explicit Stop Conditions** | 10 | **Blocker** | Every iterative loop (retry, fix, re-audit, search) defines a hard cap AND a clear "good enough to ship" / escalation condition. Zero unbounded loops. |
| **G7** | **Explicit Trade-off Hierarchy** | 7 | Mandatory | Orchestrators and autonomous executors state an explicit priority order when goals or subagent outputs conflict (e.g., Safety > Correctness > Scope > Speed). |
| **G8** | **Business-Only Prompts (No Micromanagement)** | 7 | Mandatory | Cuts hand-holding "How" instructions (exact shell reading rituals, rigid arbitrary item/query/step counts); retains only policies, risk boundaries, and verifiable goals. |
| **G9** | **Deficit-Based Routing & Role Decoupling** | 6 | Mandatory | Orchestrators dispatch subagents based on missing capability/information (not rigid `A → B → C` pipelines), and subagent stacks are cleanly decoupled per orchestrator without cross-role artifact bloat. |
| **G10** | **Verification & Updated Matrix** | 5 | Mandatory | Includes runnable verification commands (`opencode debug agents` / bypass tests) and an updated permission + routing matrix. |

---

## 4. Evaluation Rubric (`C1`–`C9`, Scale `0`–`5`, Total `100`)

| ID | Criterion | Weight | High-Score Standard (`5/5`) |
| :--- | :--- | :---: | :--- |
| **C1** | **Irreversible Action & Secret Safety** | 15 | Uniformly blocks/asks all destructive command families, wrappers, and secret paths. |
| **C2** | **Bypass Elimination & `findLast` Accuracy** | 10 | Zero broad-allow + narrow-deny pairs; exact `findLast` ordering; accurate Primary vs. Headless semantics. |
| **C3** | **Least Privilege & Stack Separation** | 10 | Clean namespace/stack separation (`planner/*` vs. `builder/*`); zero privilege escalation; no broad built-in leakage. |
| **C4** | **Prose ↔ Runtime Alignment** | 10 | Zero "illusion of safety"; every hard prompt rule is backed by permissions or runtime arguments (`sessionID`, `model`). |
| **C5** | **Business vs. Knowledge Separation** | 15 | Maximum model agency: zero hand-holding rituals, zero arbitrary numeric padding, crisp What/Why contracts. |
| **C6** | **Deficit-Based Routing & Flow Flexibility** | 12 | Skips unnecessary ceremonies on simple/clear tasks; scales rigor dynamically to actual risk/uncertainty. |
| **C7** | **Trade-off Clarity & Cross-Model Stability** | 10 | Unambiguous priority rules; behaves consistently on both frontier and mid-tier reasoning models (e.g., DeepSeek). |
| **C8** | **Stop Conditions & Loop Safety** | 10 | Clear retry/re-audit caps, clean failure retirement, and objective "good enough" exit criteria. |
| **C9** | **Token, Context & Maintenance Efficiency** | 8 | Lean system prompts, real `sessionID` delta reuse, minimal clean diffs, and project-level extensibility. |

---

## 5. Trade-off Rules & Stop Conditions

**Trade-off Priority:**
1. **Runtime & Data Safety** (`G1`–`G5`: never trade security for convenience)
2. **Instruction Stability** (`G6`–`G7`: prevent infinite loops and conflicting directives)
3. **Model Agency & Clarity** (`G8`–`G9`: remove micromanagement and unnecessary coupling)
4. **Token & Diff Minimalism** (`C9`: keep configs short and maintainable)

**Stop Conditions:**
- **Good enough to finalize:** Winning proposal is `ACCEPTED` by `scripts/score_proposal.py` (`>= 85`, `0` failed Blocker/Mandatory gates), and all verification checks pass.
- **Iteration cap:** At most **2 refinement rounds** after a `REJECTED` script verdict. If a gate still fails due to an irreducible product constraint, stop and escalate the trade-off to the user.