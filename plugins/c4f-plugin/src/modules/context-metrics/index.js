import { isEnabled, resolveEnv } from '../../shared/options.js';
import { createOpenCodeApi } from './api.js';
import { MAX_SESSIONS } from './schema.js';
import { registerContextMetricsTools } from './tools.js';

export const id = 'context-metrics';

function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' ? error.message : String(error);
}

export function normalizeOptions(input = {}, env = process.env) {
  const raw = input && typeof input === 'object' ? input : {};
  const envBin = typeof env?.OPENCODE_BIN === 'string' && env.OPENCODE_BIN.trim()
    ? env.OPENCODE_BIN.trim()
    : 'opencode';
  const bin = typeof raw.opencodeBin === 'string' && raw.opencodeBin.trim()
    ? raw.opencodeBin.trim()
    : envBin;
  const maxSessions = Number.isInteger(raw.maxSessions) && raw.maxSessions > 0
    ? Math.min(raw.maxSessions, MAX_SESSIONS)
    : MAX_SESSIONS;
  return {
    enabled: isEnabled(raw, 'C4F_CONTEXT_METRICS', env),
    opencodeBin: bin,
    maxSessions,
  };
}

export async function run(ctx, input = {}, deps = {}) {
  const env = resolveEnv(ctx);
  const options = normalizeOptions(input, env);
  if (!options.enabled) {
    return { id, options, dispose: async () => {} };
  }

  const api = deps?.api ?? createOpenCodeApi({ bin: options.opencodeBin });
  let registration;
  try {
    registration = await registerContextMetricsTools({
      ctx,
      options,
      api,
      diagnostics: deps?.diagnostics,
      modelCatalog: deps?.modelCatalog,
    });
  } catch (error) {
    deps?.diagnostics?.record?.({
      module: id,
      phase: 'register',
      code: 'tool-register-failed',
      message: errorMessage(error),
    });
  }

  let disposed = false;
  return {
    id,
    options,
    async dispose() {
      if (disposed) return;
      disposed = true;
      await registration?.dispose?.();
    },
  };
}
