# Team pipeline tiers

A team is a pipeline of tiers, not a ladder of effort. Each tier owns one kind of
decision and one artifact. A tier that owns no distinct artifact does not exist.

## The two tiers

| Tier | Owns | Produces | Runs |
| --- | --- | --- | --- |
| `slaves/planner` | evidence, design, falsification, critique disposition, user approval | `Status: APPROVED` plan files + one critique file | interactive |
| `slaves/builder` | wave batching, worker dispatch, review pairing, walkthrough | walkthrough + `Review verdict` | interactive |

The planner is the plan factory; the builder is its only consumer. The planner stops at
the approved plan path and never dispatches a worker. The builder starts from that path
and never re-authors an approved plan. The interface between the two sessions is the plan
file, never a pasted prompt.

## Handoff contract

1. The planner finishes a plan, saves it under `local/agents/work/<work-id>/plans/` with `Status: APPROVED`,
   reports the path and stops.
2. The builder opens that plan by path and starts at its wave step; it never re-authors an
   approved plan. A request that arrives without a plan goes back to the planner.
3. A missing design decision is `BLOCKED` with the exact question, returned to the planner.
   No session fills it.

## Permission posture

- Every orchestrator starts from `{ action: '*', resource: '*', effect: 'deny' }` and then
  allows exactly its role. Prose that is not backed by a rule is a defect, not a boundary.
- The interactive tiers can keep a broad allow because a human is present to approve and
  notice. A headless tier would start deny-by-default.
- Never create a "cheap tier" by weakening the subagent contract. Cost is chosen at the
  model layer by `oc-routing`; discipline lives in the agent file. A thin worker with a
  full permission set is the worst combination: unenforced and under-specified.
- Read-only roles (analyzer, reviewer) get no `edit` and no `subagent`. That is the only
  reliable way to keep review independent.

## Naming and rename

- Registered id = `<directory>/<basename without .md>`; the file name is the id.
- A rename is a file move. Permissions reference subagent ids, never the primary's own id,
  so a primary rename needs no permission edit — only the doc that lists tiers.
- Never keep two tiers whose difference is only slot count and review policy. Merge them,
  or make one an escalation of the other with a named trigger.

## Checklist for a new tier

1. Name the artifact it owns and the tier that consumes it.
2. Name what the runtime already provides and delete that from the file.
3. Write the permission diff from the nearest tier; justify every allow.
4. Close every status enum and give each status a branch in the parent.
5. Define the stop conditions: strike budget, dirty tree, missing decision, risk class.
6. Define the evidence the next tier can check without trusting prose.
7. Run the `oc-agent-authoring` checklist before saving.
