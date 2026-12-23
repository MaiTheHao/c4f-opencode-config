/**
 * Shared capability/liveness helpers for integrations that touch OpenCode
 * experimental APIs.
 *
 * Rules enforced here:
 * - Never assume an experimental surface exists; probe container and method.
 * - Registration of an experimental hook is only "pending" until the wrapped
 *   callback is actually observed running for a session.
 * - Swallow failures, mark the capability unsupported, and latch so a broken
 *   API is not hammered repeatedly.
 * - Track liveness per session so state cannot leak across sessions.
 *
 * Zero external dependencies; pure ESM.
 */

const SESSION_ID_KEYS = ['sessionID'];

/**
 * Extract a usable session id from a hook event.
 * Accepts `event.sessionID` and `event.session?.id` when they are non-empty
 * strings. Anything else (missing/malformed events) returns `undefined`.
 */
function sessionIdOf(event) {
  try {
    if (!event || typeof event !== 'object') return undefined;
    for (const key of SESSION_ID_KEYS) {
      const direct = event[key];
      if (typeof direct === 'string' && direct.length > 0) return direct;
    }
    const nested = event.session?.id;
    if (typeof nested === 'string' && nested.length > 0) return nested;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Create a capability state cell.
 *
 * States: `unknown` -> `available` | `unsupported`.
 * `unsupported` is sticky (a broken API is never revived by a later success),
 * and the first recorded failure reason is kept.
 *
 * @param {string} [name] capability label for introspection/logging
 */
export function createCapability(name) {
  let state = 'unknown';
  let failureReason;

  const capability = {
    state() {
      return state;
    },
    markAvailable() {
      if (state === 'unknown') state = 'available';
      return state;
    },
    markUnsupported(reason) {
      state = 'unsupported';
      if (failureReason === undefined && reason !== undefined) {
        failureReason = reason;
      }
      return state;
    },
    reason() {
      return failureReason;
    },
  };

  Object.defineProperty(capability, 'name', {
    value: name,
    enumerable: false,
  });

  return capability;
}

/**
 * Track which sessions have actually observed an experimental callback.
 * Liveness is global (any callback ran) and per-session (that session's event
 * was seen). `seen(undefined)` returns global liveness; `seen(other)` only
 * matches that exact non-empty string session id.
 */
export function createLivenessTracker() {
  const sessions = new Set();
  let anyObserved = false;

  return {
    observe(sessionID) {
      anyObserved = true;
      if (typeof sessionID === 'string' && sessionID.length > 0) {
        sessions.add(sessionID);
      }
    },
    seen(sessionID) {
      if (sessionID === undefined || sessionID === null) return anyObserved;
      if (typeof sessionID !== 'string' || sessionID.length === 0) return false;
      return sessions.has(sessionID);
    },
    seenAny() {
      return anyObserved;
    },
    clear(sessionID) {
      if (sessionID === undefined || sessionID === null) {
        sessions.clear();
        anyObserved = false;
        return;
      }
      if (typeof sessionID === 'string') sessions.delete(sessionID);
    },
  };
}

/**
 * Register an experimental hook with three layers of protection:
 * 1. missing container / non-function hook or callback -> unsupported;
 * 2. synchronous throw while registering -> unsupported;
 * 3. rejected registration Promise -> unsupported + `onFailure` (swallowed).
 *
 * A resolved registration is still only pending: `alive()` stays false until
 * the wrapped callback actually runs. Callback errors (sync throw or rejected
 * promise) are swallowed. Liveness is recorded globally and per session.
 *
 * `registered` is a live getter: it becomes false if the registration promise
 * rejects (or if registration throws synchronously).
 *
 * @param {object} ctx OpenCode plugin context
 * @param {string} name experimental hook name
 * @param {Function} callback hook callback
 * @param {{ onFailure?: Function }} [options]
 */
export function registerExperimentalHook(ctx, name, callback, options = {}) {
  const capability = createCapability(name);
  const tracker = createLivenessTracker();
  const onFailure = options && typeof options.onFailure === 'function'
    ? options.onFailure
    : undefined;

  let registered = false;
  let registration;
  let disposed = false;
  let disposePromise;
  let settled;

  const reportFailure = async (error, reason) => {
    capability.markUnsupported(reason);
    if (!onFailure) return;
    try {
      const outcome = onFailure(error, { name, reason, capability });
      if (outcome && typeof outcome.then === 'function') await outcome;
    } catch {
      // Failure reporting must never escape.
    }
  };

  const wrapped = function wrappedExperimentalHook(...args) {
    try {
      tracker.observe(sessionIdOf(args[0]));
      capability.markAvailable();
    } catch {
      // Observation errors must never affect host hook execution.
    }

    let result;
    try {
      result = callback.apply(this, args);
    } catch {
      return undefined;
    }

    try {
      if (result && typeof result.then === 'function') {
        return Promise.resolve(result).then(
          (value) => value,
          () => undefined,
        );
      }
    } catch {
      return undefined;
    }
    return result;
  };

  if (typeof callback !== 'function') {
    capability.markUnsupported('callback-not-function');
    settled = Promise.resolve();
  } else if (typeof ctx?.session?.hook !== 'function') {
    capability.markUnsupported('hook-unavailable');
    settled = Promise.resolve();
  } else {
    try {
      registration = ctx.session.hook.call(ctx.session, name, wrapped);
      registered = true;
      if (registration && typeof registration.then === 'function') {
        settled = Promise.resolve(registration).then(
          () => undefined,
          (error) => {
            registered = false;
            return reportFailure(error, 'registration-rejected');
          },
        );
      } else {
        settled = Promise.resolve();
      }
    } catch {
      registered = false;
      capability.markUnsupported('registration-threw');
      settled = Promise.resolve();
    }
  }

  function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      try {
        const target = registration && typeof registration.then === 'function'
          ? await registration
          : registration;
        if (!target) return;
        if (typeof target === 'function') {
          await target();
        } else if (typeof target.dispose === 'function') {
          await target.dispose();
        } else if (typeof target.close === 'function') {
          await target.close();
        }
      } catch {
        // Best-effort disposal: teardown must never throw.
      }
    })();
    return disposePromise;
  }

  const handle = {
    get registered() {
      return registered;
    },
    capability,
    alive(sessionID) {
      return tracker.seen(sessionID);
    },
    dispose,
  };

  // Non-enumerable extras for tests/introspection without changing the
  // documented public shape.
  Object.defineProperties(handle, {
    settled: { value: settled, enumerable: false },
    liveness: { value: tracker, enumerable: false },
    isDisposed: { get: () => disposed, enumerable: false },
  });

  return handle;
}

