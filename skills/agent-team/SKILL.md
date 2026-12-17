---
name: agent-team
description: "Lightweight runtime discipline for multi-model subagent dispatch and true session reuse. Ensures valid model selection via model_insights, real sessionID-based resumption to save tokens, and clean error/stop handling without prescribing how the caller splits work or chooses agents."
---

# agent-team

## Mission & Runtime Overrides

This skill governs **how** subagent calls are dispatched at the runtime boundary — never **what** work to split, **how** to organize waves/lanes, or **which** agent/model must handle a given task. Those decisions belong entirely to the calling agent.

Loading this skill overrides two default `subagent` tool behaviors:
1. **Always specify `model` explicitly** (format `provider/model`) so the caller can leverage multiple models freely instead of defaulting to a single model.
2. **Pass `sessionID` explicitly to reuse sessions** rather than spawning a fresh session on every turn.

## Multi-Model Selection

- **Discover, never invent.** Call `model_insights` (`action="list"`) to see currently available models and variants. Never guess or fabricate a `provider/model` string; if `model_insights` fails or returns no usable model, stop (`BLOCKED`) and report the failure.
- **Caller's choice.** Pick whichever available model and variant best fit the task (cost, reasoning depth, speed, or model diversity for independent review). This skill imposes no fixed mapping between tasks and models.
- **Respect `paid_type` bounds.** Keep the default (`CONFIGURED`) unless a run explicitly requires `FREE` (never fall back to paid) or `ALL` (only when a needed model sits outside the configured set).

## Session Reuse Rules

The runtime reads arguments, not prose. **Writing "resume" in the prompt without passing `sessionID` silently spawns a brand-new session and wastes tokens.**

- **Track active sessions.** Keep lightweight internal state for sessions you open: `sessionID`, `agent`, `model`, current scope/topic, and `status` (`running` vs `idle`).
- **Reuse when context matches.** If an `idle` session already holds relevant context for the same `agent` and `model`, pass its `sessionID` as a top-level argument and send **only the new delta/follow-up** — do not re-send full background context.
- **Start fresh when reuse hurts.** Omit `sessionID` to open a new session when:
  - Switching to a different `agent` or `model`.
  - The existing session is currently `running` (never join an active run).
  - Prior context is stale, off-topic, or contaminated.
  - The caller explicitly needs an independent/fresh perspective.
- **Verify the returned ID.** Compare the returned `sessionID` against the one sent. If they differ, the runtime forked a new session — update your tracked ID accordingly.
- **Never fake a resume.** If continuing a session is required but no `sessionID` is available, either ask for it or explicitly start a fresh session with full context.

## Authority & Concurrency

- **Respect caller slot caps.** If the calling agent or user specifies a concurrency limit, do not dispatch past it; wait for running calls to return rather than sleeping or polling.
- **No permission bypass.** If a subagent returns `Denied`, stop that path and escalate to the user. Never reroute a refused action to a more privileged agent.

## Trade-off Rules

When goals or constraints conflict, resolve in this order:

1. **Authority & runtime safety** (no permission bypass, no invented models, respect `paid_type` and slot caps)
2. **Runtime correctness** (real `sessionID` on resume, never join a running session, valid `provider/model`)
3. **Context cleanliness** (spawn fresh whenever prior context is contaminated or independence is required)
4. **Token & cost efficiency** (reuse idle sessions with delta prompts; avoid overpaying on routine subtasks)

## Error & Stop Conditions

- **Transport error** (timeout, 5xx, no response): retry the identical call **once** with the same `sessionID`. On a second failure, retire that session.
- **Permanent error** (expired/invalid `sessionID`, invalid parameters): do **not** retry the dead ID; spawn one fresh session with the failure context and note that prior session state was lost.
- **Authorization error (`Denied`):** **0 retries**; stop and report to the user.
- **Off-topic / empty / unusable output:** treat the session as contaminated, discard the result, and retire the session rather than building on it.
- **Session retirement cap:** retire a session after **2 consecutive failures** on the same task, when switching model/scope, or when accumulated context degrades output quality.