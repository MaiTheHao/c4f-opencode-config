import path from 'node:path';
import { LIMITS } from '../contract/board-schemas.js';
import { BusError } from '../contract/domain-errors.js';
import { createRateLimiter } from '../core/rate-limiter.js';
import { createWakeEngine } from '../core/wake-engine.js';
import { createDeliveryPump } from '../core/wake-dispatch.js';
import { createBoardService } from '../core/board-service.js';
import { createSqliteBoardBackend } from '../adapters/storage-sqlite/backend.js';
import { createWorkspaceManager } from '../adapters/workspace-git/workspace.js';
import { createOpenCodeRuntime } from '../adapters/opencode-runtime/runtime.js';
import * as defaultPrompts from '../adapters/opencode-plugin/prompts.js';
import { createRoleInstructions } from '../adapters/opencode-plugin/instructions.js';
import { createSwarmAgentRegistry } from '../agents/registry.js';
import { SWARM_AGENT_DEFINITIONS } from '../agents/definitions/index.js';

/**
 * Composition root for the native OpenCode swarm.
 *
 * Computes `effectiveLimits` once and shares the same object with the backend,
 * rate limiter, and board service so configured caps never diverge.
 *
 * @param {Object} [opts]
 * @param {string} [opts.rootDir]
 * @param {Object} [opts.limits]
 * @param {Function | { now: Function }} [opts.clock]
 * @param {Object} [opts.backend]
 * @param {Object} [opts.workspaceManager]
 * @param {Object} [opts.runtime]
 * @param {Object} [opts.rateLimiter]
 * @param {Object} [opts.prompts]
 * @param {Object} [opts.ctx]
 * @param {string} [opts.workspaceRoot]
 * @param {string} [opts.stateRoot]
 * @returns {Object}
 */
export function createSwarmContainer(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const {
    rootDir = process.cwd(),
    stateRoot,
    limits,
    clock,
    backend: backendOverride,
    workspaceManager: workspaceManagerOverride,
    runtime: runtimeOverride,
    rateLimiter: rateLimiterOverride,
    prompts: promptsOverride,
    definitions: definitionsOverride,
    ctx,
    workspaceRoot,
    diagnostics,
    sessionHooks,
  } = options;

  const effectiveLimits = { ...LIMITS, ...(limits ?? {}) };
  const effectiveStateRoot = stateRoot ?? rootDir;
  const effectiveWorkspaceRoot = workspaceRoot
    ?? path.join(effectiveStateRoot, 'local', 'agents', 'worktrees');
  const registry = createSwarmAgentRegistry(
    definitionsOverride !== undefined ? definitionsOverride : SWARM_AGENT_DEFINITIONS,
  );

  const backend = backendOverride ?? createSqliteBoardBackend({
    root: effectiveStateRoot,
    limits: effectiveLimits,
    clock,
    diagnostics,
  });

  const workspaceManager = workspaceManagerOverride ?? createWorkspaceManager({
    rootDir,
    workspaceRoot: effectiveWorkspaceRoot,
  });

  const resolvedPrompts = { ...defaultPrompts, ...(promptsOverride ?? {}) };

  const rateLimiter = rateLimiterOverride ?? createRateLimiter({
    limit: effectiveLimits.rateLimitMax,
    windowMs: effectiveLimits.rateLimitWindowMs,
    clock,
  });

  let runtime = runtimeOverride;
  if (!runtime) {
    if (!ctx) {
      throw new BusError('INVALID_ACTION', {
        field: 'ctx',
        message: 'ctx is required to create OpenCode runtime',
      });
    }
    runtime = createOpenCodeRuntime({
      ctx,
      prompts: resolvedPrompts,
      clock,
      rootDir,
      registry,
    });
  }

  const wakeEngine = createWakeEngine({ backend, clock });
  const instructions = createRoleInstructions(ctx, {
    prompts: resolvedPrompts,
    ...(options.instructionsTimeoutMs !== undefined
      ? { timeoutMs: options.instructionsTimeoutMs }
      : {}),
  });

  const boardService = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager,
    rateLimiter,
    limits: effectiveLimits,
    clock,
    rootDir,
    instructions,
    sessionHooks,
  });

  const deliveryPump = createDeliveryPump({
    backend,
    peerRuntime: runtime,
    recoverWakeFailure: boardService.recoverWakeFailure,
    clock,
    diagnostics,
  });

  return {
    backend,
    wakeEngine,
    boardService,
    deliveryPump,
    workspaceManager,
    runtime,
    rateLimiter,
    prompts: resolvedPrompts,
    instructions,
    registry,
    rootDir,
    stateRoot: effectiveStateRoot,
    workspaceRoot: effectiveWorkspaceRoot,
    limits: effectiveLimits,
  };
}