/**
 * Probe `ctx.session.instructions.entry`. Returns the entry object only when
 * both `put` and `remove` are functions; `list` is optional. Otherwise
 * returns `undefined` so callers can fall back immediately.
 */
export function probeEntryApi(ctx) {
  try {
    const entry = ctx?.session?.instructions?.entry;
    if (!entry || typeof entry !== 'object' && typeof entry !== 'function') {
      return undefined;
    }
    if (typeof entry.put !== 'function' || typeof entry.remove !== 'function') {
      return undefined;
    }
    return entry;
  } catch {
    return undefined;
  }
}

/**
 * Invoke a function against a capability safely. Synchronous throws and
 * rejected returns mark the capability unsupported and latch; once
 * unsupported, subsequent calls return `undefined` without invoking `fn`
 * again. Never throws; async failures resolve to `undefined`.
 *
 * Extra arguments are forwarded to `fn`.
 */
export function guardedCall(capability, fn, ...args) {
  if (
    !capability
    || typeof capability.state !== 'function'
    || typeof capability.markUnsupported !== 'function'
  ) {
    return undefined;
  }

  try {
    if (capability.state() === 'unsupported') return undefined;
  } catch {
    return undefined;
  }

  if (typeof fn !== 'function') {
    try {
      capability.markUnsupported('not-a-function');
    } catch {
      // ignore
    }
    return undefined;
  }

  let result;
  try {
    result = fn(...args);
  } catch {
    try {
      capability.markUnsupported('call-threw');
    } catch {
      // ignore
    }
    return undefined;
  }

  const markAvailableSafe = () => {
    try {
      if (typeof capability.markAvailable === 'function') capability.markAvailable();
    } catch {
      // ignore
    }
  };

  try {
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).then(
        (value) => {
          markAvailableSafe();
          return value;
        },
        () => {
          try {
            capability.markUnsupported('call-rejected');
          } catch {
            // ignore
          }
          return undefined;
        },
      );
    }
  } catch {
    try {
      capability.markUnsupported('call-rejected');
    } catch {
      // ignore
    }
    return undefined;
  }

  markAvailableSafe();
  return result;
}

/**
 * Return true when `value` is an Array and every element satisfies
 * `predicate`. Predicate errors and holes are treated as failures. A
 * non-function predicate returns false.
 */
export function isArrayOf(value, predicate) {
  if (!Array.isArray(value)) return false;
  if (typeof predicate !== 'function') return false;
  try {
    for (let index = 0; index < value.length; index += 1) {
      let ok;
      try {
        ok = predicate(value[index]);
      } catch {
        return false;
      }
      if (!ok) return false;
    }
    return true;
  } catch {
    return false;
  }
}
