/**
 * OpenCode plugin hooks for the native swarm: system prompt/head notice
 * injection, idle parking, and execution failure/interruption recovery.
 *
 * All `ctx.*` access is confined to this adapter file.
 */

import { MEMBER_STATE } from '../../contract/constants.js';
import { deliverWakeWithRetry } from '../../core/wake-dispatch.js';
import { disposeAll } from '../../../../shared/index.js';

const RECOVERY_EVENT_TYPES = [
  'session.execution.failed',
  'session.execution.interrupted',
];

function sessionIdOf(event) {
  if (!event || typeof event !== 'object') return null;
  const candidates = [
    event.sessionID,
    event.sessionId,
    event.session?.id,
    event.data?.sessionID,
    event.data?.sessionId,
    event.data?.session?.id,
    event.payload?.sessionID,
    event.payload?.sessionId,
    event.properties?.sessionID,
    event.properties?.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

function eventReasonOf(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const type = typeof event.type === 'string' ? event.type : null;

  const reason = data.reason ?? event.reason ?? payload.reason;
  if (typeof reason === 'string' && reason.length > 0) return reason;

  const error = data.error ?? event.error ?? payload.error;
  if (typeof error === 'string' && error.length > 0) return error;
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string' && error.message.length > 0) return error.message;
    if (typeof error.code === 'string' && error.code.length > 0) return error.code;
  }

  return type;
}

function isLiveMember(member) {
  return Boolean(member)
    && !member.killed
    && member.state !== MEMBER_STATE.KILLED;
}

/**
 * Register context/compaction/idle hooks.
 *
 * @param {Object} ctx
 * @param {Object} deps
 * @param {Object} deps.boardService
 * @param {Object} deps.wakeEngine
 * @param {Object} deps.runtime
 * @param {Object} deps.prompts
 */
export function registerHooks(ctx, { boardService, wakeEngine, runtime, prompts } = {}) {
  if (!ctx?.session || typeof ctx.session.hook !== 'function') {
    return { ready: Promise.resolve(), async dispose() {} };
  }

  const registrations = [];

  function addHook(name, callback) {
    const registration = ctx.session.hook(name, callback);
    if (registration && typeof registration.catch === 'function') {
      registration.catch(() => {});
    }
    registrations.push(registration);
  }

  function swarmPromptPart() {
    const availableAgents = typeof runtime?.peekPrimaryAgents === 'function'
      ? runtime.peekPrimaryAgents()
      : [];
    return { type: 'text', text: prompts.swarmSystemPrompt({ availableAgents }) };
  }

  addHook('context', (event) => {
    try {
      if (!event || !Array.isArray(event.system)) return;
      const sessionID = sessionIdOf(event);
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved || !isLiveMember(resolved.member)) return;
      if (!boardService.isSpaceOpen(resolved.space)) return;

      event.system.unshift(swarmPromptPart());

      const unread = wakeEngine.unreadHead(sessionID);
      if (unread) {
        event.system.push({
          type: 'text',
          text: prompts.formatHeadNotice({
            headSeq: unread.headSeq,
            seenSeq: unread.seenSeq,
          }),
        });
      }
    } catch {
      // Hook errors must never break model requests.
    }
  });

  addHook('compaction', (event) => {
    try {
      if (!event || !Array.isArray(event.system)) return;
      const sessionID = sessionIdOf(event);
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved || !isLiveMember(resolved.member)) return;
      if (!boardService.isSpaceOpen(resolved.space)) return;

      event.system.unshift(swarmPromptPart());
    } catch {
      // Hook errors must never break compaction requests.
    }
  });

  addHook('experimental.idle', async (event) => {
    try {
      const sessionID = sessionIdOf(event);
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved || !resolved.member) return;
      if (!isLiveMember(resolved.member)) return;
      if (resolved.member.addedBy === null) return;
      if (!boardService.isSpaceOpen(resolved.space)) return;

      const space = resolved.space;
      const name = resolved.member.name;
      let result;
      try {
        result = wakeEngine.parkOnStop(space, name);
      } catch {
        return;
      }
      if (!result || result.parked) return;

      const target = result.target;
      if (!target) return;
      const fallback = result.fallback;

      await deliverWakeWithRetry({
        wakeMember: (t) => runtime.wakeMember(t),
        recoverWakeFailure: (sp, memberName, opts) => boardService.recoverWakeFailure(sp, memberName, opts),
        space,
        name,
        target,
        seq: target.seq,
        fallback,
      });
    } catch {
      // Idle hook errors are swallowed; never break the host.
    }
  });

  return {
    ready: Promise.allSettled(registrations),
    async dispose() {
      await disposeAll(registrations);
    },
  };
}

/**
 * Subscribe to execution failure/interruption events and mark members stopped.
 *
 * Returns an async cleanup function. Never throws.
 *
 * @param {Object} ctx
 * @param {Object} deps
 * @param {Object} deps.boardService
 * @returns {() => Promise<void>}
 */
export function registerEventRecovery(ctx, { boardService } = {}) {
  let stopped = false;
  let iterator = null;

  async function processEvent(event) {
    if (stopped) return;
    try {
      const sessionID = sessionIdOf(event);
      if (!sessionID) return;
      const reason = eventReasonOf(event);
      await boardService.markSessionStopped(sessionID, reason);
    } catch {
      // Swallow per-event errors; one bad event must not stop recovery.
    }
  }

  let maybeSubscription;
  try {
    if (!ctx?.event || typeof ctx.event.subscribe !== 'function') {
      return async () => {};
    }
    maybeSubscription = ctx.event.subscribe({ types: [...RECOVERY_EVENT_TYPES] });
  } catch {
    return async () => {};
  }

  const consume = async () => {
    let source;
    try {
      source = await maybeSubscription;
    } catch {
      return;
    }
    if (stopped || source === null || source === undefined) return;

    try {
      if (typeof source[Symbol.asyncIterator] === 'function') {
        iterator = source[Symbol.asyncIterator]();
      } else if (typeof source[Symbol.iterator] === 'function') {
        iterator = source[Symbol.iterator]();
      } else {
        return;
      }

      while (!stopped) {
        let step;
        try {
          step = await iterator.next();
        } catch {
          break;
        }
        if (!step || step.done) break;
        if (stopped) break;
        await processEvent(step.value);
      }
    } catch {
      // Best effort; subscription/iteration errors are swallowed.
    }
  };

  const consuming = consume();
  if (consuming && typeof consuming.catch === 'function') {
    consuming.catch(() => {});
  }

  return async () => {
    stopped = true;
    try {
      const active = iterator;
      if (active && typeof active.return === 'function') {
        await active.return();
      }
    } catch {
      // Cleanup is best effort and never throws.
    }
  };
}
