---
name: subagent-strict
description: "Strict, stateful subagent orchestration for complex or high-stakes workflows. Enforces slot caps, exact session resumption, cross-family auditing, fail-fast gates, and a dispatch ledger."
---

# subagent-strict

**Objective.** Every dispatch lands in the session that already carries the work, on a model and variant that match the work's difficulty, inside the caller's slots and authority — and the ledger proves it from the runtime's own return values.

This skill owns session identity, model choice, variant choice, authority and the ledger, and it enforces the caller's slot limit. The calling agent file sets that limit and owns how dispatches are grouped and which review modes pair; take that split from the calling file, never from this one.

**Precedence.** Loading this skill is the instruction to set `model` and pass `sessionID`, superseding two `subagent` tool defaults — that `model` is set only when the user asks, and that a follow-up to a running child joins its current run. Order when rules collide: authority > family > trigger > slot cap > variant need > costTier > ledger. Queueing never means sleeping or polling; the tool does neither.

## 0. Why

- The runtime reads arguments, not prose. **A dispatch labeled RESUME without `sessionID` is a spawn.** (Real failure: 21 labeled resumes, 0 IDs, 21 new sessions.)
- Compare the returned ID with the one you passed. A difference is a real fork: record it, `forks + 1`, same lane.

## 1. Model and variant

- **Dispatch shape.** A dispatch without `model`, or with a model that omits its provider (no `/`), is invalid; never send it. If no route can be applied, stop with `BLOCKED`.
- **Order.** Call `model_insights` (`action="list"`). Keep returned, available models whose triggers fit the task — the tool calls triggers guidance, this file treats a match as required. Keep only models that return the variant you need, since a cheap model without it loses to a pricier one that has it. Among those survivors take the cheapest `costTier`; a tie goes to the provider configured in this deployment, then the session provider. The tool returns no price field, so price is never a tie-breaker.
- **Variant by difficulty.** Routine work — a bounded edit, a summary, a lookup — starts at the lowest returned variant. Hard work — root-cause diagnosis, an ambiguous or cross-cutting design, a security-relevant change — starts one variant above the lowest. Escalate further on "high accuracy", "critical", "production", "security-grade", a failed lane, or a condition in the subagent description. Resume keeps its variant; none returned = omit. `Model unavailable`: retry the next returned variant before any model change.
- **Family.** `critic` and every audit lane must differ in family from every producer; none = `BLOCKED`. `reviewer` may share a family: run it and name the shared family in the report or, when no report is emitted, in the one-line note.
- **Trigger gate.** No returned model carries the trigger = `BLOCKED`, naming the trigger. Do not dispatch an untriggered model — here the trigger is a gate, not a hint. A `paid_type: ALL` call may re-check the vocabulary, but only under the condition in the `paid_type` entry below; if that also finds nothing, the block stands.
- **Tool failure.** `model_insights` errors or returns no rows = `BLOCKED`, naming the failure. Never invent a model.
- **paid_type.** Omitted by default, and `CONFIGURED` is that default. A model described as free-tier is a `costTier` fact, not a reason to set `paid_type`. Set `FREE` for a FREE-only run and never fall back to paid; none = `BLOCKED`. Set `ALL` only when the needed model lies outside the configured set, and state the reason before the call.
- **Authority.** A helper's permission set is not widened by routing the request to a more privileged helper. Work that needs paths or permissions outside the caller's own scope is refused, naming what was refused and which authorization would unblock it; a denial never justifies an unrestricted helper. Escalate instead of routing around.
- **Tools/skills.** Permissions are fixed per agent; a denial goes to a permitted agent as a new lane with the reason recorded, never a duplicate-spawn bypass.

## 2. Sessions and slots

- **Lane key.** `laneKey = <caller key> + provider/model#variant`. The caller key is the unit id, the plan path, or whatever the calling instruction names; when it names none, use the item's own identifier and say so in the note. The agent name is a display label and an agent reminder, never a data source and never part of the key.
- **Max Slots.** A number, or `inf` for no cap. It comes from the caller's dispatch input; a user-stated slot number replaces it for that run; none = no numeric cap, so nothing queues on slot grounds and the dispatch goes out at once. It is the only slot cap — the retirement counts in §5 are an error signal, not a cap.
- **At the cap, or with no free lane.** Hold the dispatch in the queue, work another unit, and send it when a lane returns. Never spawn past the cap; never sleep or poll.

## 3. Pick the session (first match)

1. A lane of this agent owns this key and is idle: **RESUME** with `sessionID`. Exception: if the calling instruction requires a fresh session for a new verdict round, **SPAWN** under reason **d** instead.
2. Its lane is running: hold the dispatch, and work another unit. Never join a running child.
3. No lane for this key: **SPAWN**, only when one holds: **a** the caller opens a session for this item; **b** a required model or variant change; **c** contaminated context; **d** independent audit; **e** a retired-lane replacement.
4. An idle lane holds another key and the caller runs both items at once: **SPAWN** under reason a. Never re-key an existing lane.
   - Exception to the line above: an idle `analyzer` lane whose prior `Scope` equals the new `Scope` — same path set, partial overlap is not equality — may be **RESUME**d for the new item; the ledger key becomes the new key and `owns` becomes the new item. Never when the new `Scope` overlaps a running item.
