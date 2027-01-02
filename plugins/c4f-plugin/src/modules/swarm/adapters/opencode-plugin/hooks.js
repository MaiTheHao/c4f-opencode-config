/**
 * OpenCode plugin hooks for the native swarm: system prompt/head notice
 * injection, idle parking, and execution failure/interruption recovery.
 *
 * All `ctx.*` access is confined to this adapter file.
 */

import { MEMBER_STATE } from '../../contract/constants.js';
import { createCircuitBreaker, deliverWakeWithRetry } from '../../core/wake-dispatch.js';
import { createBoundedLru, disposeAll } from '../../../../shared/index.js';
import { registerExperimentalHook } from '../../../../shared/experimental-capability.js';
import * as defaultPrompts from './prompts.js';
import { createRoleInstructions } from './instructions.js';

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

function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' ? error.message : String(error);
}

/**
 * Register context/compaction/step/idle hooks.
 *
 * When `context` is provided (the shared context pipeline), the model-facing
 * context contribution is registered as slot-20 contributor instead of a raw
 * `ctx.session.hook('context')` registration.
 *
 * @param {Object} ctx
 * @param {Object} deps
 * @param {Object} deps.boardService
 * @param {Object} deps.wakeEngine
 * @param {Object} deps.runtime
 * @param {Object} deps.prompts
 * @param {Object} [deps.instructions]
 * @param {Object} [deps.context]
 * @param {Function} [deps.isActiveSession]
 * @param {Object} [deps.diagnostics]
 */
