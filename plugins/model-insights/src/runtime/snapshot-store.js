import { errorMessage } from '../shared/errors.js';
import {
  countUnavailableRegistryModels,
  normalizeRegistryModels,
  unwrapRegistryResponse,
} from './normalizer.js';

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
 * Atomic read-only snapshot of OpenCode's current model registry. Failed
 * refreshes after a prior success retain last-known models internally, but
 * mark the snapshot stale so callers can withhold them.
 */
export function createSnapshotStore(ctx) {
  let snapshot = emptySnapshot();
  let refreshPromise = null;

  async function doRefresh() {
    let models = snapshot.models;
    let runtimeStatus = snapshot.runtimeStatus;
    let runtimeLoadedAt = snapshot.runtimeLoadedAt;
    let runtimeError = snapshot.runtimeError;
    let unavailableModelCount = snapshot.unavailableModelCount;

    try {
      if (typeof ctx?.model?.list !== 'function') {
        throw new Error('ctx.model.list() is not available');
      }
      const response = await ctx.model.list();
      const rawModels = unwrapRegistryResponse(response);
      const nextUnavailableModelCount = countUnavailableRegistryModels(rawModels);
      const nextModels = normalizeRegistryModels(rawModels);
      models = nextModels;
      unavailableModelCount = nextUnavailableModelCount;
      runtimeStatus = 'loaded';
      runtimeLoadedAt = Date.now();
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
      refreshedAt: Date.now(),
    });
    return snapshot;
  }

  function refresh() {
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
