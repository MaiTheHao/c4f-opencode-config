import { isPlainObject } from '../shared/guards.js';
import { DEFAULT_DECISION_MODEL } from './constants.js';
import { invalidRequest } from './errors/decision-error.js';

export function collectRefs(value, label = 'model') {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    return value.split(',').map((part) => part.trim()).filter(Boolean);
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const entry of value) {
      if (typeof entry !== 'string') {
        throw invalidRequest(`${label} entries must be strings`, { detail: `${label} contains a non-string entry` });
      }
      out.push(...entry.split(',').map((part) => part.trim()).filter(Boolean));
    }
    return out;
  }
  throw invalidRequest(`${label} must be a string or array of strings`);
}

function parseRawRef(ref) {
  if (typeof ref !== 'string') throw invalidRequest('model reference must be a string');
  const trimmed = ref.trim();
  if (!trimmed) throw invalidRequest('model reference must not be empty');
  const slash = trimmed.indexOf('/');
  let providerID;
  let id;
  if (slash === -1) {
    providerID = 'opencode';
    id = trimmed;
  } else {
    providerID = trimmed.slice(0, slash).trim();
    id = trimmed.slice(slash + 1).trim();
  }
  if (!providerID || !id) {
    throw invalidRequest(`invalid model reference: ${ref}`, { detail: 'model reference requires provider and model id' });
  }
  return { providerID, id };
}

export function canonicalProviderID(providerID, options = {}) {
  if (providerID === 'gemini' && !(options?.providers && Object.hasOwn(options.providers, 'gemini'))) {
    return 'google';
  }
  return providerID;
}

/**
 * Parse `<provider>/<id>` (or bare `<id>`, defaulting to `opencode`).
 * The `gemini` alias maps onto the built-in `google` preset unless a custom
 * `providers.gemini` entry exists.
 */
export function parseModelRef(ref, options = {}) {
  const { providerID: rawProvider, id } = parseRawRef(ref);
  const providerID = canonicalProviderID(rawProvider, options);
  return { providerID, id, canonicalRef: `${providerID}/${id}` };
}

export function dedupeCanonicalRefs(rawRefs, options = {}) {
  const out = [];
  for (const rawRef of rawRefs) {
    const { canonicalRef } = parseModelRef(rawRef, options);
    if (!out.includes(canonicalRef)) out.push(canonicalRef);
  }
  return out;
}

function buildOverrideChain(overrides, options) {
  const parsedModels = collectRefs(overrides.models, 'models');
  const parsedFallbacks = collectRefs(overrides.fallbacks, 'fallbacks');
  const hasModel = typeof overrides.model === 'string' && overrides.model.trim().length > 0;
  const raw = [];
  if (hasModel) raw.push(overrides.model);
  raw.push(...parsedModels);
  raw.push(...parsedFallbacks);
  if (hasModel && parsedModels.length === 0 && parsedFallbacks.length === 0) {
    raw.push(...(options.models ?? []));
  } else if (!hasModel && parsedModels.length === 0 && parsedFallbacks.length > 0) {
    raw.unshift(...(options.models ?? []));
  }
  return dedupeCanonicalRefs(raw, options);
}

/**
 * Resolve the model fallback chain for a call:
 * call override > named profile > configured options chain.
 */
export function resolveModelChain(options, requestOverrides = {}) {
  const overrides = isPlainObject(requestOverrides) ? requestOverrides : {};
  let refs;
  if (overrides.profile !== undefined && overrides.profile !== null && overrides.profile !== '') {
    const name = String(overrides.profile);
    const profile = options?.profiles?.[name];
    if (!profile) throw invalidRequest(`unknown decision profile: ${name}`);
    refs = [...profile.models];
    for (const rawRef of collectRefs(overrides.fallbacks, 'fallbacks')) {
      const parsed = parseModelRef(rawRef, options);
      if (!refs.includes(parsed.canonicalRef)) refs.push(parsed.canonicalRef);
    }
    if (typeof overrides.model === 'string' && overrides.model.trim()) {
      const parsed = parseModelRef(overrides.model, options);
      if (!refs.includes(parsed.canonicalRef)) refs.unshift(parsed.canonicalRef);
    }
  } else if (overrides.model !== undefined || overrides.models !== undefined || overrides.fallbacks !== undefined) {
    refs = buildOverrideChain(overrides, options);
  } else {
    refs = [...(options?.models ?? [])];
  }
  if (!refs.length) {
    const fallback = parseModelRef(DEFAULT_DECISION_MODEL, options).canonicalRef;
    refs = [fallback];
  }
  return refs;
}

export function boundsForChain(chain, options) {
  let allGoogle = chain.length > 0;
  for (const ref of chain) {
    try {
      const parsed = parseModelRef(ref, options);
      const protocol = options.providers?.[parsed.providerID]?.protocol ?? 'systemone';
      if (protocol !== 'google-decisions') {
        allGoogle = false;
        break;
      }
    } catch {
      allGoogle = false;
      break;
    }
  }
  return { maxScoreLevels: allGoogle ? 255 : 10 };
}
