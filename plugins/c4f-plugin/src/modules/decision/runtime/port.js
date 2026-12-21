import { createCatalogResolver } from '../catalog/index.js';
import { createCredentialResolver } from '../credentials/index.js';
import { normalizeDecisionOptions } from '../core/options.js';
import { createCooldownTracker } from '../core/resilience/index.js';
import { createOpencodeTransport } from '../transports/opencode.js';
import { createDecisionExecutor } from './executor.js';
import { createDecisionFacade } from './facade.js';

function looksNormalized(input) {
  return Boolean(
    input
    && typeof input === 'object'
    && Array.isArray(input.models)
    && typeof input.defaultModel === 'string'
    && input.providers
    && typeof input.providers === 'object'
    && Object.values(input.providers).some((provider) => provider && typeof provider === 'object' && Object.hasOwn(provider, 'endpoint')),
  );
}

/**
 * Create a standalone DecisionPort. `input` may be raw module options or an
 * already-normalized options object; `deps` injects runtime environment and
 * optional test doubles.
 */
export function createDecisionPort(input = {}, deps = {}) {
  const env = deps.env ?? deps.ctx?.env ?? process.env;
  const options = deps.options ?? (looksNormalized(input) ? input : normalizeDecisionOptions(input ?? {}, env));
  const clock = deps.clock;

  const catalog = deps.catalog ?? createCatalogResolver({
    options,
    ctx: deps.ctx,
    fetchFn: deps.catalogFetchFn ?? deps.catalogFetch ?? deps.fetchFn,
    clock,
    storage: deps.storage,
  });
  const credentials = deps.credentials ?? createCredentialResolver({
    options,
    ctx: deps.ctx,
    env,
    clock,
    execFileFn: deps.execFileFn,
    readStoreDb: deps.readStoreDb,
  });
  const cooldownTracker = deps.cooldownTracker ?? createCooldownTracker({
    cooldownMs: options.cooldownMs,
    clock,
  });
  const opencodeTransport = deps.opencodeTransport ?? createOpencodeTransport({ ctx: deps.ctx });

  const decide = createDecisionExecutor({
    options,
    catalog,
    credentials,
    cooldownTracker,
    opencodeTransport,
    env,
    deps,
  });
  const facade = createDecisionFacade({
    options,
    decide,
    catalog,
    credentials,
    opencodeTransport,
    cooldownTracker,
  });

  return Object.freeze({
    options,
    decide,
    predicate: facade.predicate,
    choice: facade.choice,
    score: facade.score,
    ping: facade.ping,
    listModels: facade.listModels,
    health: facade.health,
    dispose: facade.dispose,
  });
}
