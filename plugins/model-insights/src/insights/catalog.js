import { normalizeModelID, normalizeProviderID } from '../config/schema.js';

const VALID_SCOPES = ['all', 'free'];

function sortModels(models) {
  return models
    .map((model, index) => ({ model, index }))
    .sort((left, right) => {
      const leftProvider = normalizeProviderID(left.model?.providerID);
      const rightProvider = normalizeProviderID(right.model?.providerID);
      if (leftProvider !== rightProvider) return leftProvider < rightProvider ? -1 : 1;
      const leftID = normalizeModelID(left.model?.id);
      const rightID = normalizeModelID(right.model?.id);
      if (leftID !== rightID) return leftID < rightID ? -1 : 1;
      return left.index - right.index;
    })
    .map(({ model }) => model);
}

export function filterCatalog(models, options = {}) {
  const { scope = 'all' } = options ?? {};
  if (!VALID_SCOPES.includes(scope)) {
    throw new Error(`unknown scope ${JSON.stringify(scope)}; valid values: ${VALID_SCOPES.join(' | ')}`);
  }

  const list = Array.isArray(models) ? models : [];
  const filtered = scope === 'free'
    ? list.filter((model) => model?.classification === 'FREE')
    : [...list];
  return sortModels(filtered);
}

export function resolveModel(models, modelInput) {
  const raw = typeof modelInput === 'string' ? modelInput.trim() : '';
  if (!raw) return { matches: [], error: 'model is required', ambiguous: false };

  const hashIndex = raw.indexOf('#');
  const selector = (hashIndex === -1 ? raw : raw.slice(0, hashIndex)).trim();
  if (!selector) return { matches: [], error: 'model ID is invalid', ambiguous: false };

  let providerID = '';
  let modelID = selector;
  const slashIndex = selector.indexOf('/');
  if (slashIndex !== -1) {
    const rawProvider = selector.slice(0, slashIndex).trim();
    const rawModel = selector.slice(slashIndex + 1).trim();
    if (!rawProvider || !rawModel || rawModel.includes('/')) {
      return { matches: [], error: 'model ID is invalid', ambiguous: false };
    }
    providerID = normalizeProviderID(rawProvider);
    modelID = normalizeModelID(rawModel);
  } else {
    modelID = normalizeModelID(selector);
  }
  if (!modelID) return { matches: [], error: 'model ID is invalid', ambiguous: false };

  const list = Array.isArray(models) ? models : [];
  const matches = list.filter((model) => {
    if (!model || normalizeModelID(model.id) !== modelID) return false;
    if (!providerID) return true;
    return normalizeProviderID(model.providerID) === providerID;
  });

  return {
    matches,
    error: null,
    ambiguous: !providerID && matches.length > 1,
  };
}
