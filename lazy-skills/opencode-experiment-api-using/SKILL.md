---
name: opencode-experiment-api-using
---

# opencode-experiment-api-using

## Goal

Use OpenCode experimental APIs safely across host versions: never assume they
exist, never crash when they are removed, renamed, rejected, or silently
ignored, and always detect unavailability so a working fallback takes over.

## Rules

1. **Optional access only.**
   - Never call an experimental surface directly.
   - Probe the full path with optional chaining and check the exact method.
   ```js
   const entry = ctx?.session?.instructions?.entry;
   const canPut = typeof entry?.put === 'function';
   const canRemove = typeof entry?.remove === 'function';
   ```
   - Check container, method, and expected argument/result shape before use.
   - If any part is missing or not a function, mark the capability unsupported
     and use the fallback immediately.

2. **Never trust hook registration alone.**
   - `ctx.session.hook(name, callback)` can be missing, throw synchronously, or
     return a rejected promise. Guard all three.
   ```js
   function addHook(ctx, name, callback) {
     try {
       const hook = ctx?.session?.hook;
       if (typeof hook !== 'function') return false;
       const registration = hook.call(ctx.session, name, callback);
       if (registration && typeof registration.catch === 'function') {
         registration.catch(() => {});
       }
       return true;
     } catch {
       return false;
     }
   }
   ```
   - A host can also accept an unknown experimental hook and silently never call
     it. Treat registration as **pending**, not available.
   - Keep the fallback active until the callback is actually observed running
     (liveness flag per session or per capability). If the hook never fires,
     the fallback must remain active.
   - Once the experimental callback proves alive, disable only that specific
     fallback path to avoid duplicate notices/messages.

3. **Detect removal and failures explicitly.**
   Classify each experimental capability as `unknown`, `available`, or
   `unsupported`. Mark it `unsupported` when any of these happen:
   - Missing property/container/method (`undefined`, `null`, non-function).
   - Synchronous throw while probing or registering a hook.
   - Rejected Promise from an experimental method or hook registration.
   - Unexpected result shape (for example, expecting an array but receiving a
     non-array, or missing required fields).
   - Experimental hook was accepted at registration but never observed during a
     real operation (silent removal).
   - Provider/host rejects the experimental field or endpoint as unknown.
   - Package version checks may be used as a hint, but never as the only gate;
     runtime capability probing and observation are authoritative.

4. **Swallow, latch, and fall back.**
   - Experimental failures must never escape plugin setup or hook callbacks.
   - Wrap every call in `try/catch` or Promise `.catch()`.
   - On failure, switch to the fallback path and avoid repeatedly hammering a
     removed API (latch the failure per capability/session where appropriate).
   - Fallbacks must not depend on any experimental API and must be idempotent.
   - Preserve session isolation: cache keys and fallback flags must key by
     `sessionID` when the host API is session-scoped.

5. **Test every degradation path.**
   Required unit tests for any experimental API integration:
   - API absent (old host).
   - Container present but method missing / not a function.
   - Hook registration throws synchronously.
   - Hook registration returns a rejected Promise.
   - Method call throws or returns a rejected Promise.
   - Unexpected response shape is rejected safely.
   - Hook registration resolves but callback never runs; fallback still works.
   - Fallback path produces the expected behavior.
   - Malformed events and closed/killed/non-member sessions do not throw.
   - Session scoping does not leak state between sessions.

## Anti-patterns

- Direct calls such as `ctx.session.instructions.entry.put(...)` without
  probing.
- Treating a resolved `hook(...)` call as proof that the hook is supported.
- `.catch(() => {})` with no fallback and no capability state change.
- Gating behavior solely on an OpenCode version string.
- Letting an experimental probe or callback throw into plugin setup or hooks.
