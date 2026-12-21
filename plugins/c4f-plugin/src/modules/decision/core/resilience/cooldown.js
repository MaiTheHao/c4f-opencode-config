import { nowFrom } from '../../shared/clock.js';
import { classifyDecisionFailure, shouldCooldownFailure } from '../errors/index.js';

export function modelKey(ref) {
  if (typeof ref === 'string') return ref;
  if (ref && typeof ref === 'object') return ref.canonicalRef ?? ref.ref ?? ref.id ?? String(ref);
  return String(ref);
}

function attachChainMetadata(runnable, skippedPrimary, priorPrimaryFault) {
  Object.defineProperty(runnable, 'chain', { value: runnable, enumerable: false });
  Object.defineProperty(runnable, 'runnable', { value: runnable, enumerable: false });
  Object.defineProperty(runnable, 'skippedPrimary', { value: skippedPrimary, enumerable: false });
  Object.defineProperty(runnable, 'priorPrimaryFault', { value: priorPrimaryFault, enumerable: false });
  return runnable;
}

/**
 * In-memory per-model cooldown tracker. The final element of a chain is
 * always retained by `selectRunnableChain` so there is always at least one
 * model left to try.
 */
export function createCooldownTracker({ cooldownMs = 0, clock } = {}) {
  const entries = new Map();
  const now = () => nowFrom(clock);
  const effectiveCooldownMs = Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : 0;

  function prune() {
    const current = now();
    for (const [key, entry] of entries) {
      if (entry.until <= current) entries.delete(key);
    }
  }

  function isCoolingDown(model) {
    const key = modelKey(model);
    const entry = entries.get(key);
    if (!entry) return false;
    if (entry.until <= now()) {
      entries.delete(key);
      return false;
    }
    return true;
  }

  function noteFailure(model, kindOrError, maybeError) {
    const key = modelKey(model);
    let kind = typeof kindOrError === 'string' ? kindOrError : kindOrError?.kind;
    const error = maybeError ?? (kindOrError && typeof kindOrError === 'object' ? kindOrError : undefined);
    if (!kind && error) {
      kind = classifyDecisionFailure(error).kind;
    }
    if (!shouldCooldownFailure(kind) || effectiveCooldownMs <= 0) return;
    entries.set(key, {
      until: now() + effectiveCooldownMs,
      kind,
      error,
    });
  }

  function lastFault(model) {
    const key = modelKey(model);
    const entry = entries.get(key);
    if (!entry || entry.until <= now()) return undefined;
    return entry.error;
  }

  function selectRunnableChain(chain = []) {
    const list = Array.isArray(chain) ? chain.filter((entry) => entry !== undefined && entry !== null) : [];
    if (list.length === 0) {
      return attachChainMetadata([], false, undefined);
    }
    const primary = list[0];
    const primaryCooling = isCoolingDown(primary);
    let runnable = list.filter((entry) => !isCoolingDown(entry));
    if (runnable.length === 0) {
      runnable = [list[list.length - 1]];
    }
    const skippedPrimary = primaryCooling && !runnable.includes(primary);
    const priorPrimaryFault = skippedPrimary && list.length > 1 ? lastFault(primary) : undefined;
    return attachChainMetadata(runnable, skippedPrimary, priorPrimaryFault);
  }

  function snapshot() {
    prune();
    const out = {};
    for (const [key, entry] of entries) {
      out[key] = { until: entry.until, kind: entry.kind };
    }
    return out;
  }

  function clear() {
    entries.clear();
  }

  return { isCoolingDown, noteFailure, selectRunnableChain, snapshot, clear, lastFault };
}
