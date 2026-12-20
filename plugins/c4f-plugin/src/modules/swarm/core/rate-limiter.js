import { BusError } from '../contract/domain-errors.js';
import { resolveClock } from './helpers.js';

export function createRateLimiter({ limit = 10, windowMs = 60000, clock } = {}) {
  const now = resolveClock(clock);
  const hits = new Map();

  function check(key) {
    const ts = now();
    const cutoff = ts - windowMs;
    const recent = (hits.get(key) ?? []).filter((time) => time > cutoff);
    if (recent.length >= limit) {
      const retryAfterMs = Math.max(0, recent[0] + windowMs - ts);
      hits.set(key, recent);
      throw new BusError('RATE_LIMITED', { retryAfterMs });
    }
    recent.push(ts);
    hits.set(key, recent);
    return true;
  }

  function reset(key) {
    if (key === undefined) hits.clear();
    else hits.delete(key);
  }

  return { check, reset };
}
