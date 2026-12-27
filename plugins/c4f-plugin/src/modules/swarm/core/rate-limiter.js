import { BusError } from '../contract/domain-errors.js';
import { resolveClock } from './helpers.js';

const DEFAULT_MAX_KEYS = 2048;

export function createRateLimiter({
  limit = 10,
  windowMs = 60000,
  clock,
  maxKeys = DEFAULT_MAX_KEYS,
} = {}) {
  const now = resolveClock(clock);
  const hits = new Map();
  const max = Number.isInteger(maxKeys) && maxKeys > 0 ? maxKeys : DEFAULT_MAX_KEYS;

  function touch(key, times) {
    // Delete/re-insert keeps Map iteration order aligned with LRU recency.
    hits.delete(key);
    hits.set(key, times);
  }

  function sweepExpired(cutoff) {
    for (const [key, times] of hits) {
      if (!times || times.length === 0 || times[times.length - 1] <= cutoff) {
        hits.delete(key);
      }
    }
  }

  function evictForCurrentKey(key, cutoff) {
    if (hits.has(key) || hits.size < max) return;
    sweepExpired(cutoff);
    while (hits.size >= max) {
      let oldestKey = null;
      for (const candidate of hits.keys()) {
        if (candidate !== key) {
          oldestKey = candidate;
          break;
        }
      }
      if (oldestKey === null) break;
      hits.delete(oldestKey);
    }
  }

  function check(key) {
    const ts = now();
    const cutoff = ts - windowMs;
    const recent = (hits.get(key) ?? []).filter((time) => time > cutoff);
    if (recent.length >= limit) {
      const retryAfterMs = Math.max(0, recent[0] + windowMs - ts);
      touch(key, recent);
      throw new BusError('RATE_LIMITED', { retryAfterMs });
    }
    evictForCurrentKey(key, cutoff);
    recent.push(ts);
    touch(key, recent);
    return true;
  }

  function reset(key) {
    if (key === undefined) hits.clear();
    else hits.delete(key);
  }

  return { check, reset };
}
