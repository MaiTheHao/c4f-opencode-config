---
name: oc-routing
description: "MUST use before ANY OpenCode subagent dispatch or resume. Reuse the latest `sessionID`, set `model` from `model_insights`, respect the caller's Max Slots, and write the dispatch ledger. Parallelism, batching and review pairing belong to the calling agent file."
metadata:
  version: 16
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

- **Models**: call `model_insights` (`action="list"`); use only returned, available models whose triggers fit the task, never an unselected one. FREE-only (running on FREE, or user asks FULL FREE): `paid_type: FREE`, never fall back to PAID; none = `BLOCKED`. No returned model lists the trigger = the fallback above — drop the `trigger` filter and pick the cheapest returned model whose trigger fits the lane, then `BLOCKED, naming it`. The FREE-only constraint applies to the post-fallback selection too; when FREE-only is active the fallback filters on `paid_type: FREE` and never selects PAID.
- **Routing**: the vocabulary is the `triggers` field of rows returned by the `model_insights` tool; the calling agent file designates the lane's trigger tag(s) and escalation tag(s) from tool output; to refresh or verify a tag, call the tool — never read any metadata file. Resolution order per dispatch: first call `model_insights list` with `trigger: <designated tag>` and a low `limit`; select the cheapest returned row (lowest costTier); on escalation keywords use the designated escalation tag. A broad call (no `trigger` filter, low `limit`) is only for discovering the available tag vocabulary when a designated tag misses; use `paid_type` only when FREE-only is active. If the designated tag returns no row, drop the `trigger` filter and pick the cheapest returned model whose trigger fits the lane; none = `BLOCKED`, naming the trigger tag. This rule encodes the resolution order only, never a concrete model ID, variant, price, or enabled state. Escalate (higher variant, then next model) only on "high accuracy", "critical", "production", "security-grade", a failed lane, or a condition in the subagent description. Audit model must differ in family from every producer; if none does, say so in the report.
- **Variants**: new lane = lowest returned variant; resume keeps its variant; escalation = next one; none returned = omit. `Model unavailable`: retry next returned variant before changing model. Any model/variant change ends the lane.
- **Advisory**: `model_insights` is read-only, never filters or blocks. These rules are the policy, not a runtime allowlist.
- **Tools/skills**: permissions are fixed per agent; a denial goes to a permitted row (new lane, with reason), never a duplicate-spawn bypass. A child does not inherit your skills; name the path in the payload.

## 2. Sessions and slots

`laneKey = row + provider/model#variant + <key named by the caller>` (for example the unit id or the plan path). Use the key the calling instruction gives; never invent a different split.

- Lanes per row <= `Max Slots` from the calling agent's Subagents table (no table: 2; `inf`: no cap). This is the only hard numeric cap.
- At the cap: queue the dispatch until a lane is idle. Never spawn past it.
- Run dispatches in parallel or in sequence exactly as the calling instruction numbers them.

## 3. Pick the session (first match)

1. A lane of this row owns this key, idle/stopped: **RESUME** with `sessionID`.
2. Lane running: **queue** until it returns. Never resume a running lane.
3. No lane for this key: **SPAWN**, only for **a** the caller's instruction opens a session for this item; **b** a required model/variant change; **c** contaminated context; **d** independent audit; **e** a retired-lane replacement.
4. An idle lane with another key, and the caller's instruction runs both items at once: **SPAWN** under reason a. Never re-key an existing lane to a different item. Exception: for analyzer lanes, an idle lane whose prior Scope matches the new item's Scope may be **RESUME**d instead of SPAWNed (match test as the orchestrator files define it: the new item's Scope paths match the lane's prior Scope; never re-key to an unrelated scope); only when the lane keeps the same model#variant as its current route; never resume when the new Scope intersects another running item's scope. Post-resume the ledger key becomes the new item's key and `owns` = the new item.
5. No free slot: queue. Never exceed `Max Slots`.

No a-e = no spawn.

`status`: `idle/stopped` (a lane you dispatched whose call has returned; a fresh lane is idle immediately) or `running` (its call has not returned yet).

## 4. Dispatch

- Payload = exactly the fields in the target subagent's description; long or stable content by path.
- Inline-first: don't delegate an edit of <= 3 lines you already hold.
- Registry in the reply, updated after every call: `laneKey -> latest sessionID | status | dispatches n/6 | forks | owns`.
- Before sending write: `DISPATCH #n | row[:Mode] | model#variant | RESUME sessionID=<id> | NEW:<a-e> | step k | lanes r/cap`.
- **Call shape**: resume = top-level `sessionID` beside `agent`, `model`, `description`, `prompt`. Spawn omits it and records the reason.

## 5. Lifecycle and verify

- Retire a lane after 6 dispatches, 2 fails on the same task, material scope change, or model change; the replacement takes its slot and starts with the failure evidence. An escalated audit gets a fresh session.
- First message = header + fields; follow-ups = changed fields only (resending everything = `sessionID` not passed).
- Every task has an acceptance command; SUCCESS without output = FAIL. Fix in the same lane first, unless the calling instruction retires it. `EXEC` classifies a failure TEST vs PRODUCTION before any fix. Auditor must not repeat the producer's reasoning.
- Verifying your own orchestration needs no new session.

## 6. Final report (show arithmetic)

`D`=dispatch lines, `R`=with `sessionID`, `N`=without (spawns), `C`=carried-over lanes resumed, `L`=lanes opened, `S`=distinct IDs seen, `F`=real forks.

```
Dispatches D=__ | Resumes R=__ | Spawns N=__ | Carried C=__ | Lanes L=__ | Sessions S=__ | Forks F=__
Reuse R/D = __ (target >= 0.70 when units > 8)
Lanes by row: __/Max Slots __
Keys: __ -> lane (one line each)
Spawns: #dispatch -> reason a-e | lane
Forks: lane -> old ID -> latest ID | none
Resume failures: none | #dispatch -> reason (omitted sessionID, stale ID, not found)
Rules bent: none | <rule, why>
```

Checks: `D = R + N`; `N + C = L`; `S = L + F`. `S > L + F` = a labeled resume lacked `sessionID`: find it. `N > L` = a lane spawned twice. `R/D < 0.70` with >8 units = failure. Never write "resumed" without the ID actually passed.

Count from the transcript, not memory: paste the runtime-returned `sessionID` beside every dispatch line and derive `D/R/N/L/S/F` from those lines. If you did not pass a `sessionID`, `R` is 0. A resume claim without its ID is a fabricated number.
