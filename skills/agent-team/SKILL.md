---
name: agent-team
description: "Lightweight runtime discipline for subagent dispatch with optional model selection and true session reuse. Curated model recommendations arrive automatically via injected system context; routine model choice must NOT call model_insights—use it only for live availability/pricing/variants or for a model not listed in the injected recommendations, with the slim model/scope/limit inputs; otherwise rely on the session default. Real sessionID-based resumption saves tokens, with clean error/stop handling and no permission bypass."
---

# agent-team

## Mission & Runtime Overrides

This skill governs **how** subagent calls are dispatched at the runtime boundary — never **what** work to split, **how** to organize waves/lanes, or **which** agent must handle a given task. Those decisions belong entirely to the calling agent.

Loading this skill overrides two default `subagent` tool behaviors:
1. **`model` is optional.** Omit it to inherit the session default model. Set `model` (format `provider/model`) only when deliberately choosing a different model or family — e.g. an independent audit/verification from another family, or a cheaper/faster model for routine work.
2. **Pass `sessionID` explicitly to reuse sessions** rather than spawning a fresh session on every turn.

## Model Selection

- **Recommendations arrive automatically for orchestrator/dispatching agents only.** The merged `c4f-plugin` `model-insights` module injects the advisory `<model_recommendations advisory, priority order>` block into system context for orchestrator/dispatching agents; **leaf subagents do not receive it** (and do not get the `model_insights` tool schema either). If you are a leaf subagent, do not expect recommendations or call `model_insights`; use the session default. As a dispatching agent, use the priority-ordered `provider/id[#variant]` entries and triggers as guidance for matching a model to the task; do not call `model_insights` just to read recommendations.
- **Default is no `model`.** Do not call `model_insights` for routine dispatches; just let the session default apply.
- **Call `model_insights` only when live runtime facts are needed.** Use the tool (orchestrator/dispatching agents only) when you need current availability, pricing/classification (`FREE` / `PAID` / `UNPRICED`), or variants for a model, or when considering a model that is not listed in the injected recommendations. Its inputs are the slim `model` (optional exact `provider/model`, optional `#variant`), `scope` (`all` default | `free`), `limit` (1–500, default 20), and optional `refresh` (boolean, forces a live refresh bypassing the 30 s TTL cache); omit `model` for the live enabled inventory or pass it for one model's detail. Output is compact; when truncated it appends `showing N of M model(s)`.
- **Discover, never invent.** Never guess or fabricate a `provider/model` string. Choose selectors found in the injected recommendations or returned by the live tool.
- **Recommendations are advisory; runtime is authority.** The injected block is config-derived and makes no availability claim. For availability, rely on `model_insights` live output; it is read-only and never enables, disables, or switches models.
- **Fallback on failure.** If `model_insights` fails or returns no usable model (including `STALE` or `UNAVAILABLE`), proceed with the session default model — do not stop (`BLOCKED`) or report the failure as blocking. A transient registry failure while stale last-known rows exist is shown with a stale banner; treat those rows as last-known, not live.

## Session Reuse Rules

The runtime reads arguments, not prose. **Writing "resume" in the prompt without passing `sessionID` silently spawns a brand-new session and wastes tokens.**

- **Track active sessions.** Keep lightweight internal state for sessions you open: `sessionID`, `agent`, `model` (or "default"), current scope/topic, and `status` (`running` vs `idle`).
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

When goals conflict, resolve in order: **1. authority & runtime safety** (no permission bypass, no invented models, treat injected recommendations as advisory and live runtime as availability authority, respect slot caps) → **2. runtime correctness** (real `sessionID` on resume, never join a running session, valid `provider/model` when given) → **3. context cleanliness** (spawn fresh when context is contaminated or independence is needed) → **4. token & cost efficiency** (reuse idle sessions with delta prompts).

## Error & Stop Conditions

- **Transport error** (timeout, 5xx, no response): retry the identical call **once** with the same `sessionID`. On a second failure, retire that session.
- **Permanent error** (expired/invalid `sessionID`, invalid parameters): do **not** retry the dead ID; spawn one fresh session with the failure context and note that prior session state was lost.
- **Authorization error (`Denied`):** **0 retries**; stop and report to the user.
- **Off-topic / empty / unusable output:** treat the session as contaminated, discard the result, and retire the session rather than building on it.
- **Session retirement cap:** retire a session after **2 consecutive failures** on the same task, when switching model/scope, or when accumulated context degrades output quality.
