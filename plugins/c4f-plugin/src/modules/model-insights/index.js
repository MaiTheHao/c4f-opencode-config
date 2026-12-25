import { resolve } from 'node:path';
import { createDiagnostics } from '../../shared/diagnostics.js';
import { moduleDirFrom } from '../../shared/paths.js';
import { isEnabled, positiveFinite, resolveEnv } from '../../shared/options.js';
import {
  MODEL_CONTEXT_ID,
  MODEL_CONTEXT_SLOT,
  MODEL_TOOL_POLICY_ID,
  MODEL_TOOL_POLICY_PRIORITY,
  createModelContextContributor,
  createModelToolPolicy,
} from './context/contributor.js';
import { createContextStore } from './context/store.js';
import { LEGACY_OVERRIDE_REL_PATH } from './config/loader.js';
import { createSnapshotStore } from './runtime/snapshot-store.js';
import { errorMessage } from './shared/errors.js';
import { registerModelInsightsTool } from './tools/model-insights/index.js';

export const id = 'model-insights';

export const DEFAULT_TTL_MS = 30_000;
export const DEFAULT_TIMEOUT_MS = 3_000;
export { LEGACY_OVERRIDE_REL_PATH };

function resolveInstallRootFallback() {
  return resolve(moduleDirFrom(import.meta.url), '..', '..', '..', '..', '..');
}

/**
 * Normalize module options from the namespaced/legacy options object and
 * environment. `C4F_MODEL_INSIGHTS=0|false|off|no` (or `enabled:false`)
 * disables the module before any contributor/tool registration.
 */
export function normalizeModelInsightsOptions(input = {}, env = process.env) {
  const raw = input && typeof input === 'object' ? input : {};
  const enabled = isEnabled(raw, 'C4F_MODEL_INSIGHTS', env);
  const configFile = raw.configFile ?? raw.file;
  const ttlMs = Number.isFinite(raw.ttlMs) && raw.ttlMs >= 0 ? raw.ttlMs : DEFAULT_TTL_MS;
  const timeoutMs = positiveFinite(raw.timeoutMs, DEFAULT_TIMEOUT_MS);
  const refreshMs = positiveFinite(raw.refreshMs, 0);
  return {
    enabled,
    configFile: typeof configFile === 'string' && configFile.length > 0 ? configFile : undefined,
    overrideFile: typeof raw.overrideFile === 'string' && raw.overrideFile.length > 0
      ? raw.overrideFile
      : undefined,
    ttlMs,
    timeoutMs,
    refreshMs,
  };
}

function errorEntry(phase, code, error) {
  return {
    module: id,
    phase,
    code,
    message: errorMessage(error),
  };
}

export async function run(ctx, input = {}, deps = {}) {
  const env = resolveEnv(ctx);
  const options = normalizeModelInsightsOptions(input, env);
  const diagnostics = deps?.diagnostics ?? createDiagnostics();

  if (!options.enabled) {
    return { id, options, dispose: async () => {} };
  }

  const installRoot = typeof deps?.installRoot === 'string' && deps.installRoot.length > 0
    ? deps.installRoot
    : resolveInstallRootFallback();
  // Legacy override fallback only applies when the user did not supply a
  // custom base/override path.
  const legacyOverridePaths = options.configFile === undefined && options.overrideFile === undefined
    ? [resolve(installRoot, LEGACY_OVERRIDE_REL_PATH)]
    : [];

  const contextStore = createContextStore({
    file: options.configFile,
    overrideFile: options.overrideFile,
    legacyOverridePaths,
    diagnostics,
    refreshMs: options.refreshMs,
  }, deps.storeDeps ?? {});
  const snapshotStore = createSnapshotStore(ctx, {
    ttlMs: options.ttlMs,
    timeoutMs: options.timeoutMs,
  });

  const pipeline = deps?.context;
  let contributorHandle = null;
  let toolPolicyHandle = null;
  let toolHandle = null;

  if (pipeline && typeof pipeline.addContributor === 'function') {
    try {
      contributorHandle = pipeline.addContributor({
        id: MODEL_CONTEXT_ID,
        slot: MODEL_CONTEXT_SLOT,
        onContext: createModelContextContributor({ contextStore }),
      });
    } catch (error) {
      diagnostics.record?.(errorEntry('register', 'contributor-failed', error));
    }
  } else {
    diagnostics.record?.({
      module: id,
      phase: 'register',
      code: 'contributor-unavailable',
      message: 'deps.context.addContributor is unavailable; context injection skipped',
    });
  }

  if (pipeline && typeof pipeline.addToolPolicy === 'function') {
    try {
      toolPolicyHandle = pipeline.addToolPolicy({
        id: MODEL_TOOL_POLICY_ID,
        priority: MODEL_TOOL_POLICY_PRIORITY,
        apply: createModelToolPolicy(),
      });
    } catch (error) {
      diagnostics.record?.(errorEntry('register', 'tool-policy-failed', error));
    }
  } else if (pipeline) {
    diagnostics.record?.({
      module: id,
      phase: 'register',
      code: 'tool-policy-unavailable',
      message: 'deps.context.addToolPolicy is unavailable; leaf tool gating skipped',
    });
  }

  try {
    toolHandle = await registerModelInsightsTool({
      ctx,
      snapshot: snapshotStore.get,
      refresh: (refreshOptions) => snapshotStore.refresh(refreshOptions),
      getDiagnostics: contextStore.getDiagnostics,
    });
  } catch (error) {
    diagnostics.record?.(errorEntry('register', 'tool-register-failed', error));
    toolHandle = null;
  }

  // Load config in the background (no awaited I/O during setup) and never
  // start a periodic timer unless explicitly configured.
  const ready = (async () => {
    try {
      await contextStore.refreshIfChanged();
    } catch (error) {
      diagnostics.record?.(errorEntry('config', 'refresh-failed', error));
    }
  })();

  let disposed = false;
  let disposePromise = null;
  async function dispose() {
    if (disposed) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      // Dispose order: tool -> contributor -> tool policy -> store.
      try {
        await toolHandle?.dispose?.();
      } catch (error) {
        diagnostics.record?.(errorEntry('cleanup', 'tool-dispose-failed', error));
      }
      try {
        await contributorHandle?.dispose?.();
      } catch (error) {
        diagnostics.record?.(errorEntry('cleanup', 'contributor-dispose-failed', error));
      }
      try {
        await toolPolicyHandle?.dispose?.();
      } catch (error) {
        diagnostics.record?.(errorEntry('cleanup', 'tool-policy-dispose-failed', error));
      }
      try {
        contextStore.dispose();
      } catch (error) {
        diagnostics.record?.(errorEntry('cleanup', 'store-dispose-failed', error));
      }
    })();
    return disposePromise;
  }

  const handle = { id, options, dispose };
  Object.defineProperties(handle, {
    diagnostics: { value: diagnostics, enumerable: false },
    ready: { value: ready, enumerable: false },
    contextStore: { value: contextStore, enumerable: false },
    snapshotStore: { value: snapshotStore, enumerable: false },
  });
  return handle;
}
