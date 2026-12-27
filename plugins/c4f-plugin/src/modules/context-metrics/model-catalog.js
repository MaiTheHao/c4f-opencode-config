export const DEFAULT_MODEL_TTL_MS = 30_000;

function unwrapModels(response) {
  if (Array.isArray(response)) return response;
  if (Array.isArray(response?.data)) return response.data;
  return null;
}

function modelIdOf(model) {
  if (typeof model?.id === 'string' && model.id) return model.id;
  if (typeof model?.modelID === 'string' && model.modelID) return model.modelID;
  return null;
}

function findModel(models, ref) {
  if (!Array.isArray(models) || !ref || typeof ref !== 'object') return null;
  const id = typeof ref.id === 'string' ? ref.id : (typeof ref.modelID === 'string' ? ref.modelID : null);
  const providerID = typeof ref.providerID === 'string' ? ref.providerID : null;
  if (!id) return null;
  return models.find((model) => {
    if (modelIdOf(model) !== id) return false;
    if (providerID && typeof model.providerID === 'string' && model.providerID !== providerID) {
      return false;
    }
    return true;
  }) ?? null;
}

/**
 * TTL-cached model catalog reader. Prefers the in-process `ctx.model.list()`
 * and falls back to the stable `/api/model` endpoint when needed.
 */
export function createModelCatalog({
  ctx,
  api,
  ttlMs = DEFAULT_MODEL_TTL_MS,
  now = Date.now,
} = {}) {
  let models = null;
  let expiresAt = 0;
  let inflight = null;

  async function loadModels() {
    let lastError;
    if (typeof ctx?.model?.list === 'function') {
      try {
        const raw = await ctx.model.list();
        const unwrapped = unwrapModels(raw);
        if (unwrapped) return unwrapped;
        lastError = new Error('ctx.model.list() returned no model data array');
      } catch (error) {
        lastError = error;
      }
    }
    if (typeof api?.listModels === 'function') {
      try {
        const raw = await api.listModels();
        const unwrapped = unwrapModels(raw);
        if (unwrapped) return unwrapped;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('model catalog unavailable');
  }

  async function load({ force = false } = {}) {
    if (!force && models && now() < expiresAt) return models;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const next = await loadModels();
        models = next;
        expiresAt = now() + ttlMs;
        return models;
      } catch (error) {
        if (models) return models;
        throw error;
      }
    })();
    try {
      return await inflight;
    } finally {
      inflight = null;
    }
  }

  async function limitFor(ref) {
    if (!ref) return null;
    let list;
    try {
      list = await load();
    } catch {
      return null;
    }
    let model = findModel(list, ref);
    if (!model) {
      try {
        list = await load({ force: true });
        model = findModel(list, ref);
      } catch {
        model = null;
      }
    }
    const limit = Number(model?.limit?.context);
    return Number.isFinite(limit) && limit > 0 ? limit : null;
  }

  return { limitFor, load };
}
