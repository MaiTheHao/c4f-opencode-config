import { DEFAULT_MAX_CONTEXT_TOKENS, LONG_CONTEXT_MAX_TOKENS } from '../core/constants.js';
import { parseModelRef } from '../core/model-ref.js';
import { nowFrom } from '../shared/clock.js';
import { positiveFallback } from '../shared/guards.js';
import { createCatalogSnapshot } from './snapshot.js';
import { loadModelsDev } from './sources/models-dev.js';
import { loadGoLimits } from './sources/go-limits.js';
import { loadProviderRegistry } from './sources/provider-registry.js';
import { loadHostModelCatalog } from './sources/host-catalog.js';

const FETCH_TIMEOUT_MS = 10_000;

const DISCOVERY_PRIORITY = ['go-limits', 'models-dev', 'provider-registry'];
const SOURCE_RANK = Object.freeze({
  'go-limits': 3,
  'models-dev': 2,
  'provider-registry': 1,
  'host-catalog': 0,
});

function sourceRank(source) {
  return SOURCE_RANK[source] ?? -1;
}

/**
 * Lazy catalog resolver for the four discovery sources. Discovery is
 * single-flight, retains prior cache state when a source refresh fails, and
 * resolves targets with explicit options overrides taking highest precedence.
 */
export function createCatalogResolver({
  options = {},
  ctx,
  fetchFn,
  clock,
  storage,
} = {}) {
  const fetchImpl = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch?.bind(globalThis);
  const storageApi = storage ?? ctx?.storage;
  const directory = ctx?.location?.directory ?? ctx?.directory;
  const snapshot = createCatalogSnapshot(storageApi);
  const baseProviders = new Map();
  for (const [providerID, config] of Object.entries(options.providers ?? {})) {
    baseProviders.set(providerID, {
      ...config,
      headers: { ...(config.headers ?? {}) },
    });
  }

  const providerDiscoveries = new Map();
  const modelInfo = new Map();
  let discovered = false;
  let inFlight;

  function baseProviderLookup(providerID) {
    return baseProviders.get(providerID);
  }

  function recordProviderPatches(source, patches) {
    for (const [providerID, patch] of patches) {
      let perProvider = providerDiscoveries.get(providerID);
      if (!perProvider) {
        perProvider = new Map();
        providerDiscoveries.set(providerID, perProvider);
      }
      perProvider.set(source, patch);
    }
  }

  function replaceSourceModels(source, models) {
    for (const [ref, info] of [...modelInfo.entries()]) {
      if (info.source === source) modelInfo.delete(ref);
    }
    for (const model of models) {
      if (!model?.canonicalRef) continue;
      const existing = modelInfo.get(model.canonicalRef);
      if (existing && sourceRank(existing.source) > sourceRank(source)) continue;
      modelInfo.set(model.canonicalRef, { ...model, source });
    }
  }

  async function fetchJson(url) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`timeout fetching ${url}`));
        }, FETCH_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      });
      const request = Promise.resolve().then(() => fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      }));
      const response = await Promise.race([request, timeout]);
      if (response && typeof response === 'object') {
        if (response.ok === false) throw new Error(`HTTP ${response.status ?? 'error'} fetching ${url}`);
        if (typeof response.json === 'function') return await response.json();
        return response;
      }
      throw new Error(`invalid response fetching ${url}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function discoverModelsDev() {
    const parsed = await loadModelsDev({ options, fetchJson, snapshot });
    if (!parsed) return;
    if (parsed.providerPatches.size > 0) recordProviderPatches('models-dev', parsed.providerPatches);
    replaceSourceModels('models-dev', parsed.models);
  }

  async function discoverGoLimits() {
    const parsed = await loadGoLimits({ fetchJson });
    if (!parsed) return;
    if (parsed.providerPatches.size > 0) recordProviderPatches('go-limits', parsed.providerPatches);
    if (parsed.models.length > 0) replaceSourceModels('go-limits', parsed.models);
  }

  async function discoverProviderRegistry() {
    const parsed = await loadProviderRegistry({ options, ctx, directory, baseProviderLookup });
    if (!parsed) return;
    if (parsed.providerPatches.size > 0) recordProviderPatches('provider-registry', parsed.providerPatches);
    if (parsed.models.length > 0 || parsed.providerPatches.size > 0) {
      replaceSourceModels('provider-registry', parsed.models);
    }
  }

  async function discoverHostCatalog() {
    const models = await loadHostModelCatalog({ options, ctx, directory });
    if (models && models.length > 0) replaceSourceModels('host-catalog', models);
  }

  async function doDiscover() {
    await Promise.allSettled([
      discoverModelsDev().catch(() => {}),
      discoverGoLimits().catch(() => {}),
      discoverProviderRegistry().catch(() => {}),
      discoverHostCatalog().catch(() => {}),
    ]);
  }

  function startDiscovery() {
    if (inFlight) return inFlight;
    inFlight = doDiscover()
      .catch(() => {})
      .then(() => {
        discovered = true;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  function ensureDiscovered() {
    if (discovered) return Promise.resolve();
    return startDiscovery();
  }

  function refresh() {
    return startDiscovery();
  }

  function invalidate() {
    discovered = false;
  }

  function effectiveProvider(providerID) {
    const base = baseProviders.get(providerID) ?? {
      id: providerID,
      protocol: 'systemone',
      baseURL: undefined,
      endpoint: undefined,
      maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
      longContextMaxContextTokens: LONG_CONTEXT_MAX_TOKENS,
      headers: {},
      allowOpencodeApi: true,
    };
    let chosen;
    let chosenSource;
    if (!base.baseURLOverridden) {
      const patches = providerDiscoveries.get(providerID);
      if (patches) {
        for (const source of DISCOVERY_PRIORITY) {
          const patch = patches.get(source);
          if (patch && patch.endpoint) {
            chosen = patch;
            chosenSource = source;
            break;
          }
        }
      }
    }
    const protocol = base.protocolOverridden || base.baseURLOverridden
      ? base.protocol ?? 'systemone'
      : (chosen?.protocol ?? base.protocol ?? 'systemone');
    const endpoint = base.baseURLOverridden
      ? base.endpoint
      : (chosen?.endpoint ?? base.endpoint);
    const baseURL = base.baseURLOverridden
      ? base.baseURL
      : (chosen?.baseURL ?? base.baseURL);
    const maxContextTokens = positiveFallback(chosen?.maxContextTokens, base.maxContextTokens, DEFAULT_MAX_CONTEXT_TOKENS);
    const longContextMaxContextTokens = positiveFallback(
      chosen?.longContextMaxContextTokens,
      base.longContextMaxContextTokens,
      LONG_CONTEXT_MAX_TOKENS,
    );
    return {
      id: providerID,
      protocol,
      baseURL,
      endpoint,
      maxContextTokens,
      longContextMaxContextTokens,
      headers: { ...(base.headers ?? {}), ...(chosen?.headers ?? {}) },
      allowOpencodeApi: base.allowOpencodeApi !== false,
      baseURLOverridden: Boolean(base.baseURLOverridden),
      discoverySource: chosenSource,
    };
  }

  function buildTarget(modelRef, targetOptions = {}) {
    const parsed = parseModelRef(modelRef, options);
    const provider = effectiveProvider(parsed.providerID);
    const info = modelInfo.get(parsed.canonicalRef);
    const protocol = provider.baseURLOverridden
      ? provider.protocol
      : (info?.protocol ?? provider.protocol);
    const useModelEndpoint = Boolean(info?.endpoint)
      && sourceRank(info.source) >= sourceRank(provider.discoverySource);
    const endpoint = provider.baseURLOverridden
      ? provider.endpoint
      : (useModelEndpoint ? info.endpoint : provider.endpoint);
    const useLongContext = targetOptions?.longContext === true && protocol === 'systemone';
    const maxContextTokens = useLongContext
      ? provider.longContextMaxContextTokens
      : positiveFallback(info?.maxContextTokens, provider.maxContextTokens, DEFAULT_MAX_CONTEXT_TOKENS);
    return {
      providerID: parsed.providerID,
      id: parsed.id,
      canonicalRef: parsed.canonicalRef,
      protocol,
      endpoint,
      maxContextTokens,
      headers: { ...(provider.headers ?? {}), ...(info?.headers ?? {}) },
      allowOpencodeApi: info?.allowOpencodeApi !== undefined ? Boolean(info.allowOpencodeApi) : provider.allowOpencodeApi !== false,
    };
  }

  async function targetFor(modelRef, targetOptions = {}) {
    await ensureDiscovered();
    return buildTarget(modelRef, targetOptions);
  }

  async function listModels() {
    await ensureDiscovered();
    const out = new Map();
    const configuredRefs = [];
    for (const ref of options.models ?? []) configuredRefs.push(ref);
    for (const profile of Object.values(options.profiles ?? {})) {
      for (const ref of profile?.models ?? []) configuredRefs.push(ref);
    }
    for (const rawRef of configuredRefs) {
      try {
        const target = buildTarget(rawRef);
        if (!out.has(target.canonicalRef)) {
          out.set(target.canonicalRef, {
            canonicalRef: target.canonicalRef,
            providerID: target.providerID,
            id: target.id,
            name: modelInfo.get(target.canonicalRef)?.name ?? target.id,
            protocol: target.protocol,
            endpoint: target.endpoint,
            maxContextTokens: target.maxContextTokens,
            configured: true,
          });
        }
      } catch {
        // Skip invalid configured refs in the listing instead of failing the listing.
      }
    }
    for (const [ref, info] of modelInfo.entries()) {
      try {
        const target = buildTarget(ref);
        const existing = out.get(target.canonicalRef);
        if (existing) {
          if (!existing.name && info.name) existing.name = info.name;
          continue;
        }
        out.set(target.canonicalRef, {
          canonicalRef: target.canonicalRef,
          providerID: target.providerID,
          id: target.id,
          name: info.name ?? target.id,
          protocol: target.protocol,
          endpoint: target.endpoint,
          maxContextTokens: target.maxContextTokens,
          configured: configuredRefs.includes(target.canonicalRef),
          source: info.source,
        });
      } catch {
        // Skip unresolvable entries.
      }
    }
    return [...out.values()];
  }

  return {
    targetFor,
    listModels,
    refresh,
    invalidate,
    now: () => nowFrom(clock),
  };
}
