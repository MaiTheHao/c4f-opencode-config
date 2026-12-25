import { withTimeout } from '../../../shared/experimental-capability.js';
import { positiveFinite } from '../../../shared/options.js';
import { errorMessage } from '../shared/errors.js';
import {
  countUnavailableRegistryModels,
  normalizeRegistryModels,
  unwrapRegistryResponse,
} from './normalizer.js';

export const DEFAULT_TTL_MS = 30_000;
export const DEFAULT_TIMEOUT_MS = 3_000;

function emptySnapshot() {
  return Object.freeze({
    models: Object.freeze([]),
    runtimeStatus: 'unavailable',
    runtimeLoadedAt: null,
    runtimeError: 'runtime registry has not been loaded',
    unavailableModelCount: 0,
    refreshedAt: null,
  });
}

/**
 * Atomic read-only snapshot of OpenCode's current model registry.
 *
 * - `refresh({ force })` reuses a `loaded` snapshot within the TTL (default
 *   30 s); `force: true` bypasses it.
 * - Concurrent refreshes are single-flight.
 * - `ctx.model.list()` is raced against a timeout (default 3000 ms); the timer
 *   is cleared and `.unref()`'d.
 * - A failed refresh after a prior success retains last-known models and marks
 *   the snapshot `stale` so callers can show rows with a stale banner.
 */
export function createSnapshotStore(ctx, options = {}) {
  const ttlMs = Number.isFinite(options?.ttlMs) && options.ttlMs >= 0
    ? options.ttlMs
    : DEFAULT_TTL_MS;
  const timeoutMs = positiveFinite(options?.timeoutMs, DEFAULT_TIMEOUT_MS);
  const now = typeof options?.now === 'function' ? options.now : Date.now;

  let snapshot = emptySnapshot();
  let refreshPromise = null;

  function isFresh() {
    if (snapshot.runtimeStatus !== 'loaded') return false;
    if (snapshot.refreshedAt === null) return false;
    if (ttlMs <= 0) return false;
    return now() - snapshot.refreshedAt < ttlMs;
  }

  async function doRefresh() {
    let models = snapshot.models;
    let runtimeStatus = snapshot.runtimeStatus;
    let runtimeLoadedAt = snapshot.runtimeLoadedAt;
    let runtimeError = snapshot.runtimeError;
    let unavailableModelCount = snapshot.unavailableModelCount;
    const refreshedAt = now();

    try {
      if (typeof ctx?.model?.list !== 'function') {
        throw new Error('ctx.model.list() is not available');
      }
      const listPromise = ctx.model.list();
      const response = await withTimeout(listPromise, timeoutMs, 'model registry');
      const rawModels = unwrapRegistryResponse(response);
      const nextUnavailableModelCount = countUnavailableRegistryModels(rawModels);
      const nextModels = normalizeRegistryModels(rawModels);
      models = nextModels;
      unavailableModelCount = nextUnavailableModelCount;
      runtimeStatus = 'loaded';
      runtimeLoadedAt = now();
      runtimeError = null;
    } catch (error) {
      runtimeError = errorMessage(error);
      runtimeStatus = runtimeLoadedAt === null ? 'unavailable' : 'stale';
    }

    snapshot = Object.freeze({
      models: Object.freeze(models),
      runtimeStatus,
      runtimeLoadedAt,
      runtimeError,
      unavailableModelCount,
      refreshedAt,
    });
    return snapshot;
  }

  function refresh(refreshOptions = {}) {
    const force = refreshOptions?.force === true;
    if (!force && isFresh()) return Promise.resolve(snapshot);
    if (refreshPromise) return refreshPromise;
    refreshPromise = doRefresh().finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  return {
    get: () => snapshot,
    refresh,
  };
}
