/**
 * OpenCode plugin definition for the native swarm.
 *
 * Setup is RAM-only: it registers tools, its slash commands and hooks through
 * lazy service facades backed by bounded in-memory maps. No git subprocess,
 * SQLite open/schema work, agent scan, boot reconciliation or event
 * subscription happens until `ensureReady()` is triggered by `/swarm` or a
 * swarm tool/command that actually needs the board database.
 *
 * The default export satisfies OpenCode v2.6.4's loader contract:
 * `{ id: string, setup(ctx) }`. `createSwarmPlugin(opts, deps)` allows tests
 * and hosts to inject container overrides and shell deps (diagnostics,
 * context pipeline).
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import { createBoundedLru, disposeAll, safeDispose } from '../../../shared/index.js';
import { createSwarmContainer } from './container.js';
import { registerSwarmAgents } from '../agents/register.js';
import { resolveSharedRoot } from '../adapters/workspace-git/workspace.js';
import { registerTools } from '../adapters/opencode-plugin/tools.js';
import { registerCommand } from '../adapters/opencode-plugin/command.js';
import {
  registerHooks,
  registerEventRecovery,
} from '../adapters/opencode-plugin/hooks.js';
import { applySwarmToolPolicy } from '../adapters/opencode-plugin/tool-policy.js';
import { BusError } from '../contract/domain-errors.js';
import * as defaultPrompts from '../adapters/opencode-plugin/prompts.js';
import { canonicalBoardFile, legacyBoardFile } from '../adapters/storage-sqlite/database.js';

export const PLUGIN_ID = 'swarm';
export const DEFAULT_ROOT_GIT_TIMEOUT_MS = 5000;

function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' ? error.message : String(error);
}

function dbExistsInRoot(root) {
  try {
    return existsSync(canonicalBoardFile(root)) || existsSync(legacyBoardFile(root));
  } catch {
    return false;
  }
}

/**
 * @param {Object} [opts] container overrides plus optional `rootDir`
 * @param {Object} [deps] shell deps: `{ diagnostics, context, installRoot, onCleanup }`
 * @returns {{ id: string, setup: (ctx: Object) => Promise<Function> }}
 */
