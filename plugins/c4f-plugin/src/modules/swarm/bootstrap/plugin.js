/**
 * OpenCode plugin definition for the native swarm.
 *
 * The default export satisfies OpenCode v2.6.4's loader contract: a plugin
 * definition object `{ id: string, setup(ctx) }`. `createSwarmPlugin(opts)`
 * allows tests and hosts to inject container overrides.
 *
 * All `ctx.*` calls are delegated to the adapter modules; this file only reads
 * `ctx?.location?.directory` (W3) and threads `ctx` into the container.
 */

import { safeDispose } from '../../../shared/index.js';
import { createSwarmContainer } from './container.js';
import { registerTools } from '../adapters/opencode-plugin/tools.js';
import { registerCommand } from '../adapters/opencode-plugin/command.js';
import {
  registerHooks,
  registerEventRecovery,
} from '../adapters/opencode-plugin/hooks.js';

export const PLUGIN_ID = 'agents-bus-swarm';

/**
 * @param {Object} [opts] container overrides plus optional `rootDir`
 * @returns {{ id: string, setup: (ctx: Object) => Promise<() => Promise<void>> }}
 */
export function createSwarmPlugin(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};

  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      const rootDir = options.rootDir ?? ctx?.location?.directory ?? process.cwd();

      const container = createSwarmContainer({
        ...options,
        ctx,
        rootDir,
      });

      await container.boardService.reconcileBoot();

      registerTools(ctx, {
        boardService: container.boardService,
        runtime: container.runtime,
      });

      registerCommand(ctx, {
        boardService: container.boardService,
        runtime: container.runtime,
        prompts: container.prompts,
      });

      registerHooks(ctx, {
        boardService: container.boardService,
        wakeEngine: container.wakeEngine,
        runtime: container.runtime,
        prompts: container.prompts,
      });

      const stopEventRecovery = registerEventRecovery(ctx, {
        boardService: container.boardService,
      });

      return async () => {
        await safeDispose(stopEventRecovery);
        await safeDispose(container.backend);
      };
    },
  };
}

const defaultPlugin = createSwarmPlugin();

export default defaultPlugin;
