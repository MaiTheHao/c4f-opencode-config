import { existsSync } from 'node:fs';

import * as decision from './decision/index.js';
import * as codeRetrieval from './code-retrieval/index.js';
import * as contextMetrics from './context-metrics/index.js';
import * as swarm from './swarm/index.js';

const UPDATE_CHECK_CANONICAL_URL = new URL('./update-check/index.js', import.meta.url);
const UPDATE_CHECK_LEGACY_URL = new URL('./check-for-update/index.js', import.meta.url);
const MODEL_INSIGHTS_CANONICAL_URL = new URL('./model-insights/index.js', import.meta.url);
const MODEL_INSIGHTS_LEGACY_SETUP_URL = new URL('../../../model-insights/src/setup.js', import.meta.url);

function ensureModule(id, namespace) {
  if (namespace && typeof namespace === 'object' && typeof namespace.run === 'function') {
    if (typeof namespace.id === 'string') return namespace;
    return { ...namespace, id };
  }
  return {
    id,
    run: async () => {
      throw new Error(`module "${id}" does not export a run function`);
    },
  };
}

async function loadUpdateCheck() {
  if (existsSync(UPDATE_CHECK_CANONICAL_URL)) {
    const namespace = await import('./update-check/index.js');
    return ensureModule('update-check', namespace);
  }
  if (existsSync(UPDATE_CHECK_LEGACY_URL)) {
    const namespace = await import('./check-for-update/index.js');
    return ensureModule('update-check', namespace);
  }
  return ensureModule('update-check', undefined);
}

/**
 * Transitional adapter around the standalone `plugins/model-insights` plugin
 * until the canonical merged module lands under `src/modules/model-insights/`.
 * Legacy setup reads `ctx.options` and calls `ctx.session.hook('context', ...)`
 * directly; the adapter supplies module options and routes the legacy context
 * callback through the shared pipeline as a slot-30 contributor so only the
 * single pipeline hook is ever registered.
 */
function createLegacyModelInsightsAdapter(legacySetup) {
  return {
    id: 'model-insights',
    async run(ctx, options = {}, deps = {}) {
      const baseCtx = ctx && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : {};
      const wrapped = Object.create(baseCtx);
      wrapped.options = options ?? {};
      const pipeline = deps?.context;
      const contributors = [];

      if (
        pipeline
        && typeof pipeline.addContributor === 'function'
        && baseCtx.session
        && typeof baseCtx.session.hook === 'function'
      ) {
        const baseSession = baseCtx.session;
        const session = Object.create(baseSession);
        session.hook = function hook(name, callback) {
          if (name === 'context' && typeof callback === 'function') {
            const contributor = pipeline.addContributor({
              id: 'model-insights-legacy',
              slot: 30,
              onContext: (event, helpers) => callback(event, helpers),
            });
            contributors.push(contributor);
            return {
              dispose: async () => {
                await contributor.dispose?.();
              },
            };
          }
          return baseSession.hook.call(baseSession, name, callback);
        };
        wrapped.session = session;
      }

      const cleanup = await legacySetup(wrapped);
      const dispose = async () => {
        try {
          if (typeof cleanup === 'function') await cleanup();
          else if (typeof cleanup?.dispose === 'function') await cleanup.dispose();
        } finally {
          for (const contributor of contributors.splice(0)) {
            try {
              await contributor.dispose?.();
            } catch {
              // Contributor disposal is best effort.
            }
          }
        }
      };

      return { id: 'model-insights', dispose };
    },
  };
}

async function loadModelInsights() {
  if (existsSync(MODEL_INSIGHTS_CANONICAL_URL)) {
    const namespace = await import('./model-insights/index.js');
    return ensureModule('model-insights', namespace);
  }
  if (existsSync(MODEL_INSIGHTS_LEGACY_SETUP_URL)) {
    const legacy = await import('../../../model-insights/src/setup.js');
    const legacySetup = legacy.setup ?? legacy.default?.setup ?? legacy.default;
    if (typeof legacySetup === 'function') {
      return createLegacyModelInsightsAdapter(legacySetup);
    }
  }
  return ensureModule('model-insights', undefined);
}

const updateCheckModule = await loadUpdateCheck();
const modelInsightsModule = await loadModelInsights();

/**
 * Ordered module registry. Each value is a module namespace that exposes
 * string `id` and `run(ctx, options, deps)`. Object key order is both the
 * execution order and the option namespace under `ctx.options`.
 */
export const registry = {
  decision: ensureModule('decision', decision),
  codeRetrieval: ensureModule('code-retrieval', codeRetrieval),
  updateCheck: updateCheckModule,
  modelInsights: modelInsightsModule,
  contextMetrics: ensureModule('context-metrics', contextMetrics),
  swarm: ensureModule('swarm', swarm),
};