export function createSwarmPlugin(opts = {}, deps = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const diagnostics = deps?.diagnostics;

  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      const rootDir = options.rootDir ?? ctx?.location?.directory ?? process.cwd();
      const gitTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_ROOT_GIT_TIMEOUT_MS;
      const effectivePrompts = options.prompts
        ? { ...defaultPrompts, ...options.prompts }
        : defaultPrompts;

      const activeSessions = createBoundedLru({ max: 1000 });
      const negativeSessions = createBoundedLru({ max: 2000, ttlMs: 60000 });
      const openSpaces = createBoundedLru({ max: 256 });

      let readyPromise = null;
      let startupHydration = null;
      let container = null;
      let hooksRegistration = null;
      let eventRecoveryCleanup = null;
      let disposed = false;
      let disposePromise = null;
      let sharedRootCache = options.sharedRoot ?? null;
      const registrations = [];

      function record(phase, code, error) {
        try {
          diagnostics?.record?.({
            module: 'swarm',
            phase,
            code,
            message: errorMessage(error),
          });
        } catch {
          // Diagnostics must never affect swarm operation.
        }
      }

      function activateSession(sessionID, space, member) {
        if (disposed) return;
        if (typeof sessionID !== 'string' || sessionID.length === 0) return;
        if (typeof space !== 'string' || space.length === 0) return;
        negativeSessions.delete(sessionID);
        activeSessions.set(sessionID, {
          space,
          member: { ...(member ?? {}) },
          role: member?.addedBy === null ? 'owner' : 'peer',
        });
        openSpaces.set(space, true);
      }

      function removeSession(sessionID) {
        if (typeof sessionID !== 'string' || sessionID.length === 0) return;
        activeSessions.delete(sessionID);
        negativeSessions.set(sessionID, true);
        hooksRegistration?.clearSession?.(sessionID);
        if (typeof container?.instructions?.clear === 'function') {
          container.instructions.clear(sessionID);
        }
      }

      function removeSpaceSessions(space) {
        const removed = [];
        for (const [sessionID, entry] of activeSessions.entries()) {
          if (entry && entry.space === space) {
            activeSessions.delete(sessionID);
            negativeSessions.set(sessionID, true);
            removed.push(sessionID);
          }
        }
        openSpaces.delete(space);
        for (const sessionID of removed) {
          hooksRegistration?.clearSession?.(sessionID);
          if (typeof container?.instructions?.clear === 'function') {
            container.instructions.clear(sessionID);
          }
        }
      }

      function activeResolved(sessionID) {
        if (typeof sessionID !== 'string' || sessionID.length === 0) return null;
        const entry = activeSessions.get(sessionID);
        if (!entry) return null;
        if (!openSpaces.has(entry.space)) return null;
        return { space: entry.space, member: { ...entry.member } };
      }

      function isActiveSession(sessionID) {
        return typeof sessionID === 'string'
          && sessionID.length > 0
          && activeSessions.has(sessionID);
      }

      async function resolveSharedRootOnce() {
        if (options.sharedRoot) return options.sharedRoot;
        if (sharedRootCache) return sharedRootCache;
        sharedRootCache = await resolveSharedRoot(rootDir, { timeoutMs: gitTimeoutMs });
        return sharedRootCache;
      }

      function findExistingStateRoot(start) {
        let dir;
        try {
          dir = path.resolve(start);
        } catch {
          return null;
        }
        for (;;) {
          if (dbExistsInRoot(dir)) return dir;
          const parent = path.dirname(dir);
          if (parent === dir) return null;
          dir = parent;
        }
      }

      function hasGitMetadata(start) {
        let dir;
        try {
          dir = path.resolve(start);
        } catch {
          return false;
        }
        for (;;) {
          if (existsSync(path.join(dir, '.git'))) return true;
          const parent = path.dirname(dir);
          if (parent === dir) return false;
          dir = parent;
        }
      }

      /**
       * Rehydrate active sessions from an existing board after a process
       * restart or plugin hot-reload. Only runs when a state database already
       * exists on disk (filesystem checks, no DB open/git spawn at setup).
       */
      function scheduleStartupHydration() {
        if (startupHydration || disposed) return startupHydration;
        const localRoot = findExistingStateRoot(rootDir);
        if (!localRoot) return null;
        if (!options.sharedRoot && !sharedRootCache) sharedRootCache = localRoot;
        startupHydration = ensureReady().catch((error) => {
          record('hydrate', 'startup-hydrate-failed', error);
        });
        return startupHydration;
      }

      async function init() {
        const sharedRoot = await resolveSharedRootOnce();
        if (disposed) throw new Error('swarm disposed before initialization');
        const workspaceRoot = options.workspaceRoot
          ?? path.join(sharedRoot, 'local', 'agents', 'worktrees');
        const created = createSwarmContainer({
          ...options,
          ctx,
          rootDir,
          stateRoot: sharedRoot,
          workspaceRoot,
          diagnostics,
          sessionHooks: {
            onMemberAdded: (space, member) => {
              if (member?.sessionID) activateSession(member.sessionID, space, member);
            },
            onMembersRemoved: (_space, members) => {
              for (const member of members ?? []) removeSession(member?.sessionID);
            },
            onSpaceClosed: (space) => removeSpaceSessions(space),
          },
        });
        container = created;
        if (disposed) throw new Error('swarm disposed during initialization');

        const definitions = typeof created.registry?.list === 'function'
          ? created.registry.list()
          : [];
        if (definitions.length > 0) {
          try {
            const agentRegistration = await registerSwarmAgents(ctx, created.registry);
            if (agentRegistration) registrations.push(agentRegistration);
          } catch (error) {
            record('agents', 'register-failed', error);
          }
        }
        if (disposed) throw new Error('swarm disposed during initialization');

        try {
          await created.boardService.reconcileBoot();
        } catch (error) {
          record('reconcile', 'reconcile-failed', error);
        }

        // Hydrate RAM membership from existing open spaces/members on activation.
        try {
          const spaces = created.backend.spaces.list();
          for (const spaceRecord of spaces) {
            if (!spaceRecord || spaceRecord.state !== 'open') continue;
            let members = [];
            try {
              members = created.backend.roster(spaceRecord.id).list();
            } catch (error) {
              record('hydrate', 'roster-failed', error);
              continue;
            }
            openSpaces.set(spaceRecord.id, true);
            for (const member of members) {
              if (!member || !member.sessionID) continue;
              if (member.killed || member.state === 'killed') continue;
              activateSession(member.sessionID, spaceRecord.id, member);
            }
          }
        } catch (error) {
          record('hydrate', 'hydrate-failed', error);
        }

        if (!eventRecoveryCleanup && !disposed) {
          eventRecoveryCleanup = registerEventRecovery(ctx, {
            boardService: created.boardService,
            isActiveSession,
            diagnostics,
          });
        }
        if (!disposed && typeof created.deliveryPump?.start === 'function') {
          created.deliveryPump.start();
        }
        return created;
      }

      function ensureReady() {
        if (readyPromise) return readyPromise;
        if (disposed) return Promise.reject(new Error('swarm disposed'));
        readyPromise = init().catch((error) => {
          readyPromise = null;
          record('init', 'ensure-ready-failed', error);
          throw error;
        });
        return readyPromise;
      }

      /**
       * Graceful activation for `/swarm-status` and `/swarm-close`: return
       * false without creating the database/directories when no state exists.
       */
      async function ensureReadyIfStateExists() {
        if (container) {
          // Auto-hydration may have created the container but not finished
          // rehydrating membership yet; wait for the shared ready promise.
          if (readyPromise) {
            try {
              await readyPromise;
            } catch {
              return false;
            }
          }
          return true;
        }
        const localRoot = findExistingStateRoot(rootDir);
        if (localRoot) {
          if (!options.sharedRoot && !sharedRootCache) sharedRootCache = localRoot;
          await ensureReady();
          return true;
        }
        if (options.sharedRoot && dbExistsInRoot(options.sharedRoot)) {
          await ensureReady();
          return true;
        }
        // Linked git worktrees may keep the board in the main repo outside the
        // ancestor chain; resolve the shared root before declaring no state.
        if (hasGitMetadata(rootDir)) {
          try {
            const sharedRoot = await resolveSharedRootOnce();
            if (sharedRoot && dbExistsInRoot(sharedRoot)) {
              if (!options.sharedRoot && !sharedRootCache) sharedRootCache = sharedRoot;
              await ensureReady();
              return true;
            }
          } catch (error) {
            record('ready', 'shared-root-resolve-failed', error);
          }
        }
        return false;
      }

      const lazyBoardService = {
        resolveSession(sessionID) {
          return activeResolved(sessionID);
        },
        isSpaceOpen(space) {
          return openSpaces.has(space);
        },
        deliveries(space) {
          return container && typeof container.backend?.deliveries === 'function'
            ? container.backend.deliveries(space)
            : null;
        },
        async ensureCoordinator(opts = {}) {
          await ensureReady();
          const result = await container.boardService.ensureCoordinator(opts);
          const spaceId = result?.space && typeof result.space === 'object'
            ? result.space.id
            : result?.space;
          if (result?.member?.sessionID) {
            activateSession(result.member.sessionID, spaceId, result.member);
          }
          return result;
        },
        async swarm(space, caller, input) {
          await ensureReady();
          return container.boardService.swarm(space, caller, input);
        },
        async postMessage(space, caller, input) {
          await ensureReady();
          return container.boardService.postMessage(space, caller, input);
        },
        async readBoard(space, caller, input) {
          await ensureReady();
          return container.boardService.readBoard(space, caller, input);
        },
        async swarmWait(space, caller, input) {
          await ensureReady();
          return container.boardService.swarmWait(space, caller, input);
        },
        async closeSpace(space, caller) {
          await ensureReady();
          return container.boardService.closeSpace(space, caller);
        },
        async reconcileBoot() {
          await ensureReady();
          return container.boardService.reconcileBoot();
        },
        async markSessionStopped(sessionID, reason) {
          if (!container) return { stopped: false };
          return container.boardService.markSessionStopped(sessionID, reason);
        },
        async recoverWakeFailure(space, name, opts) {
          if (!container) return { restored: false, retryTarget: null };
          return container.boardService.recoverWakeFailure(space, name, opts);
        },
      };

      const lazyWakeEngine = {
        unreadHead(sessionID) {
          if (!container) return null;
          return container.wakeEngine.unreadHead(sessionID);
        },
        parkOnStop(space, name) {
          if (!container) return { parked: true };
          return container.wakeEngine.parkOnStop(space, name);
        },
      };

      const lazyRuntime = {
        async sendPrompt(prompt = {}) {
          if (container) return container.runtime.sendPrompt(prompt);
          const { sessionID, text, delivery = 'steer' } = prompt;
          try {
            await ctx.session.prompt({ sessionID, text, delivery, resume: true });
          } catch (err) {
            throw new BusError('DELIVERY_FAILED', {
              message: err && typeof err.message === 'string' ? err.message : String(err),
              action: 'sendPrompt',
            });
          }
        },
        wakeMember(target) {
          if (!container) return Promise.reject(new Error('swarm is not initialized'));
          return container.runtime.wakeMember(target);
        },
        peekPrimaryAgents() {
          return container ? container.runtime.peekPrimaryAgents() : [];
        },
        interruptTurn(sessionID) {
          if (!container) return Promise.reject(new Error('swarm is not initialized'));
          return container.runtime.interruptTurn(sessionID);
        },
      };

      const lazyInstructions = {
        get available() {
          return container ? container.instructions.available === true : false;
        },
        putRole(sessionID, role) {
          if (!container) return Promise.resolve(false);
          return container.instructions.putRole(sessionID, role);
        },
        removeRole(sessionID) {
          if (!container) return Promise.resolve(false);
          return container.instructions.removeRole(sessionID);
        },
        clear(sessionID) {
          if (container) container.instructions.clear?.(sessionID);
        },
        clearAll() {
          if (container) container.instructions.clearAll?.();
        },
      };

      const toolsRegistration = registerTools(ctx, {
        boardService: lazyBoardService,
        runtime: lazyRuntime,
        ensureReady,
      });
      await toolsRegistration.ready;
      registrations.push(toolsRegistration);

      const commandRegistration = registerCommand(ctx, {
        boardService: lazyBoardService,
        runtime: lazyRuntime,
        prompts: effectivePrompts,
        ensureReady,
        ensureReadyIfStateExists,
      });
      await commandRegistration.ready;
      registrations.push(commandRegistration);

      hooksRegistration = registerHooks(ctx, {
        boardService: lazyBoardService,
        wakeEngine: lazyWakeEngine,
        runtime: lazyRuntime,
        prompts: effectivePrompts,
        instructions: lazyInstructions,
        context: deps?.context,
        isActiveSession,
        diagnostics,
      });
      await hooksRegistration.ready;
      registrations.push(hooksRegistration);

      if (deps?.context && typeof deps.context.addToolPolicy === 'function') {
        if (typeof deps.context.setMembershipProbe === 'function') {
          deps.context.setMembershipProbe((sessionID) => isActiveSession(sessionID));
        }
        const policyRegistration = deps.context.addToolPolicy({
          id: 'swarm-tools',
          priority: 90,
          apply: async (event, helpers) => {
            if (startupHydration) {
              try {
                await startupHydration;
              } catch {
                // Hydration failure is recorded; tool gating falls back to RAM state.
              }
            }
            return applySwarmToolPolicy(event, helpers);
          },
        });
        registrations.push(policyRegistration);
      }

      // Start background rehydration only when an existing state DB is found;
      // fresh repos remain completely lazy (no git, no SQLite, no files).
      scheduleStartupHydration();

      async function cleanup() {
        if (disposePromise) return disposePromise;
        disposed = true;
        disposePromise = (async () => {
          if (readyPromise) {
            try {
              await readyPromise;
            } catch (error) {
              // Initialization failure was already recorded; dispose partials below.
              record('dispose', 'init-not-ready', error);
            }
          }
          if (eventRecoveryCleanup) {
            try {
              await eventRecoveryCleanup();
            } catch (error) {
              record('dispose', 'event-recovery-dispose-failed', error);
            }
            eventRecoveryCleanup = null;
          }
          await disposeAll(registrations);
          if (container) {
            try {
              container.deliveryPump?.stop?.();
            } catch (error) {
              record('dispose', 'delivery-pump-dispose-failed', error);
            }
            try {
              await safeDispose(container.backend);
            } catch (error) {
              record('dispose', 'backend-dispose-failed', error);
            }
            if (typeof container.instructions?.clearAll === 'function') {
              container.instructions.clearAll();
            }
          }
          hooksRegistration?.clearAll?.();
          activeSessions.clear();
          negativeSessions.clear();
          openSpaces.clear();
        })();
        return disposePromise;
      }

      Object.defineProperties(cleanup, {
        ensureReady: { value: ensureReady, enumerable: false },
        ensureReadyIfStateExists: { value: ensureReadyIfStateExists, enumerable: false },
        activeSessions: { value: activeSessions, enumerable: false },
        openSpaces: { value: openSpaces, enumerable: false },
        negativeSessions: { value: negativeSessions, enumerable: false },
        isActiveSession: { value: isActiveSession, enumerable: false },
        getContainer: { value: () => container, enumerable: false },
      });

      return cleanup;
    },
  };
}

const defaultPlugin = createSwarmPlugin();

export default defaultPlugin;
