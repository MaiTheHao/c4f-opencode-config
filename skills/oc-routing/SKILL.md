---
name: oc-routing
description: "MUST use before ANY OpenCode subagent dispatch or resume. Reuse the latest `sessionID`, set `model` from `model_insights`, respect the caller's Max Slots, and write the dispatch ledger. Parallelism, batching and review pairing belong to the calling agent file."
metadata:
  version: 20
---

# oc-routing

**RESUME = PASS `sessionID`. SET `model`. RESPECT `Max Slots`. WRITE THE LEDGER.**

This skill owns session identity, model choice, slot limits and the ledger. The calling agent file owns how many dispatches run at once, how they are grouped, and which review modes pair. Never infer a split from this file.

Loading this skill is the explicit instruction to set `model` and pass `sessionID`, overriding tool hints ("omit model unless asked", "one session per task").

## 0. Why

- `sessionID: <id>` continues that session (history, decisions, file knowledge kept); send delta fields only.
- No `sessionID` = new empty session; everything is re-sent, repo re-read.
- The runtime reads arguments, not prose. **A dispatch labeled RESUME without `sessionID` is a spawn.** (Real failure: 21 labeled resumes, 0 sessionIDs, 21 new sessions.)
- After each call the returned ID must equal the passed one. If it differs, it is a real fork: record it, `forks + 1`, same lane.

## 1. ALLOW

- **Models**: call `model_insights` (`action="list"`); use only returned, available models whose triggers fit the task, never an unselected one; select the cheapest returned row (lowest costTier). CostTier tie = prefer the provider configured in this deployment (`providers` config), then the lower per-token price, then the session's runtime provider. No returned model lists the trigger = drop the `trigger` filter and pick the cheapest returned model whose trigger fits the lane, then `BLOCKED, naming it`.
- **paid_type**: omitted by default (explicit `CONFIGURED` is tolerated — it is the default); set it only when the user asks for it or the situation requires it (`ALL`, `FREE`). Special cases:
  - FREE-only (running on FREE, or the user asks for FULL FREE): `paid_type: FREE`, never fall back to PAID; the post-fallback selection filters on `paid_type: FREE` too; none = `BLOCKED`.
  - `paid_type: ALL`: only when the needed model lies outside the configured set, e.g. re-checking the tag vocabulary after a designated tag misses; state the reason before the call, and still select by `trigger` only. A broad discovery call does not make an untriggered model selectable.
- **Routing**: an audit lane must differ in family from every producer. No different-family model for `critic` = `BLOCKED`. No different-family model for `reviewer` = run, and name the shared family in the report.
- **Variants**: new lane = lowest returned variant; resume keeps its variant; escalation = next variant, then next model, only on "high accuracy", "critical", "production", "security-grade", a failed lane, or a condition in the subagent description; none returned = omit. The `Variants` column of the `list` table is authoritative — a `variants` call reads the same source; call it only to confirm a user-pinned variant name. `Model unavailable`: retry next returned variant before changing model.
- **Tools/skills**: permissions are fixed per agent; a denial goes to a permitted row (new lane, with reason), never a duplicate-spawn bypass.

## 2. Sessions and slots

`laneKey = row + provider/model#variant + <key named by the caller>` (for example the unit id or the plan path). Use the key the calling instruction gives; never invent a different split.

- `Max Slots` is either a number (the lane cap for that row) or `inf` (no cap). It comes from the calling agent's Subagents table; a user request that states a slot or concurrency number replaces it for that run. No table and no user-stated number = no numeric cap. This is the only hard numeric cap.
- At the cap: queue the dispatch until a lane is idle. Never spawn past it.
- Run dispatches in parallel or in sequence exactly as the calling instruction numbers them.

## 3. Pick the session (first match)

1. A lane of this row owns this key, idle/stopped: **RESUME** with `sessionID`.
2. Lane running: **queue** until it returns. Never resume a running lane.
3. No lane for this key: **SPAWN**, only for **a** the caller's instruction opens a session for this item; **b** a required model/variant change; **c** contaminated context; **d** independent audit; **e** a retired-lane replacement.
4. An idle lane with another key, and the caller's instruction runs both items at once: **SPAWN** under reason a. Never re-key an existing lane to a different item. Exception: an idle `analyzer` lane may be **RESUME**d for a new item when its prior `Scope` equals the new `Scope` (the same path set; partial overlap is not equality), and the lane keeps its current model#variant. Never resume when the new `Scope` overlaps another running item's `Scope`. Post-resume the ledger key becomes the new item's key and `owns` = the new item.
5. No free slot: queue. Never exceed `Max Slots`.

No a-e = no spawn.

`status`: `idle/stopped` (a lane you dispatched whose call has returned; a fresh lane is idle immediately) or `running` (its call has not returned yet).

## 4. Dispatch

- Payload = exactly the fields in the target subagent's description. Every path is absolute: repo root, plan or design path, skill base directory. Long or stable content travels by path, never pasted.
- Registry in the reply, updated after every call: `laneKey -> latest sessionID | status | dispatches n/6 | forks | owns`.
- Before sending write: `DISPATCH #n | row[:Mode] | model#variant | RESUME sessionID=<id> | NEW:<a-e> | step k | lanes r/cap`.
- **Call shape**: resume = top-level `sessionID` beside `agent`, `model`, `description`, `prompt`. Spawn omits it and records the reason.

## 5. Lifecycle and verify

- Retire a lane after 6 dispatches, 2 fails on the same task, material scope change, or model change; the replacement takes its slot and starts with the failure evidence. An escalated audit gets a fresh session.
- First message = header + fields; follow-ups = changed fields only (resending everything = `sessionID` not passed).
- Every task has an acceptance command; SUCCESS without output = FAIL. Fix in the same lane first, unless the calling instruction retires it. `EXEC` classifies a failure TEST vs PRODUCTION before any fix. Auditor must not repeat the producer's reasoning.
- Verifying your own orchestration needs no new session.

## 6. Final report (only when requested)

Default: emit nothing. Produce the report only when the user or the calling instruction explicitly asks for it.

Render a Mermaid `flowchart`, not a table: one node per agent/lane (`row, sessionID, status, dispatches n/6, owns`), one edge per dispatch (`Dn NEW:<a-e>` or `Dn RESUME <sessionID>`); a fork is a second node on the same lane. Put one footer line under it.

```mermaid
flowchart LR
  O["orchestrator"] -->|"D1 NEW:a muse#v"| A["analyzer, ses_a, idle, 1/6"]
  O -->|"D2 RESUME ses_a"| A
  O -->|"D3 RESUME ses_a -> ses_b"| B["analyzer, ses_b, idle, 1/6, fork"]
```

`D=__ R=__ N=__ C=__ L=__ S=__ F=__ | reuse __ | lanes <row> __/__ | rules bent: none`

`D` dispatch lines, `R` with `sessionID`, `N` without (spawns), `C` carried-over lanes resumed, `L` lanes opened, `S` distinct IDs, `F` real forks (returned ID != passed ID).

Checks: `D = R + N`, `N + C = L`, `S = L + F`; `S > L + F` = a labeled resume lacked `sessionID`; `N > L` = a lane spawned twice; `R/D < 0.70` with >8 units = failure; a resume claim without the actual ID is fabricated.

Count from the transcript, not memory: paste the runtime-returned `sessionID` beside every dispatch line and derive the counts from those lines.
