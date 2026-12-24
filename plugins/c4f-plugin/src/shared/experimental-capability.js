/**
 * Shared capability/liveness helpers for integrations that touch OpenCode
 * experimental APIs.
 *
 * Rules enforced here:
 * - Never assume an experimental surface exists; probe container and method.
 * - Registration of an experimental hook is only "pending" until the wrapped
 *   callback actually runs and returns a non-`false` result for a session.
 * - Swallow failures, mark the capability unsupported, and latch so a broken
 *   API is not hammered repeatedly.
 * - Track liveness per session (bounded LRU) so state cannot leak across
 *   sessions.
 *
 * Zero external dependencies; pure ESM.
 */

import { createBoundedLru } from './lru.js';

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

export const DEFAULT_LIVENESS_SESSIONS = 2000;

/**
 * Track which sessions have actually observed a live experimental callback.
 * Liveness is global (any callback produced a non-`false` result) and
 * per-session (that session's event was seen). Sessions are retained in a
 * bounded LRU (default 2000) and can be cleared on dispose.
 *
 * `seen(undefined)` returns global liveness; `seen(other)` only matches that
 * exact non-empty string session id.
 */
export function createLivenessTracker(options = {}) {
  const rawMax = Number(options?.maxSessions);
  const maxSessions = Number.isFinite(rawMax) && rawMax >= 1
    ? Math.floor(rawMax)
    : DEFAULT_LIVENESS_SESSIONS;
  const sessions = createBoundedLru({ max: maxSessions });
  let anyObserved = false;

  return {
    observe(sessionID) {
      anyObserved = true;
      if (typeof sessionID === 'string' && sessionID.length > 0) {
        sessions.set(sessionID, true);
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
    get maxSessions() {
      return maxSessions;
    },
    get size() {
      return sessions.size;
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
 * the wrapped callback actually runs and returns a non-`false` result (sync or
 * resolved promise). A callback returning `false` or throwing/rejecting does
 * not mark liveness. Callback failures are swallowed and reported through
 * `onFailure` when provided. Liveness is recorded globally and per session.
 *
 * `registered` is a live getter: it becomes false if the registration promise
 * rejects (or if registration throws synchronously).
 *
 * @param {object} ctx OpenCode plugin context
 * @param {string} name experimental hook name
 * @param {Function} callback hook callback
 * @param {{ onFailure?: Function, maxSessions?: number }} [options]
 */
export function registerExperimentalHook(ctx, name, callback, options = {}) {
  const capability = createCapability(name);
  const tracker = createLivenessTracker({ maxSessions: options?.maxSessions });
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

  const reportCallbackFailure = (error, reason) => {
    if (!onFailure) return;
    try {
      const outcome = onFailure(error, { name, reason, capability });
      if (outcome && typeof outcome.then === 'function') outcome.catch(() => {});
    } catch {
      // Failure reporting must never escape.
    }
  };

  const markSuccess = (value, eventArg) => {
    if (value !== false) {
      try {
        tracker.observe(sessionIdOf(eventArg));
        capability.markAvailable();
      } catch {
        // Observation errors must never affect host hook execution.
      }
    }
    return value;
  };

  const wrapped = function wrappedExperimentalHook(...args) {
    const eventArg = args[0];
    let result;
    try {
      result = callback.apply(this, args);
    } catch (error) {
      reportCallbackFailure(error, 'callback-threw');
      return undefined;
    }

    try {
      if (result && typeof result.then === 'function') {
        return Promise.resolve(result).then(
          (value) => markSuccess(value, eventArg),
          (error) => {
            reportCallbackFailure(error, 'callback-rejected');
            return undefined;
          },
        );
      }
    } catch (error) {
      reportCallbackFailure(error, 'callback-thenable');
      return undefined;
    }
    return markSuccess(result, eventArg);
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
    try {
      tracker.clear();
    } catch {
      // Clearing liveness on dispose must never throw.
    }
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
 * Race a promise against a timer. On timeout rejects with an Error carrying
 * `code = 'TIMEOUT'`. The timer is always cleared and is `.unref()`'d when
 * available so it never keeps the process alive.
 *
 * @param {Promise|*} promise
 * @param {number} ms timeout in milliseconds; non-positive/invalid disables
 * @param {string} [label] operation label used in the timeout message
 */
export function withTimeout(promise, ms, label = 'operation') {
  const source = Promise.resolve(promise);
  if (!Number.isFinite(ms) || ms <= 0) return source;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${ms}ms`);
      error.code = 'TIMEOUT';
      reject(error);
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([source, timeout]).finally(() => {
    clearTimeout(timer);
  });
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
