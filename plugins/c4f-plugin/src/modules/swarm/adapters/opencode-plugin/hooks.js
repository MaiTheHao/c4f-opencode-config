/**
 * OpenCode plugin hooks for the native swarm: system prompt/head notice
 * injection, idle parking, and execution failure/interruption recovery.
 *
 * All `ctx.*` access is confined to this adapter file.
 */

import { MEMBER_STATE } from '../../contract/constants.js';
import { deliverWakeWithRetry } from '../../core/wake-dispatch.js';
import { disposeAll } from '../../../../shared/index.js';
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

/**
 * Register context/compaction/step/idle hooks.
 *
 * @param {Object} ctx
 * @param {Object} deps
 * @param {Object} deps.boardService
 * @param {Object} deps.wakeEngine
 * @param {Object} deps.runtime
 * @param {Object} deps.prompts
 * @param {Object} [deps.instructions]
 */
export function registerHooks(
  ctx,
  { boardService, wakeEngine, runtime, prompts, instructions } = {},
) {
  if (!ctx?.session || typeof ctx.session.hook !== 'function') {
    return { ready: Promise.resolve(), async dispose() {} };
  }

  const hookPrompts = prompts ?? defaultPrompts;
  const roleInstructions = instructions ?? createRoleInstructions(ctx, { prompts: hookPrompts });
  const lastStepNotice = new Map();
  const handles = [];
  let stepHandle;

  function registerHook(name, callback) {
    const handle = registerExperimentalHook(ctx, name, callback);
    handles.push(handle);
    return handle;
  }

  function roleOf(resolved) {
    return resolved?.member?.addedBy === null ? 'owner' : 'peer';
  }

  function swarmPromptPart(resolved) {
    return { type: 'text', text: hookPrompts.swarmSystemPrompt({ role: roleOf(resolved) }) };
  }

  function lastUserMessageContent(messages) {
    if (!Array.isArray(messages)) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!message || message.role !== 'user') continue;
      if (Array.isArray(message.content)) return message.content;
      if (Array.isArray(message.parts)) return message.parts;
      return null;
    }
    return null;
  }

  registerHook('context', async (event) => {
    try {
      if (!event || typeof event !== 'object' || !Array.isArray(event.system)) return;
      const sessionID = sessionIdOf(event);
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved || !isLiveMember(resolved.member)) return;
      if (!boardService.isSpaceOpen(resolved.space)) return;

      const nativeInstructions = roleInstructions.available === true;
      let instructionApplied = false;
      if (nativeInstructions) {
        instructionApplied = await roleInstructions.putRole(sessionID, roleOf(resolved));
      }
      if (!instructionApplied) {
        event.system.push(swarmPromptPart(resolved));
      }

      // experimental.step delivers head notices only after it has actually
      // been observed running for this exact session. A resolved registration
      // is merely pending; until liveness is observed the context fallback
      // stays active.
      if (
        typeof sessionID === 'string'
        && sessionID.length > 0
        && stepHandle?.alive?.(sessionID) === true
      ) {
        return;
      }

      const unread = wakeEngine.unreadHead(sessionID);
      if (!unread) {
        lastStepNotice.delete(sessionID);
        return;
      }
      const notice = hookPrompts.formatHeadNotice({
        headSeq: unread.headSeq,
        seenSeq: unread.seenSeq,
      });
      const content = lastUserMessageContent(event.messages);
      if (content) {
        // Append to the last user message rather than the system prompt so the
        // system prefix stays stable across turns. The SDK request TextPart has
        // no `synthetic` field, so the notice is appended as plain text.
        content.push({ type: 'text', text: notice });
      } else {
        // Legacy fallback when the host lacks experimental.step.
        event.system.push({ type: 'text', text: notice });
      }
      lastStepNotice.set(sessionID, `${unread.headSeq}:${unread.seenSeq}`);
    } catch {
      // Hook errors must never break model requests.
    }
  });

  registerHook('compaction', (event) => {
    try {
      if (!event || typeof event !== 'object' || !Array.isArray(event.system)) return;
      const sessionID = sessionIdOf(event);
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved || !isLiveMember(resolved.member)) return;
      if (!boardService.isSpaceOpen(resolved.space)) return;

      event.system.push({ type: 'text', text: hookPrompts.SWARM_COMPACTION_PROMPT });
    } catch {
      // Hook errors must never break compaction requests.
    }
  });

  stepHandle = registerHook('experimental.step', (event) => {
    try {
      if (!event || typeof event !== 'object' || !Array.isArray(event.messages)) return;
      const sessionID = sessionIdOf(event);
      if (!sessionID) return;
      // Keep per-session liveness in sync even when the event exposes the id
      // outside event.sessionID (the helper already observes standard shapes).
      try {
        stepHandle?.liveness?.observe?.(sessionID);
      } catch {
        // Observation must never affect hook execution.
      }
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved || !isLiveMember(resolved.member)) return;
      if (!boardService.isSpaceOpen(resolved.space)) return;

      if (roleInstructions.available === true) {
        try {
          const pending = roleInstructions.putRole(sessionID, roleOf(resolved));
          if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch {
          // Instruction sync must never break step execution.
        }
      }

      const unread = wakeEngine.unreadHead(sessionID);
      if (!unread) {
        lastStepNotice.delete(sessionID);
        return;
      }
      const marker = `${unread.headSeq}:${unread.seenSeq}`;
      if (lastStepNotice.get(sessionID) === marker) return;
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
          },
        },
      });
      lastStepNotice.set(sessionID, marker);
    } catch {
      // Step hook errors must never break model requests.
    }
  });

  // Idle parking is the existing host wake lifecycle (parkOnStop plus
  // deliverWakeWithRetry); no separate fallback mechanism is invented here.
  // The helper records liveness/capability and swallows callback errors, so a
  // host that silently never invokes experimental.idle does not break parking
  // for hosts that do (those hosts call the callback directly).
  registerHook('experimental.idle', async (event) => {
    try {
      if (!event || typeof event !== 'object') return;
      const sessionID = sessionIdOf(event);
      if (!sessionID) return;
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved || !resolved.member) return;
      if (!isLiveMember(resolved.member)) return;
      if (resolved.member.addedBy === null) return;
      if (!boardService.isSpaceOpen(resolved.space)) return;

      // Defer parking while this idle session still owns active background
      // work; the host wakes it again when that work settles.
      const background = Array.isArray(event.background) ? event.background : [];
      if (background.some((item) => (
        item && typeof item === 'object' && item.sessionID === sessionID
      ))) {
        return;
      }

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
    ready: Promise.allSettled(handles.map((handle) => Promise.resolve(handle.settled))),
    async dispose() {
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
 * @returns {() => Promise<void>}
 */
export function registerEventRecovery(ctx, { boardService } = {}) {
  let stopped = false;
  let iterator = null;
  let pendingTimer = null;
  let cancelWait = null;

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
    });
  }

  async function closeIterator(active) {
    if (!active) return;
    try {
      if (typeof active.return === 'function') await active.return();
    } catch {
      // Cleanup is best effort and never throws.
    }
  }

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

  async function consume() {
    let delay = 50;
    while (!stopped) {
      let source;
      try {
        source = await ctx.event.subscribe({ types: [...RECOVERY_EVENT_TYPES] });
      } catch {
        if (stopped) break;
        await wait(delay);
        delay = Math.min(delay * 2, 5000);
        continue;
      }
      if (stopped) {
        try {
          if (source && typeof source.return === 'function') await source.return();
        } catch {
          // best effort cleanup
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
          } catch {
            break;
          }
          if (!step || step.done) break;
          if (stopped) break;
          await processEvent(step.value);
          processedAny = true;
        }
        if (processedAny) delay = 50;
      } catch {
        // Best effort; reconnect after the current subscription fails.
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
    consuming.catch(() => {});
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
