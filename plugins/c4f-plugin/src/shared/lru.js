/**
 * Bounded LRU map with optional TTL. `get` and `set` touch recency;
 * `has` is a non-touching presence check. All operations are O(1) except
 * expiry purges, which are bounded by `max`.
 */
export function createBoundedLru(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawMax = Number(opts.max);
  const max = Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : 1000;
  const rawTtl = Number(opts.ttlMs);
  const ttlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 0;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const store = new Map();

  function purge(t) {
    if (ttlMs <= 0) return;
    for (const [key, entry] of store) {
      if (t >= entry.expiresAt) store.delete(key);
    }
  }

  function get(key) {
    const entry = store.get(key);
    if (!entry) return undefined;
    const t = now();
    if (ttlMs > 0 && t >= entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    store.delete(key);
    store.set(key, entry);
    return entry.value;
  }

  function set(key, value) {
    const t = now();
    purge(t);
    if (store.has(key)) store.delete(key);
    store.set(key, {
      value,
      expiresAt: ttlMs > 0 ? t + ttlMs : Infinity,
    });
    while (store.size > max) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
    return value;
  }

  function has(key) {
    const entry = store.get(key);
    if (!entry) return false;
    const t = now();
    if (ttlMs > 0 && t >= entry.expiresAt) {
      store.delete(key);
      return false;
    }
    return true;
  }

  function del(key) {
    return store.delete(key);
  }

  function clear() {
    store.clear();
  }

  function keys() {
    purge(now());
    return [...store.keys()];
  }

  function values() {
    purge(now());
    return [...store.values()].map((entry) => entry.value);
  }

  function entries() {
    purge(now());
    return [...store.entries()].map(([key, entry]) => [key, entry.value]);
  }

  return {
    get,
    set,
    has,
    delete: del,
    clear,
    keys,
    values,
    entries,
    get size() {
      purge(now());
      return store.size;
    },
    get max() {
      return max;
    },
    get ttlMs() {
      return ttlMs;
    },
  };
}

/** Structural check for a bounded-LRU-like object. */
export function isBoundedLru(value) {
  if (!value || typeof value !== 'object') return false;
  return ['get', 'set', 'has', 'delete', 'clear']
    .every((name) => typeof value[name] === 'function');
}
