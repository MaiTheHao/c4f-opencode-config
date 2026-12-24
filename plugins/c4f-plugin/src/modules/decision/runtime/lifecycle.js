import { createCatalogResolver } from '../catalog/index.js';
import { HANDLED_EVENTS } from '../core/constants.js';
import { normalizeDecisionOptions } from '../core/options.js';
import { createCredentialResolver } from '../credentials/index.js';
import { createDecisionPort } from './port.js';

const portsByContext = new WeakMap();
const DISPOSE_GRACE_MS = 100;

export const id = 'decision';

function isWeakMapKey(value) {
  return Boolean(value && (typeof value === 'object' || typeof value === 'function'));
}

export function getDecisionPort(ctx) {
  return isWeakMapKey(ctx) ? (portsByContext.get(ctx) ?? null) : null;
}

function eventTypeOf(event) {
  if (typeof event === 'string') return event;
  if (!event || typeof event !== 'object') return undefined;
  return event.type ?? event.name ?? event.event ?? event.data?.type;
}

function withGraceTimeout(promise, ms = DISPOSE_GRACE_MS) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]);
}

function subscribeInvalidationEvents(ctx, credentials, catalog) {
  if (typeof ctx?.event?.subscribe !== 'function') {
    return { stop: async () => {} };
  }

  const controller = new AbortController();
  let stopped = false;
  let subscriptionIterator;
  let unsubscribe;
  let consumerPromise;

  const handleEvent = (event) => {
    const type = eventTypeOf(event);
    if (!type) return;
    if (type === 'credential.updated' || type === 'credential.switched') {
      try {
        credentials.clearAll?.();
      } catch {
        // Event invalidation is best effort.
      }
    } else if (type === 'provider.updated' || type === 'model.updated') {
      try {
        credentials.clearAll?.();
      } catch {
        // ignore
      }
      try {
        catalog.invalidate?.();
      } catch {
        // ignore
      }
    }
  };

  try {
    const maybeStream = ctx.event.subscribe({
      types: [...HANDLED_EVENTS],
      signal: controller.signal,
    });
    consumerPromise = Promise.resolve(maybeStream).then(async (source) => {
      if (!source) return;
      if (stopped) {
        if (typeof source.return === 'function') {
          try {
            await source.return();
          } catch {
            // ignore
          }
        }
        return;
      }
      if (typeof source === 'function') {
        unsubscribe = source;
        return;
      }
      let iterator;
      if (typeof source[Symbol.asyncIterator] === 'function') {
        iterator = source[Symbol.asyncIterator]();
      } else if (typeof source[Symbol.iterator] === 'function') {
        iterator = source[Symbol.iterator]();
      } else if (typeof source.return === 'function') {
        unsubscribe = () => source.return();
        return;
      } else {
        return;
      }
      subscriptionIterator = iterator;
      try {
        while (!stopped) {
          const step = await iterator.next();
          if (!step || step.done || stopped) break;
          handleEvent(step.value);
        }
      } catch {
        // A subscription failure must never disrupt the plugin.
      } finally {
        if (subscriptionIterator === iterator) subscriptionIterator = undefined;
        if (typeof iterator.return === 'function') {
          try {
            await iterator.return();
          } catch {
            // ignore
          }
        }
      }
    }).catch(() => {});
  } catch {
    // Ignore synchronous subscription failures.
  }

  async function stop() {
    stopped = true;
    try {
      controller.abort();
    } catch {
      // ignore
    }
    const iterator = subscriptionIterator;
    subscriptionIterator = undefined;
    if (iterator && typeof iterator.return === 'function') {
      try {
        await withGraceTimeout(iterator.return());
      } catch {
        // ignore
      }
    }
    if (typeof unsubscribe === 'function') {
      try {
        await unsubscribe();
      } catch {
        // ignore
      }
    }
    if (consumerPromise) {
      try {
        await withGraceTimeout(consumerPromise);
      } catch {
        // ignore
      }
    }
  }

  return { stop };
}

/**
 * Plugin entry point: wire the DecisionPort into the context WeakMap, subscribe
 * to invalidation events when available, and never register tools.
 */
export async function run(ctx, input = {}, deps = {}) {
  const env = deps.env ?? ctx?.env ?? process.env;
  const options = normalizeDecisionOptions(input ?? {}, env);
  if (!options.enabled) {
    if (isWeakMapKey(ctx)) portsByContext.delete(ctx);
    return {
      id,
      options,
      port: null,
      dispose: async () => {},
    };
  }

  const credentials = deps.credentials ?? createCredentialResolver({
    options,
    ctx,
    env,
    clock: deps.clock,
    execFileFn: deps.execFileFn,
    readStoreDb: deps.readStoreDb,
  });
  const catalog = deps.catalog ?? createCatalogResolver({
    options,
    ctx,
    fetchFn: deps.catalogFetchFn ?? deps.catalogFetch ?? deps.fetchFn,
    clock: deps.clock,
    storage: deps.storage,
  });

  const port = createDecisionPort(options, {
    ...deps,
    ctx,
    env,
    options,
    credentials,
    catalog,
  });
  if (isWeakMapKey(ctx)) portsByContext.set(ctx, port);

  const subscription = subscribeInvalidationEvents(ctx, credentials, catalog);

  let disposed = false;
  async function dispose() {
    if (disposed) return;
    disposed = true;
    if (isWeakMapKey(ctx) && portsByContext.get(ctx) === port) {
      portsByContext.delete(ctx);
    }
    await subscription.stop();
    await port.dispose();
  }

  return { id, options, port, dispose };
}
