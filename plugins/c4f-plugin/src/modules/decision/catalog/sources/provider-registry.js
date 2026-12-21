import { normalizeEndpointRoute } from '../../core/endpoint.js';
import { canonicalProviderID } from '../../core/model-ref.js';
import { isPlainObject, nonEmptyString, toEntriesFromCollection } from '../../shared/guards.js';
import { callWithLocation, extractRegistryProviders } from '../../shared/host-client.js';

export function parseProviderRegistry(response, options, baseProviderLookup) {
  const models = [];
  const providerPatches = new Map();
  const registry = extractRegistryProviders(response);

  for (const [rawID, provider] of registry.entries()) {
    const providerID = canonicalProviderID(rawID, options);
    if (providerID === 'opencode' || providerID === 'opencode-go') continue;
    const baseURL = nonEmptyString(provider.settings?.baseURL)
      ?? nonEmptyString(provider.settings?.baseUrl)
      ?? nonEmptyString(provider.baseURL)
      ?? nonEmptyString(provider.baseUrl);
    if (!baseURL) continue;
    if (/\$\{[^}]*\}/.test(baseURL)) continue;

    const modelEntries = toEntriesFromCollection(provider.models);
    const decisionModels = [];
    for (const [rawModelKey, rawModel] of modelEntries) {
      if (!isPlainObject(rawModel)) continue;
      if (rawModel.type !== 'decision') continue;
      const modelID = nonEmptyString(rawModel.id) ?? nonEmptyString(rawModelKey);
      if (!modelID) continue;
      decisionModels.push({
        providerID,
        id: modelID,
        canonicalRef: `${providerID}/${modelID}`,
        name: nonEmptyString(rawModel.name) ?? modelID,
        source: 'provider-registry',
      });
    }
    if (decisionModels.length === 0) continue;

    const existing = baseProviderLookup(providerID);
    const protocol = nonEmptyString(provider.protocol) ?? existing?.protocol ?? 'systemone';
    let endpoint;
    try {
      endpoint = normalizeEndpointRoute(baseURL, protocol, {
        allowInsecureHttp: provider.allowInsecureHttp === true || options?.allowInsecureHttp === true,
      });
    } catch {
      continue;
    }
    if (!endpoint) continue;
    const maxContextTokens = Number.isFinite(provider.settings?.maxContextTokens)
      ? provider.settings.maxContextTokens
      : undefined;
    providerPatches.set(providerID, {
      providerID,
      protocol,
      baseURL,
      endpoint,
      source: 'provider-registry',
      ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
    });
    models.push(...decisionModels);
  }
  return { models, providerPatches };
}

export async function loadProviderRegistry({ options, ctx, directory, baseProviderLookup }) {
  if (typeof ctx?.provider?.list !== 'function') return undefined;
  let response;
  try {
    response = await callWithLocation(ctx.provider.list.bind(ctx.provider), {}, directory);
  } catch {
    return undefined;
  }
  return parseProviderRegistry(response, options, baseProviderLookup);
}
