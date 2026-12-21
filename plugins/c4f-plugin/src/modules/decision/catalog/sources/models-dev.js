import { normalizeEndpointRoute } from '../../core/endpoint.js';
import { canonicalProviderID } from '../../core/model-ref.js';
import { isPlainObject, nonEmptyString, toEntriesFromCollection } from '../../shared/guards.js';

export const DECISION_CATALOG_URL = 'https://models.dev/catalog.json?type=decision';

function protocolForProvider(providerID, options, fallback = 'systemone') {
  const configured = options?.providers?.[providerID]?.protocol;
  return typeof configured === 'string' && configured ? configured : fallback;
}

export function parseDecisionIndex(body, options) {
  const models = [];
  const providerPatches = new Map();
  if (!isPlainObject(body)) return { models, providerPatches };
  let providerEntries = [];
  if (isPlainObject(body.providers)) {
    providerEntries = Object.entries(body.providers);
  } else {
    for (const [key, value] of Object.entries(body)) {
      if (isPlainObject(value) && (isPlainObject(value.models) || Array.isArray(value.models) || value.models instanceof Map || typeof value.name === 'string')) {
        providerEntries.push([key, value]);
      }
    }
  }

  for (const [rawKey, rawProvider] of providerEntries) {
    if (!isPlainObject(rawProvider)) continue;
    const declaredProvider = nonEmptyString(rawProvider.id) ?? nonEmptyString(rawKey);
    if (!declaredProvider) continue;
    const providerID = canonicalProviderID(declaredProvider, options);
    const modelEntries = toEntriesFromCollection(rawProvider.models);
    for (const [rawModelKey, rawModel] of modelEntries) {
      if (!isPlainObject(rawModel)) continue;
      if (rawModel.type !== 'decision') continue;
      const id = nonEmptyString(rawModel.id) ?? nonEmptyString(rawModelKey);
      if (!id) continue;
      // Only the model-level provider.api is authoritative; provider-level api
      // on models.dev is the chat baseURL and must never be used here.
      // OpenCode Go routes are owned by GO_LIMITS_URL (or its baked fallback).
      const candidateBase = providerID === 'opencode-go'
        ? ''
        : (typeof rawModel.provider?.api === 'string' ? rawModel.provider.api.trim() : '');
      let endpoint;
      let baseURL;
      const protocol = protocolForProvider(providerID, options, 'systemone');
      if (candidateBase) {
        try {
          endpoint = normalizeEndpointRoute(candidateBase, protocol);
          if (endpoint) {
            baseURL = candidateBase;
            providerPatches.set(providerID, {
              providerID,
              baseURL,
              endpoint,
              protocol,
              source: 'models-dev',
            });
          }
        } catch {
          endpoint = undefined;
        }
      }
      models.push({
        providerID,
        id,
        canonicalRef: `${providerID}/${id}`,
        name: nonEmptyString(rawModel.name) ?? id,
        protocol,
        ...(endpoint ? { endpoint } : {}),
        source: 'models-dev',
      });
    }
  }
  return { models, providerPatches };
}

export async function loadModelsDev({ options, fetchJson, snapshot }) {
  let body;
  try {
    body = await fetchJson(DECISION_CATALOG_URL);
  } catch {
    body = undefined;
  }
  if (body !== undefined && body !== null) {
    const parsed = parseDecisionIndex(body, options);
    if (parsed.models.length > 0 || parsed.providerPatches.size > 0) {
      await snapshot.write(body);
      return parsed;
    }
  }
  const cached = await snapshot.read();
  if (cached !== undefined) {
    const parsed = parseDecisionIndex(cached, options);
    if (parsed.models.length > 0 || parsed.providerPatches.size > 0) {
      return parsed;
    }
  }
  return undefined;
}
