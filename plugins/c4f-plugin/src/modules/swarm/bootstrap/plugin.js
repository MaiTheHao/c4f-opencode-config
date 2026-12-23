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

import path from 'node:path';
import { disposeAll, safeDispose } from '../../../shared/index.js';
import { createSwarmContainer } from './container.js';
import { registerSwarmAgents } from '../agents/register.js';
import { resolveSharedRoot } from '../adapters/workspace-git/workspace.js';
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
      const sharedRoot = options.sharedRoot ?? await resolveSharedRoot(rootDir);
      const workspaceRoot = options.workspaceRoot
        ?? path.join(sharedRoot, 'local', 'agents', 'worktrees');

      const container = createSwarmContainer({
        ...options,
        ctx,
        rootDir,
        stateRoot: sharedRoot,
        workspaceRoot,
      });

      const registrations = [];
      registrations.push(await registerSwarmAgents(ctx, container.registry));

      try {
        await container.runtime.listPrimaryAgents();
      } catch {
        // Warming the available-agent cache must never break plugin setup.
      }

      try {
        await container.boardService.reconcileBoot();
      } catch {
        // Boot reconciliation must never break plugin setup or tool registration.
      }

      const toolsRegistration = registerTools(ctx, {
        boardService: container.boardService,
        runtime: container.runtime,
      });
      await toolsRegistration.ready;
      registrations.push(toolsRegistration);

      const commandRegistration = registerCommand(ctx, {
        boardService: container.boardService,
        runtime: container.runtime,
        prompts: container.prompts,
      });
      await commandRegistration.ready;
      registrations.push(commandRegistration);

      const hooksRegistration = registerHooks(ctx, {
        boardService: container.boardService,
        wakeEngine: container.wakeEngine,
        runtime: container.runtime,
        prompts: container.prompts,
        instructions: container.instructions,
      });
      await hooksRegistration.ready;
      registrations.push(hooksRegistration);

      registrations.push(registerEventRecovery(ctx, {
        boardService: container.boardService,
      }));

      return async () => {
        await disposeAll(registrations);
        await safeDispose(container.backend);
      };
    },
  };
}

const defaultPlugin = createSwarmPlugin();

export default defaultPlugin;
