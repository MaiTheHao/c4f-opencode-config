import { callWithLocation, extractRegistryProviders } from '../../shared/host-client.js';
import { resolveEnvTemplate } from '../rejection.js';

export const REGISTRY_PROVIDER_LIST_TIMEOUT_MS = 15_000;

/**
 * Tier 1 credential source: explicit `options.providers[id].apiKey` (with
 * `{env:VAR}` templates) followed by OpenCode provider registry settings.
 */
export function createRegistrySource({ options = {}, ctx, env } = {}) {
  const directory = ctx?.location?.directory ?? ctx?.directory;
  let registryCache;
  let registryPromise;

  async function loadRegistryProviders() {
    if (typeof ctx?.provider?.list !== 'function') return new Map();
    if (registryCache) return registryCache;
    if (registryPromise) return registryPromise;
    registryPromise = (async () => {
      try {
        const response = await callWithLocation(ctx.provider.list.bind(ctx.provider), {}, directory);
        registryCache = extractRegistryProviders(response);
        return registryCache;
      } catch {
        return new Map();
      } finally {
        registryPromise = undefined;
      }
    })();
    return registryPromise;
  }

  async function resolve(providerID) {
    const configured = options?.providers?.[providerID]?.apiKey;
    const fromOptions = resolveEnvTemplate(configured, env);
    if (fromOptions) return { key: fromOptions, source: 'registry', kind: 'key' };

    const registry = await loadRegistryProviders();
    const provider = registry.get(providerID);
    const fromRegistry = resolveEnvTemplate(provider?.settings?.apiKey, env);
    if (fromRegistry) return { key: fromRegistry, source: 'registry', kind: 'key' };
    return undefined;
  }

  function clear() {
    registryCache = undefined;
    registryPromise = undefined;
  }

  return { resolve, clear };
}
