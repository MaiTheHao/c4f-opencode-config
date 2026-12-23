import { BusError } from '../contract/domain-errors.js';
import { LIMITS, validateSwarmAction, validateTitle } from '../contract/board-schemas.js';
import { enrichModelRow } from './model-capabilities.js';
import { resolveClock } from './helpers.js';
import {
  assertSpaceOpen,
  isOwner,
  isSpaceOpen,
  resolveCaller,
} from './board-support.js';
import { buildStatusSnapshot } from './board-status.js';
import { createBoardLifecycle } from './board-lifecycle.js';
import { createPeerActions } from './board-peer-actions.js';
import { createChannelActions } from './board-channel-actions.js';
import { createMessageActions } from './board-messages.js';

/**
 * Board-backed swarm service.
 *
 * @param {Object} opts
 * @param {import('./ports.js').BoardBackend} opts.backend
 * @param {Object} opts.wakeEngine
 * @param {import('./ports.js').PeerRuntimePort} opts.peerRuntime
 * @param {import('./ports.js').WorkspacePort} opts.workspaceManager
 * @param {Object} opts.rateLimiter
 * @param {Object} [opts.limits]
 * @param {Function | import('./ports.js').Clock} [opts.clock]
 * @param {string} [opts.rootDir]
 */
export function createBoardService({
  backend,
  wakeEngine,
  peerRuntime,
  workspaceManager,
  rateLimiter,
  limits,
  clock,
  rootDir,
  instructions,
} = {}) {
  if (!backend) throw new BusError('INVALID_ACTION', { field: 'backend' });
  if (!wakeEngine) throw new BusError('INVALID_ACTION', { field: 'wakeEngine' });
  if (!peerRuntime) throw new BusError('INVALID_ACTION', { field: 'peerRuntime' });
  if (!workspaceManager) throw new BusError('INVALID_ACTION', { field: 'workspaceManager' });

  const effectiveLimits = { ...LIMITS, ...(limits ?? {}) };
  const now = resolveClock(clock);
  const root = rootDir ?? null;

  /** @type {Map<string, Promise<void>>} */
  const queues = new Map();

  function enqueue(space, fn) {
    const key = typeof space === 'string' ? space : String(space);
    const prev = queues.get(key) ?? Promise.resolve();
    const run = prev.then(() => fn());
    const tail = run.then(() => undefined, () => undefined);
    queues.set(key, tail);
    tail.then(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    return run;
  }

  const lifecycle = createBoardLifecycle({
    backend,
    wakeEngine,
    now,
    root,
    enqueue,
    instructions,
  });
  const peerActions = createPeerActions({
    backend,
    wakeEngine,
    peerRuntime,
    workspaceManager,
    limits: effectiveLimits,
    now,
    root,
    instructions,
  });
  const channelActions = createChannelActions({ backend, wakeEngine, now });
  const messages = createMessageActions({
    backend,
    wakeEngine,
    peerRuntime,
    rateLimiter,
    limits: effectiveLimits,
    now,
    enqueue,
    recoverWakeFailure: lifecycle.recoverWakeFailure,
  });

  async function handleSwarmAction(space, caller, action) {
    const callerMember = resolveCaller(backend, space, caller);
    if (action.action === 'status') {
      return buildStatusSnapshot(backend, space, now);
    }
    if (action.action === 'title') {
      if (!isOwner(callerMember)) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: callerMember.name,
          reason: 'owner_only',
        });
      }
      assertSpaceOpen(backend, space);
      const title = validateTitle(action.title);
      return backend.spaces.setTitle(space, title);
    }
    if (action.action === 'add') {
      return peerActions.handleAdd(space, callerMember, action);
    }
    if (action.action === 'kill') {
      return peerActions.handleKill(space, callerMember, action);
    }
    if (action.action === 'model') {
      return peerActions.handleModel(space, callerMember, action);
    }
    if (action.action === 'channel') {
      return channelActions.handleChannel(space, callerMember, action);
    }
    throw new BusError('INVALID_ACTION', { action: action.action });
  }

  async function fetchPrimaryAgents() {
    const list = peerRuntime?.listPrimaryAgents;
    if (typeof list !== 'function') return [];
    try {
      const agents = await list.call(peerRuntime);
      return Array.isArray(agents) ? agents : [];
    } catch {
      return [];
    }
  }

  async function swarm(space, caller, input) {
    const action = validateSwarmAction(input, effectiveLimits);
    if (action.action === 'models') {
      resolveCaller(backend, space, caller);
      const rawModels = await peerRuntime.listModels();
      const models = Array.isArray(rawModels) ? rawModels.map(enrichModelRow) : [];
      const primaryAgents = await fetchPrimaryAgents();
      return { models, primaryAgents };
    }
    const result = await enqueue(space, async () => handleSwarmAction(space, caller, action));
    const primaryAgents = await fetchPrimaryAgents();
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      return { ...result, primaryAgents };
    }
    return { result, primaryAgents };
  }

  return {
    resolveSession: (sessionID) => wakeEngine.resolveSession(sessionID),
    ensureCoordinator: lifecycle.ensureCoordinator,
    reconcileBoot: lifecycle.reconcileBoot,
    markSessionStopped: lifecycle.markSessionStopped,
    recoverWakeFailure: lifecycle.recoverWakeFailure,
    closeSpace: lifecycle.closeSpace,
    isSpaceOpen: (space) => isSpaceOpen(backend, space),
    swarm,
    postMessage: messages.postMessage,
    readBoard: messages.readBoard,
    swarmWait: messages.swarmWait,
  };
}
