import { isEnabled, resolveEnv, safeDispose } from '../../shared/index.js';
import { createSwarmPlugin } from './bootstrap/plugin.js';

/**
 * Module entry point for the native swarm inside `c4f-plugin`.
 * Honors `ctx.options.swarm.enabled` and `C4F_SWARM=0`.
 */
export async function run(ctx, input = {}) {
  const env = resolveEnv(ctx);
  const options = {
    ...input,
    enabled: isEnabled(input, 'C4F_SWARM', env),
  };
  if (!options.enabled) {
    return { options, dispose: async () => {} };
  }

  // Skip initializing the SQLite board when invoked without an OpenCode runtime
  // or explicit rootDir/backend override (e.g. minimal unit-test contexts).
  if (typeof ctx?.tool?.transform !== 'function' && !input.rootDir && !input.backend) {
    return { options, dispose: async () => {} };
  }

  const plugin = createSwarmPlugin(options);
  const cleanup = await plugin.setup(ctx);

  return {
    options,
    async dispose() {
      await safeDispose(cleanup);
    },
  };
}
