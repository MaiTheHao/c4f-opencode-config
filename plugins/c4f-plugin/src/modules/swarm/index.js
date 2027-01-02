import { isEnabled, resolveEnv, safeDispose } from '../../shared/index.js';
import { createSwarmPlugin } from './bootstrap/plugin.js';
export { deriveProjectSpaceId, ensureProjectSpace } from './core/spaces.js';
export { startIssueUiServer } from './adapters/issue-ui/server.js';

export const id = 'swarm';

/**
 * Module entry point for the native swarm inside `c4f-plugin`.
 * Honors `ctx.options.swarm.enabled` and `C4F_SWARM=0`.
 *
 * Setup is RAM-only (no git, SQLite, agent scan, reconcile or event
 * subscription); the board database initializes lazily on activation.
 */
export async function run(ctx, input = {}, deps = {}) {
  const env = resolveEnv(ctx);
  const options = {
    ...input,
    enabled: isEnabled(input, 'C4F_SWARM', env),
  };
  if (!options.enabled) {
    return { id, options, dispose: async () => {} };
  }

  // Skip initializing the SQLite board when invoked without an OpenCode runtime
  // or explicit rootDir/backend override (e.g. minimal unit-test contexts).
  if (typeof ctx?.tool?.transform !== 'function' && !input.rootDir && !input.backend) {
    return { id, options, dispose: async () => {} };
  }

  const plugin = createSwarmPlugin(options, deps);
  const cleanup = await plugin.setup(ctx);

  return {
    id,
    options,
    diagnostics: () => deps?.diagnostics?.list?.({ module: 'swarm' }) ?? [],
    async dispose() {
      await safeDispose(cleanup);
    },
  };
}

export default run;
