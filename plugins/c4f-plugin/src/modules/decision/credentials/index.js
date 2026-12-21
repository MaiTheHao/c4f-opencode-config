import { homedir as osHomedir } from 'node:os';

import { canonicalProviderID } from '../core/model-ref.js';
import { normalizeExpires, nowFrom } from '../shared/clock.js';
import { nonEmptyString } from '../shared/guards.js';
import { isCredentialRejected, resolveEnvTemplate } from './rejection.js';
import { createRegistrySource } from './sources/registry-source.js';
import { createHostSource } from './sources/host-source.js';
import { createCliExportSource } from './sources/cli-export-source.js';
import { readStoreDbCredential } from './sources/sqlite-store-source.js';
import { createAuthJsonSource } from './sources/auth-json-source.js';
import { createEnvSource } from './sources/env-source.js';

import { CLI_EXPORT_TIMEOUT_MS, CLI_VERSION_TIMEOUT_MS } from './sources/cli-export-source.js';
import { REGISTRY_PROVIDER_LIST_TIMEOUT_MS } from './sources/registry-source.js';

export { isCredentialRejected, resolveEnvTemplate } from './rejection.js';
export { CLI_EXPORT_TIMEOUT_MS, CLI_VERSION_TIMEOUT_MS } from './sources/cli-export-source.js';
export { REGISTRY_PROVIDER_LIST_TIMEOUT_MS } from './sources/registry-source.js';

/**
 * Provider-isolated 4-tier credential resolver:
 * registry settings.apiKey -> host integration / CLI export / SQLite store ->
 * legacy auth.json -> provider-specific environment variables.
 */
export function createCredentialResolver({
  options = {},
  ctx,
  env,
  clock,
  execFileFn,
  readStoreDb,
} = {}) {
  const effectiveEnv = env ?? ctx?.env ?? process.env;
  const homedir = typeof options.homedir === 'string' && options.homedir ? options.homedir : osHomedir();

  const registrySource = createRegistrySource({ options, ctx, env: effectiveEnv });
  const hostSource = createHostSource({ ctx });
  const cliExportSource = createCliExportSource({ env: effectiveEnv, execFileFn });
  const authJsonSource = createAuthJsonSource({ env: effectiveEnv, homedir, clock });
  const envSource = createEnvSource({ options, env: effectiveEnv });
  const storeDbReader = typeof readStoreDb === 'function' ? readStoreDb : readStoreDbCredential;

  const tier2Cache = new Map();
  const meta = new Map();

  function canonicalProvider(providerID) {
    const id = typeof providerID === 'string' ? providerID.trim() : '';
    return id ? canonicalProviderID(id, options) : id;
  }

  function cliIntegrationFor(providerID) {
    return providerID === 'opencode-go' ? 'opencode' : providerID;
  }

  function cacheKeyFor(integrationID) {
    const xdg = typeof effectiveEnv?.XDG_DATA_HOME === 'string' ? effectiveEnv.XDG_DATA_HOME : '';
    const bin = typeof effectiveEnv?.OPENCODE_BIN === 'string' && effectiveEnv.OPENCODE_BIN
      ? effectiveEnv.OPENCODE_BIN
      : 'opencode,opencode2';
    return `${xdg}|${homedir}|${bin}::${integrationID}`;
  }

  function remember(providerID, credential) {
    if (credential) {
      meta.set(providerID, {
        configured: true,
        source: credential.source,
        kind: credential.kind,
        expiresAt: credential.expiresAt,
      });
    } else {
      meta.set(providerID, {
        configured: false,
        source: undefined,
        kind: undefined,
        expiresAt: undefined,
      });
    }
    return credential;
  }

  async function resolveTier2(providerID) {
    const integrationID = cliIntegrationFor(providerID);
    const cacheKey = cacheKeyFor(integrationID);
    if (tier2Cache.has(cacheKey)) {
      const cached = tier2Cache.get(cacheKey);
      return cached ?? undefined;
    }
    const now = nowFrom(clock);

    let credential = await hostSource.resolve(integrationID, now);
    if (!credential) credential = await cliExportSource.resolve(integrationID, now);
    if (!credential) {
      try {
        const stored = await storeDbReader(integrationID, {
          env: effectiveEnv,
          homedir,
          clock,
        });
        if (stored && nonEmptyString(stored.key)) {
          const kind = stored.kind === 'oauth' || stored.type === 'oauth' ? 'oauth' : 'key';
          const expiresAt = normalizeExpires(stored.expiresAt ?? stored.expires);
          if (!(kind === 'oauth' && expiresAt !== undefined && expiresAt <= now)) {
            credential = {
              key: stored.key.trim(),
              source: 'cli-store',
              kind,
              cliIntegration: integrationID,
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            };
          }
        }
      } catch {
        credential = undefined;
      }
    }
    tier2Cache.set(cacheKey, credential ?? null);
    return credential;
  }

  async function resolve(providerID) {
    const canonical = canonicalProvider(providerID);
    if (!canonical) return undefined;
    let credential = await registrySource.resolve(canonical);
    if (!credential) credential = await resolveTier2(canonical);
    if (!credential) credential = await authJsonSource.resolve(canonical);
    if (!credential) credential = envSource.resolve(canonical);
    return remember(canonical, credential);
  }

  function invalidate(providerID) {
    const canonical = canonicalProvider(providerID);
    const integrationID = cliIntegrationFor(canonical);
    const suffix = `::${integrationID}`;
    for (const key of [...tier2Cache.keys()]) {
      if (key.endsWith(suffix)) tier2Cache.delete(key);
    }
    for (const key of [...meta.keys()]) {
      if (cliIntegrationFor(key) === integrationID) meta.delete(key);
    }
  }

  function clearAll() {
    tier2Cache.clear();
    meta.clear();
    registrySource.clear();
  }

  function describeSource(providerID) {
    const canonical = canonicalProvider(providerID);
    const metadata = meta.get(canonical);
    if (!metadata) {
      return {
        configured: false,
        source: undefined,
        kind: undefined,
        expiresAt: undefined,
      };
    }
    return {
      configured: metadata.configured,
      source: metadata.source,
      kind: metadata.kind,
      expiresAt: metadata.expiresAt,
    };
  }

  return {
    resolve,
    invalidate,
    clearAll,
    describeSource,
    isCredentialRejected,
    resolveEnvTemplate,
    CLI_EXPORT_TIMEOUT_MS,
    CLI_VERSION_TIMEOUT_MS,
    REGISTRY_PROVIDER_LIST_TIMEOUT_MS,
  };
}