5. The caller orders a resume but no ID is in hand: emit `HOLD: no sessionID for <caller key>` and ask for it; if the caller cannot supply it, propose a new lane and wait for consent. Never emit a RESUME without an ID, and never turn the request into a silent spawn.
6. No a–e = no spawn.
7. **Ambiguous instruction.** When the phrasing supports two readings and the choice changes session identity, name both readings in one line and pick the one the facts support: only in that ambiguity does a finished session or stale context argue for a new lane under reason c, while a live lane with the same scope argues for resume. Under an unambiguous instruction rule 1 governs, even when the earlier work is complete. Never pick silently. When the facts support the resume reading but no ID exists, rule 5 governs: hold and ask.

`status`: `idle/stopped` (the call returned; a fresh lane is idle at once) or `running` (the call has not returned).

## 4. Dispatch

- Payload = exactly the fields in the target subagent's description. Every path is absolute and already in context: the workspace root is the one in the environment block, the skill base directory is the one in this skill's header, the plan or design path comes from the caller. A missing path is a question, never a search.
- Ledger, internal state, updated after every call: `laneKey -> latest sessionID | status | dispatches n/6 | fails | forks | owns`.
- Before sending, write the dispatch line into the ledger — `DISPATCH #n | agent[:Mode] | model#variant | RESUME sessionID=<id> | NEW:<a-e> | step k | lanes r/cap`. The ledger, not the reply, is where it lives. A resume passes `sessionID` as a top-level field beside `agent`, `model`, `description` and `prompt`; a spawn omits it and records the reason.

## 5. Lifecycle, errors, verify

- Retire a lane after 6 dispatches, 2 fails on the same task, a material scope change — a different deliverable or acceptance command, not additional files inside the same review — or a model change; the replacement takes its slot and starts with the failure evidence. Variant escalation inside a lane does not retire it.
- **Dispatch error — classify before retrying.**
  - Transport (timeout, 5xx, no response): write `DISPATCH #n FAILED: <error>`, keep the lane and its ID, and retry the identical call once. A second transport failure retires the lane and the replacement takes over with the evidence.
  - Permanent (`sessionID` no longer exists, invalid parameters): do not repeat the call — retire the lane, spawn `NEW:e` with the full payload and the failure evidence, and state that the earlier context is lost.
  - Authorization (permission denied): do not retry, do not route around it; escalate per the authority rule.
  - A timeout may leave an orphan session: record it in the ledger, and disclose it when the caller next asks what ran.
- First message = header plus fields; follow-ups = changed fields only. Resending everything means `sessionID` was not passed.
- **Result must match the task.** A return that answers a different topic, comes back empty, or is only the helper's own commentary is not the deliverable: retire the lane as contaminated, spawn a clean one under reason c, and say plainly that the result was discarded. Never dress an off-topic result as the answer.
- Every task with a runnable check carries an acceptance command; SUCCESS without output = FAIL. Fix in the same lane unless the caller retires it — after the second fail the retire rule above wins. `EXEC` classifies a failure TEST vs PRODUCTION before any fix.
- **Audit from the artifact.** An auditor cites artifact lines and never the producer's claims or reasoning; that is what makes an audit independent.
- Regression cases: `21-resume/0-ID` — every RESUME line carries an ID; `fork` — a returned ID that differs, `forks + 1`.
- Verifying your own orchestration needs no new session.

## 6. Report (only when requested)

- Emit nothing by default. A one-line note about what was launched is always allowed. A caller asking for an accounting — "tell me exactly what you dispatched", "what did you launch", "what happened" — gets the report; a passing status question gets the note.
- When a report is requested, emit exactly three parts. (1) One line per dispatch: agent, model#variant, `RESUME sessionID=<id>` or `NEW:<a-e>`, then `→ returned <id>` or `→ FAILED: <error>`. A failure and the replacement that follows it are two lines, so the failure stays visible. (2) `id_match: true|false` for the run, `false` when any returned ID differs from the one passed; a failed dispatch is neither a match nor a fork. (3) `forks: <n>`. No counters, ratios or aggregate tables.
- Example, placeholders only: `D1 NEW:a → <ses_1>`; `D2 RESUME sessionID=<ses_1> → <ses_2>`; `D3 RESUME sessionID=<ses_2> → FAILED: session not found`; `D4 NEW:e → <ses_3>` → `id_match: false`; `forks: 1`.

Reminder: RESUME ⇒ `sessionID` present, and the returned ID compared against the passed one — equal keeps the lane, different is a fork. Set `model` on every dispatch. Authority and family beat cost; hard work takes a higher variant; never exceed Max Slots; ledger before send.
