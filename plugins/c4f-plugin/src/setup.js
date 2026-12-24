import { resolveInstallRoot } from './shared/paths.js';
import { createDiagnostics } from './shared/diagnostics.js';
import { createContextPipeline } from './shared/context-pipeline.js';
import { isDisposable, normalizeHandle, resolveEnv, safeDispose } from './shared/index.js';
import { registry as defaultRegistry } from './modules/registry.js';

function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' ? error.message : String(error);
}

function hasOwn(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Resolve module-scoped options with legacy top-level aliases. Canonical
 * namespaced options always win; aliases are only consulted when the
 * namespaced key is absent, and record one diagnostic when used.
 */
function resolveModuleOptions(name, options, diagnostics) {
  if (name === 'modelInsights') {
    if (hasOwn(options, 'modelInsights') && options.modelInsights !== undefined) {
      return options.modelInsights ?? {};
    }
    const alias = {};
    let used = false;
    if (hasOwn(options, 'configFile') && options.configFile !== undefined) {
      alias.configFile = options.configFile;
      used = true;
    }
    if (hasOwn(options, 'overrideFile') && options.overrideFile !== undefined) {
      alias.overrideFile = options.overrideFile;
      used = true;
    }
    if (used) {
      diagnostics.record({
        module: 'modelInsights',
        phase: 'options',
        code: 'legacy-options-alias',
        message: 'using legacy top-level configFile/overrideFile options; move them under options.modelInsights',
      });
      return alias;
    }
    return {};
  }

  if (name === 'updateCheck') {
    if (hasOwn(options, 'updateCheck') && options.updateCheck !== undefined) {
      return options.updateCheck ?? {};
    }
    if (hasOwn(options, 'update-check') && options['update-check'] !== undefined) {
      diagnostics.record({
        module: 'updateCheck',
        phase: 'options',
        code: 'legacy-options-alias',
        message: 'using legacy options["update-check"]; move it under options.updateCheck',
      });
      return options['update-check'] ?? {};
    }
    return {};
  }

  if (name === 'codeRetrieval') {
    if (hasOwn(options, 'codeRetrieval') && options.codeRetrieval !== undefined) {
      return options.codeRetrieval ?? {};
    }
    if (hasOwn(options, 'retrieval') && options.retrieval !== undefined) {
      diagnostics.record({
        module: 'codeRetrieval',
        phase: 'options',
        code: 'legacy-options-alias',
        message: 'using legacy options.retrieval; move it under options.codeRetrieval',
      });
      return options.retrieval ?? {};
    }
    return {};
  }

  return options[name] ?? {};
}

export async function setup(ctx, registry = defaultRegistry) {
  const rawOptions = ctx?.options && typeof ctx.options === 'object' ? ctx.options : {};
  const env = resolveEnv(ctx);
  const diagnostics = createDiagnostics({
    debug: rawOptions.debug === true || env?.C4F_DEBUG === '1',
  });
  const context = createContextPipeline(ctx, { diagnostics });
  const installRoot = resolveInstallRoot(import.meta.url);
  const stack = [];
  let activeModule = null;

  const disposeEntry = async (entry) => {
    await safeDispose(entry.handle, {
      onError: (error) => {
        diagnostics.record({
          module: entry.module ?? 'plugin',
          phase: 'cleanup',
          code: 'dispose-failed',
          message: errorMessage(error),
        });
      },
    });
  };

  /** Track a resource immediately so a failing module can be partially disposed. */
  function onCleanup(resource) {
    stack.push({ module: activeModule ?? 'plugin', handle: resource });
    return resource;
  }

  const deps = {
    diagnostics,
    context,
    installRoot,
    onCleanup,
  };

  // Register the single context hook before modules run so it exists once and
  // stays stable regardless of module registration order.
  const pipelineHandle = context.register();
  stack.push({ module: 'context-pipeline', handle: pipelineHandle });

  // Registry order is execution order: modules run one at a time, never in parallel.
  for (const [name, module] of Object.entries(registry ?? {})) {
    if (
      !module
      || typeof module.run !== 'function'
      || typeof module.id !== 'string'
      || module.id.length === 0
    ) {
      diagnostics.record({
        module: name,
        phase: 'registry',
        code: 'invalid-module',
        message: `registry entry "${name}" must export a string id and function run`,
      });
      continue;
    }

    const startIndex = stack.length;
    activeModule = name;
    let rawHandle;
    try {
      const moduleOptions = resolveModuleOptions(name, rawOptions, diagnostics);
      rawHandle = await module.run(ctx, moduleOptions, deps);
    } catch (error) {
      activeModule = null;
      diagnostics.record({
        module: name,
        phase: 'run',
        code: 'run-failed',
        message: errorMessage(error),
      });
      const partial = stack.splice(startIndex);
      for (let i = partial.length - 1; i >= 0; i -= 1) {
        await disposeEntry(partial[i]);
      }
      continue;
    }
    activeModule = null;

    const handle = normalizeHandle(rawHandle, module.id);
    if (handle === undefined || handle === null) continue;
    if (typeof handle.id === 'string' && handle.id !== module.id) {
      diagnostics.record({
        module: name,
        phase: 'registry',
        code: 'id-mismatch',
        message: `module id "${handle.id}" does not match registry id "${module.id}"`,
      });
    }
    if (!isDisposable(handle)) {
      diagnostics.record({
        module: name,
        phase: 'registry',
        code: 'invalid-handle',
        message: `module "${name}" returned a handle without dispose/close`,
      });
      continue;
    }
    stack.push({ module: name, handle });
  }

  let disposePromise = null;
  function dispose() {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      const pending = stack.splice(0);
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        await disposeEntry(pending[i]);
      }
    })();
    return disposePromise;
  }

  Object.defineProperties(dispose, {
    diagnostics: { value: diagnostics, enumerable: false },
    context: { value: context, enumerable: false },
    installRoot: { value: installRoot, enumerable: false },
  });

  return dispose;
}
