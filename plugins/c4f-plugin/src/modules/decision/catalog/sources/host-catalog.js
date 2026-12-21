import { canonicalProviderID } from '../../core/model-ref.js';
import { isPlainObject, nonEmptyString } from '../../shared/guards.js';
import { callWithLocation } from '../../shared/host-client.js';

export function parseHostModelCatalog(response, options) {
  const models = [];
  if (!response) return models;
  let entries = [];
  if (Array.isArray(response)) entries = response;
  else if (Array.isArray(response.data)) entries = response.data;
  else if (Array.isArray(response.models)) entries = response.models;
  else if (isPlainObject(response.data)) entries = Object.entries(response.data).map(([id, value]) => ({ id, ...(isPlainObject(value) ? value : {}) }));
  else if (isPlainObject(response.models)) entries = Object.entries(response.models).map(([id, value]) => ({ id, ...(isPlainObject(value) ? value : {}) }));
  else if (isPlainObject(response)) {
    entries = Object.entries(response)
      .filter(([, value]) => isPlainObject(value))
      .map(([id, value]) => ({ id, ...value }));
  }

  for (const raw of entries) {
    if (!isPlainObject(raw)) continue;
    const id = nonEmptyString(raw.id) ?? nonEmptyString(raw.model) ?? nonEmptyString(raw.modelID);
    if (!id) continue;
    const rawProvider = isPlainObject(raw.provider) ? raw.provider : undefined;
    const providerIDRaw = nonEmptyString(raw.providerID)
      ?? nonEmptyString(raw.providerId)
      ?? nonEmptyString(raw.provider_id)
      ?? nonEmptyString(rawProvider?.id)
      ?? nonEmptyString(raw.provider);
    if (!providerIDRaw) continue;
    const providerID = canonicalProviderID(providerIDRaw, options);
    models.push({
      providerID,
      id,
      canonicalRef: `${providerID}/${id}`,
      name: nonEmptyString(raw.name) ?? id,
      ...(nonEmptyString(raw.protocol) ? { protocol: raw.protocol.trim() } : {}),
      source: 'host-catalog',
    });
  }
  return models;
}

export async function loadHostModelCatalog({ options, ctx, directory }) {
  if (typeof ctx?.model?.list !== 'function') return undefined;
  let response;
  try {
    response = await callWithLocation(ctx.model.list.bind(ctx.model), { types: ['decision'] }, directory);
  } catch {
    return undefined;
  }
  return parseHostModelCatalog(response, options);
}