export function registerHooks(
  ctx,
  {
    boardService,
    wakeEngine,
    runtime,
    prompts,
    instructions,
    context: contextPipeline,
    isActiveSession,
    diagnostics,
  } = {},
) {
  const hasPipelineContributor = Boolean(
    contextPipeline && typeof contextPipeline.addContributor === 'function',
  );
  if ((!ctx?.session || typeof ctx.session.hook !== 'function') && !hasPipelineContributor) {
    return {
      ready: Promise.resolve(),
      async dispose() {},
      clearSession() {},
      clearAll() {},
    };
  }

  const hookPrompts = prompts ?? defaultPrompts;
  const roleInstructions = instructions ?? createRoleInstructions(ctx, { prompts: hookPrompts });
  const lastStepNotice = createBoundedLru({ max: 1000 });
  const skipWarned = createBoundedLru({ max: 500 });
  const wakeCircuitBreaker = createCircuitBreaker({ threshold: 3 });
  const handles = [];
  let stepHandle;

  function record(phase, code, message) {
    try {
      diagnostics?.record?.({ module: 'swarm', phase, code, message: errorMessage(message) });
    } catch {
      // Diagnostics must never affect hook execution.
    }
  }

  function recordSkipOnce(sessionID, reason) {
    const key = `${sessionID ?? 'unknown'}:${reason}`;
    if (skipWarned.has(key)) return;
    skipWarned.set(key, true);
    record('hooks', 'head-notice-skipped', reason);
  }

  function registerHook(name, callback) {
    const handle = registerExperimentalHook(ctx, name, callback, {
      onFailure: (error, { reason } = {}) => {
        record('hooks', `hook-${reason ?? 'failed'}`, error ?? name);
      },
    });
    handles.push(handle);
    return handle;
  }

  function roleOf(resolved) {
    return resolved?.member?.addedBy === null ? 'owner' : 'peer';
  }

  function resolveDeliveryStore(space) {
    if (!boardService) return null;
    const candidates = [
      boardService.deliveries,
      boardService.deliveryStore,
      boardService.backend?.deliveries,
      boardService._backend?.deliveries,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'function') {
        try {
          const store = candidate.call(boardService.backend ?? boardService, space);
          if (store && (typeof store.enqueue === 'function' || typeof store.claimOne === 'function')) {
            return store;
          }
        } catch {
          // Fall through to the next candidate.
        }
      } else if (candidate && typeof candidate === 'object'
        && (typeof candidate.enqueue === 'function' || typeof candidate.claimOne === 'function')) {
        return candidate;
      }
    }
    return null;
  }

  function swarmPromptPart(resolved) {
    return { type: 'text', text: hookPrompts.swarmSystemPrompt({ role: roleOf(resolved) }) };
  }

  function tailUserMessageContent(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'user') return null;
    return Array.isArray(last.content) ? last.content : null;
  }

  const contextHandler = async (event) => {
    try {
      if (!event || typeof event !== 'object' || !Array.isArray(event.system)) return;
      const sessionID = sessionIdOf(event);
      if (typeof isActiveSession === 'function' && !isActiveSession(sessionID)) return;
      const resolved = boardService?.resolveSession?.(sessionID);
      if (!resolved || !isLiveMember(resolved.member)) return;
      if (!boardService?.isSpaceOpen?.(resolved.space)) return;

      const nativeInstructions = roleInstructions.available === true;
      let instructionApplied = false;
      if (nativeInstructions) {
        instructionApplied = await roleInstructions.putRole(sessionID, roleOf(resolved));
      }
      if (!instructionApplied) {
        event.system.push(swarmPromptPart(resolved));
      }

      // experimental.step delivers head notices only after it has actually
      // been observed running for this exact session. Until liveness is
      // observed the context fallback stays active, but only via a safe tail
      // user message (never by mutating event.system).
      if (
        typeof sessionID === 'string'
        && sessionID.length > 0
        && stepHandle?.alive?.(sessionID) === true
      ) {
        return;
      }

      const unread = wakeEngine?.unreadHead?.(sessionID);
      if (!unread) {
        lastStepNotice.delete(sessionID);
        return;
      }
      const marker = `${unread.headSeq}:${unread.seenSeq}:${unread.channel ?? ''}`;
      if (lastStepNotice.get(sessionID) === marker) return;
      const notice = hookPrompts.formatHeadNotice({
        headSeq: unread.headSeq,
        seenSeq: unread.seenSeq,
      });
      const content = tailUserMessageContent(event.messages);
      if (!content) {
        recordSkipOnce(sessionID, 'tail is not a user message with array content');
        return;
      }
      const already = content.some((part) => (
        part && typeof part === 'object' && typeof part.text === 'string'
        && part.text.includes(notice)
      ));
      if (!already) {
        // Append to the final user message content so the system prefix stays
        // stable across turns and earlier history is never mutated.
        content.push({ type: 'text', text: notice });
      }
      lastStepNotice.set(sessionID, marker);
    } catch (error) {
      record('context', 'context-hook-failed', error);
    }
  };

  if (hasPipelineContributor) {
    handles.push(contextPipeline.addContributor({
      id: 'swarm',
      slot: 20,
      onContext: contextHandler,
    }));
  } else {
    registerHook('context', contextHandler);
  }

  registerHook('compaction', (event) => {
    try {
      if (!event || typeof event !== 'object' || !Array.isArray(event.system)) return;
      const sessionID = sessionIdOf(event);
      if (typeof isActiveSession === 'function' && !isActiveSession(sessionID)) return;
      const resolved = boardService?.resolveSession?.(sessionID);
      if (!resolved || !isLiveMember(resolved.member)) return;
      if (!boardService?.isSpaceOpen?.(resolved.space)) return;

      event.system.push({ type: 'text', text: hookPrompts.SWARM_COMPACTION_PROMPT });
    } catch (error) {
      record('compaction', 'compaction-hook-failed', error);
    }
  });

  stepHandle = registerHook('experimental.step', (event) => {
    if (!event || typeof event !== 'object' || !Array.isArray(event.messages)) return false;
    try {
      const sessionID = sessionIdOf(event);
      if (!sessionID) return false;
      if (typeof isActiveSession === 'function' && !isActiveSession(sessionID)) return false;
      const resolved = boardService?.resolveSession?.(sessionID);
      if (!resolved || !isLiveMember(resolved.member)) return false;
      if (!boardService?.isSpaceOpen?.(resolved.space)) return false;

      if (roleInstructions.available === true) {
        try {
          const pending = roleInstructions.putRole(sessionID, roleOf(resolved));
          if (pending && typeof pending.catch === 'function') {
            pending.catch((error) => record('step', 'role-instruction-failed', error));
          }
        } catch (error) {
          record('step', 'role-instruction-failed', error);
        }
      }

      const unread = wakeEngine?.unreadHead?.(sessionID);
      if (!unread) {
        lastStepNotice.delete(sessionID);
        return true;
      }
      const marker = `${unread.headSeq}:${unread.seenSeq}:${unread.channel ?? ''}`;
      if (lastStepNotice.get(sessionID) === marker) return true;
      const notice = hookPrompts.formatHeadNotice({
        headSeq: unread.headSeq,
        seenSeq: unread.seenSeq,
      });
      event.messages.push({
        text: notice,
        metadata: {
          'c4f.swarm.head-notice': {
            headSeq: unread.headSeq,
            seenSeq: unread.seenSeq,
            ...(unread.channel ? { channel: unread.channel } : {}),
          },
        },
      });
      lastStepNotice.set(sessionID, marker);
      return true;
    } catch (error) {
      record('step', 'step-hook-failed', error);
      return false;
    }
  });

  // Idle parking is the existing host wake lifecycle (parkOnStop plus
  // deliverWakeWithRetry); no separate fallback mechanism is invented here.
  registerHook('experimental.idle', async (event) => {
    try {
      if (!event || typeof event !== 'object') return false;
      const sessionID = sessionIdOf(event);
      if (!sessionID) return false;
      if (typeof isActiveSession === 'function' && !isActiveSession(sessionID)) return false;
      const resolved = boardService?.resolveSession?.(sessionID);
      if (!resolved || !resolved.member) return false;
      if (!isLiveMember(resolved.member)) return false;
      if (resolved.member.addedBy === null) return false;
      if (!boardService?.isSpaceOpen?.(resolved.space)) return false;

      // Defer parking while this idle session still owns active background
      // work; the host wakes it again when that work settles.
      const background = Array.isArray(event.background) ? event.background : [];
      if (background.some((item) => (
        item && typeof item === 'object' && item.sessionID === sessionID
      ))) {
        return true;
      }

      const space = resolved.space;
      const name = resolved.member.name;
      let result;
      try {
        result = wakeEngine?.parkOnStop?.(space, name);
      } catch (error) {
        record('idle', 'park-failed', error);
        return false;
      }
      if (!result || result.parked) return true;

      const target = result.target;
      if (!target) return true;
      const fallback = result.fallback;
      const wakeMember = (t) => runtime?.wakeMember?.(t);
      const recoverWakeFailure = (sp, memberName, opts) =>
        boardService.recoverWakeFailure?.(sp, memberName, opts);
      const hasSeq = target.seq !== undefined && target.seq !== null;
      const deliveryKey = hasSeq ? `msg:${target.seq}` : null;
      const deliveryStore = hasSeq ? resolveDeliveryStore(space) : null;

      let outcome;
      if (deliveryStore) {
        // Enqueue is INSERT OR IGNORE: an existing dead/in_flight row is never
        // resurrected, so the idle hook cannot retry a dead delivery forever.
        if (deliveryKey && typeof deliveryStore.enqueue === 'function') {
          try {
            deliveryStore.enqueue({
              seq: target.seq,
              deliveryKey,
              memberId: name,
              kind: 'wake',
              payload: {
                seq: target.seq,
                channel: target.channel,
                from: target.from,
                text: target.text,
              },
            });
          } catch {
            // Best effort enqueue; claimOne below still gates delivery.
          }
        }
        outcome = await deliverWakeWithRetry({
          wakeMember,
          recoverWakeFailure,
          space,
          name,
          target,
          seq: target.seq,
          fallback,
          deliveries: deliveryStore,
          deliveryKey,
          memberId: name,
          circuitBreaker: wakeCircuitBreaker,
          lockOwner: `${space}:idle:${sessionID}`,
        });
      } else if (typeof boardService.deliverWake === 'function') {
        outcome = await boardService.deliverWake({
          space,
          name,
          target,
          seq: target.seq,
          fallback,
          wakeMember,
          recoverWakeFailure,
        });
      } else {
        outcome = await deliverWakeWithRetry({
          wakeMember,
          recoverWakeFailure,
          space,
          name,
          target,
          seq: target.seq,
          fallback,
        });
      }
      if (!outcome?.woken) {
        record(
          'idle',
          'wake-delivery-failed',
          outcome?.warning?.reason ?? outcome?.reason ?? 'wake_failed',
        );
      }
      return true;
    } catch (error) {
      // Idle hook errors are swallowed; never break the host.
      record('idle', 'idle-hook-failed', error);
      return false;
    }
  });

  function clearSession(sessionID) {
    if (typeof sessionID !== 'string' || sessionID.length === 0) return;
    lastStepNotice.delete(sessionID);
    for (const key of skipWarned.keys()) {
      if (key.startsWith(`${sessionID}:`)) skipWarned.delete(key);
    }
    if (typeof roleInstructions?.clear === 'function') roleInstructions.clear(sessionID);
  }

  function clearAll() {
    lastStepNotice.clear();
    skipWarned.clear();
    if (typeof roleInstructions?.clearAll === 'function') roleInstructions.clearAll();
  }

  return {
    ready: Promise.allSettled(handles.map((handle) => Promise.resolve(handle.settled))),
    clearSession,
    clearAll,
    async dispose() {
      clearAll();
      await disposeAll(handles);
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
 * @param {Function} [deps.isActiveSession]
 * @param {Object} [deps.diagnostics]
 * @returns {() => Promise<void>}
 */
export function registerEventRecovery(ctx, { boardService, isActiveSession, diagnostics } = {}) {
  let stopped = false;
  let iterator = null;
  let pendingTimer = null;
  let cancelWait = null;

  function record(phase, code, message) {
    try {
      diagnostics?.record?.({ module: 'swarm', phase, code, message: errorMessage(message) });
    } catch {
      // Diagnostics must never affect recovery.
    }
  }

  function wait(ms) {
    return new Promise((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      cancelWait = () => {
        if (pendingTimer !== null) {
          clearTimeout(pendingTimer);
          pendingTimer = null;
        }
        cancelWait = null;
        resolve();
      };
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        const resolveWait = cancelWait;
        cancelWait = null;
        if (resolveWait) resolveWait();
        else resolve();
      }, ms);
      if (pendingTimer && typeof pendingTimer.unref === 'function') pendingTimer.unref();
    });
  }

  async function closeIterator(active) {
    if (!active) return;
    try {
      if (typeof active.return === 'function') await active.return();
    } catch (error) {
      record('event-recovery', 'iterator-close-failed', error);
    }
  }

  async function processEvent(event) {
    if (stopped) return;
    try {
      const sessionID = sessionIdOf(event);
      if (!sessionID) return;
      if (typeof isActiveSession === 'function' && !isActiveSession(sessionID)) return;
      const reason = eventReasonOf(event);
      await boardService?.markSessionStopped?.(sessionID, reason);
    } catch (error) {
      record('event-recovery', 'process-event-failed', error);
    }
  }

  async function consume() {
    let delay = 50;
    while (!stopped) {
      let source;
      try {
        source = await ctx.event.subscribe({ types: [...RECOVERY_EVENT_TYPES] });
      } catch (error) {
        if (stopped) break;
        record('event-recovery', 'subscribe-failed', error);
        await wait(delay);
        delay = Math.min(delay * 2, 5000);
        continue;
      }
      if (stopped) {
        try {
          if (source && typeof source.return === 'function') await source.return();
        } catch (error) {
          record('event-recovery', 'iterator-close-failed', error);
        }
        break;
      }
      if (source === null || source === undefined) {
        await wait(delay);
        delay = Math.min(delay * 2, 5000);
        continue;
      }

      let active = null;
      try {
        if (typeof source[Symbol.asyncIterator] === 'function') {
          active = source[Symbol.asyncIterator]();
        } else if (typeof source[Symbol.iterator] === 'function') {
          active = source[Symbol.iterator]();
        } else {
          if (stopped) break;
          await wait(delay);
          delay = Math.min(delay * 2, 5000);
          continue;
        }
        iterator = active;
        let processedAny = false;
        while (!stopped) {
          let step;
          try {
            step = await active.next();
          } catch (error) {
            record('event-recovery', 'iterator-next-failed', error);
            break;
          }
          if (!step || step.done) break;
          if (stopped) break;
          await processEvent(step.value);
          processedAny = true;
        }
        if (processedAny) delay = 50;
      } catch (error) {
        record('event-recovery', 'consume-failed', error);
      } finally {
        if (iterator === active) {
          iterator = null;
          await closeIterator(active);
        }
      }
      if (stopped) break;
      await wait(delay);
      delay = Math.min(delay * 2, 5000);
    }
  }

  if (!ctx?.event || typeof ctx.event.subscribe !== 'function') {
    return async () => {};
  }

  const consuming = consume();
  if (consuming && typeof consuming.catch === 'function') {
    consuming.catch((error) => record('event-recovery', 'recovery-loop-failed', error));
  }

  return async () => {
    stopped = true;
    if (cancelWait) {
      const resolveWait = cancelWait;
      cancelWait = null;
      resolveWait();
    } else if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    const active = iterator;
    iterator = null;
    await closeIterator(active);
  };
}
