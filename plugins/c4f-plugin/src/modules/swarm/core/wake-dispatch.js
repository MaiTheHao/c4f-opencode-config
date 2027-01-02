import { errorReason, resolveClock } from './helpers.js';
import { DELIVERY_STATE, TASK_STATE } from '../contract/constants.js';

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 50;
const DEFAULT_MAX_DELAY_MS = 60000;
const DEFAULT_CIRCUIT_THRESHOLD = 3;

const PERMANENT_ERROR_CODES = new Set([
  'FORBIDDEN',
  'UNKNOWN_TARGET',
  'UNKNOWN_SPACE',
  'UNKNOWN_SENDER',
  'SPACE_CLOSED',
  'NOT_FOUND',
  'OWNERSHIP_DENIED',
  'INVALID_ACTION',
  'INVALID_ID',
  'INVALID_SPACE',
  'INVALID_CHANNEL',
  'INVALID_POST',
  'INVALID_WAIT',
  'INVALID_TASK',
  'INVALID_DESCRIPTION',
  'NAME_CONFLICT',
  'WORKSPACE_DIRTY',
  'TASK_CONFLICT',
  'SPACE_FULL',
  'SPACE_LIMIT',
  'PEER_CAP',
  'LEGACY_STATE',
]);

function reasonOf(error) {
  if (typeof error === 'string' && error.length > 0) return error;
  if (error && typeof error.message === 'string' && error.message.length > 0) {
    return error.message;
  }
  if (error) return String(error);
  return 'wake_failed';
}

function normalizeSeq(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isLiveMember(member) {
  return Boolean(member) && !member.killed && member.state !== 'killed';
}

/**
 * Classify whether a failed wake delivery is safe to retry.
 *
 * Permanent board/permission errors are non-retryable; transport/DELIVERY_FAILED
 * and generic network-ish errors are retryable.
 */
export function isRetryableWakeError(err) {
  if (!err) return true;
  if (typeof err.retryable === 'boolean') return err.retryable;
  const code = typeof err.code === 'string' ? err.code : null;
  if (code) {
    if (PERMANENT_ERROR_CODES.has(code)) return false;
    if (code === 'DELIVERY_FAILED' || code === 'RATE_LIMITED' || code === 'PERSIST_FAILED') {
      const causeCode = err.details && typeof err.details === 'object'
        ? err.details.code
        : null;
      if (typeof causeCode === 'string' && PERMANENT_ERROR_CODES.has(causeCode)) return false;
      return true;
    }
  }
  const message = typeof err.message === 'string' ? err.message : String(err);
  if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network|timeout|temporary|busy|locked/i.test(message)) {
    return true;
  }
  // Unknown errors from the runtime transport are assumed transient.
  return true;
}

/**
 * Bounded jittered exponential backoff delay for a 1-based attempt number.
 */
export function backoffDelayMs(attempt, {
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
} = {}) {
  const base = Number.isFinite(Number(baseDelayMs)) ? Math.max(0, Number(baseDelayMs)) : 0;
  const max = Number.isFinite(Number(maxDelayMs)) ? Math.max(0, Number(maxDelayMs)) : DEFAULT_MAX_DELAY_MS;
  const n = Number.isFinite(Number(attempt)) ? Math.max(1, Math.floor(Number(attempt))) : 1;
  if (base <= 0) return 0;
  const exponential = Math.min(base * (2 ** (n - 1)), max);
  const jitter = Math.floor(Math.min(base, Math.max(1, exponential)) * 0.2 * Math.random());
  return Math.min(exponential + jitter, max);
}

/**
 * Per-session consecutive-failure circuit breaker.
 */
export function createCircuitBreaker({ threshold = DEFAULT_CIRCUIT_THRESHOLD, clock } = {}) {
  const defaultThreshold = Number.isFinite(Number(threshold)) && Number(threshold) > 0
    ? Math.floor(Number(threshold))
    : DEFAULT_CIRCUIT_THRESHOLD;
  const failures = new Map();
  const now = resolveClock(clock);

  function limitFor(override) {
    const n = Number(override);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : defaultThreshold;
  }

  return {
    failures(key) {
      return failures.get(key) ?? 0;
    },
    isOpen(key, override) {
      return (failures.get(key) ?? 0) >= limitFor(override);
    },
    recordFailure(key, override) {
      const count = (failures.get(key) ?? 0) + 1;
      failures.set(key, count);
      return {
        failures: count,
        open: count >= limitFor(override),
        at: now(),
      };
    },
    recordSuccess(key) {
      failures.delete(key);
    },
    reset(key) {
      if (key === undefined) failures.clear();
      else failures.delete(key);
    },
    clear() {
      failures.clear();
    },
    snapshot() {
      return Object.fromEntries(failures.entries());
    },
  };
}

async function safeRecover(recoverWakeFailure, space, name, opts) {
  if (typeof recoverWakeFailure !== 'function') return;
  try {
    await recoverWakeFailure(space, name, opts);
  } catch {
    // Best effort restore; the original delivery failure still warns.
  }
}

/**
 * Attempt to wake a member, falling back to one bounded recover + retry cycle.
 *
 * When `deliveries` (the durable wake outbox) is supplied the outbox row is
 * atomically claimed before any wake attempt, marked delivered on success, and
 * failed with bounded backoff/dead-letter/circuit-breaker state on failure.
 *
 * Returns `{ woken: true }` on delivery, `{ woken: false, skipped: true }` when
 * another caller already claimed/completed the row, or `{ woken: false, warning }`.
 */
export async function deliverWakeWithRetry({
  wakeMember,
  recoverWakeFailure,
  space,
  name,
  target,
  seq,
  fallback,
  deliveries = null,
  deliveryKey = null,
  memberId = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  circuitThreshold = DEFAULT_CIRCUIT_THRESHOLD,
  circuitBreaker = null,
  clock = null,
  lockOwner = 'wake-dispatch',
}) {
  const now = resolveClock(clock);
  const memberName = name ?? target?.name ?? memberId;
  const resolvedMemberId = memberId ?? memberName;
  const safeSeq = normalizeSeq(seq);
  const resolvedKey = deliveryKey
    ?? (safeSeq !== null ? `msg:${safeSeq}` : null);
  const sessionKey = target?.sessionID ?? `${space ?? ''}:${memberName ?? ''}`;
  const maxAttemptsLimit = Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) > 0
    ? Math.floor(Number(maxAttempts))
    : DEFAULT_MAX_ATTEMPTS;
  const thresholdLimit = Number.isFinite(Number(circuitThreshold)) && Number(circuitThreshold) > 0
    ? Math.floor(Number(circuitThreshold))
    : DEFAULT_CIRCUIT_THRESHOLD;

  let claimLookup = null;
  let claimed = null;
  if (deliveries) {
    claimLookup = resolvedKey
      ? { deliveryKey: resolvedKey, memberId: resolvedMemberId }
      : (safeSeq !== null ? { seq: safeSeq, memberId: resolvedMemberId } : null);
    if (!claimLookup) {
      return { woken: false, skipped: true, reason: 'missing_delivery_key' };
    }
    claimed = deliveries.claimOne(claimLookup, {
      now: now(),
      lockOwner,
    });
    if (!claimed) {
      // Already claimed by another dispatcher/hook, or already delivered/dead.
      return { woken: false, skipped: true, reason: 'not_claimable' };
    }
    if (circuitBreaker && circuitBreaker.isOpen(sessionKey, thresholdLimit)) {
      const ts = now();
      try {
        deliveries.recordAttemptFailure(claimLookup, {
          error: 'circuit_open',
          dead: true,
          nextAttemptAt: ts,
          now: ts,
        });
      } catch {
        // Best effort dead-lettering.
      }
      return {
        woken: false,
        warning: { name: memberName, reason: 'circuit_open', dead: true },
      };
    }
  }

  function markSuccess() {
    if (deliveries && claimLookup) {
      try {
        deliveries.markDelivered(claimLookup, { now: now() });
      } catch {
        // Delivery succeeded; outbox bookkeeping is best effort.
      }
    }
    if (circuitBreaker) circuitBreaker.recordSuccess(sessionKey);
    return { woken: true };
  }

  function recordFailure(error, { retryable = true } = {}) {
    let breakerOpen = false;
    if (circuitBreaker) {
      const state = circuitBreaker.recordFailure(sessionKey, thresholdLimit);
      breakerOpen = Boolean(state?.open);
    }
    const attemptsAfter = (Number(claimed?.attempts) || 0) + 1;
    const exhausted = attemptsAfter >= maxAttemptsLimit;
    const dead = !retryable || exhausted || breakerOpen;
    const reason = reasonOf(error);
    if (deliveries && claimLookup) {
      const ts = now();
      const delay = dead
        ? 0
        : backoffDelayMs(attemptsAfter, { baseDelayMs, maxDelayMs });
      try {
        deliveries.recordAttemptFailure(claimLookup, {
          error: reason,
          dead,
          nextAttemptAt: dead ? ts : ts + delay,
          now: ts,
        });
      } catch {
        // Best effort bookkeeping; the warning still surfaces.
      }
    }
    return {
      woken: false,
      warning: {
        name: memberName,
        reason,
        ...(dead ? { dead: true } : {}),
      },
    };
  }

  try {
    await wakeMember(target);
    return markSuccess();
  } catch (firstErr) {
    if (!isRetryableWakeError(firstErr)) {
      await safeRecover(recoverWakeFailure, space, memberName, {
        seq: safeSeq,
        previous: fallback,
        allowRetry: false,
      });
      return recordFailure(firstErr, { retryable: false });
    }

    let retryTarget = null;
    let recoveryThrew = false;
    try {
      const recovery = await recoverWakeFailure(space, memberName, {
        seq: safeSeq,
        previous: fallback,
        allowRetry: true,
      });
      retryTarget = recovery?.retryTarget ?? null;
    } catch {
      recoveryThrew = true;
      retryTarget = null;
    }
    if (recoveryThrew) {
      await safeRecover(recoverWakeFailure, space, memberName, {
        seq: safeSeq,
        previous: fallback,
        allowRetry: false,
      });
      return recordFailure(firstErr, { retryable: true });
    }
    if (!retryTarget) {
      return recordFailure(firstErr, { retryable: true });
    }
    try {
      await wakeMember(retryTarget);
      return markSuccess();
    } catch (retryErr) {
      await safeRecover(recoverWakeFailure, space, memberName, {
        seq: normalizeSeq(retryTarget.seq) ?? safeSeq,
        previous: fallback,
        allowRetry: false,
      });
      return recordFailure(retryErr, { retryable: isRetryableWakeError(retryErr) });
    }
  }
}

/**
 * Dispatch wake deliveries for a posted message using a bounded concurrency pool.
 */
export async function dispatchWakes({
  space,
  message,
  targets,
  wakeMember,
  recoverWakeFailure,
  concurrency = 4,
  deliveries = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  circuitThreshold = DEFAULT_CIRCUIT_THRESHOLD,
  circuitBreaker = null,
  clock = null,
  lockOwner = 'dispatch',
}) {
  if (!targets || targets.length === 0) return { woken: [], deliveryWarnings: [] };
  const breaker = circuitBreaker ?? createCircuitBreaker({ threshold: circuitThreshold });
  const outcomes = Array.from({ length: targets.length });
  let cursor = 0;

  async function runIndex(index) {
    const target = targets[index];
    try {
      outcomes[index] = await deliverWakeWithRetry({
        wakeMember,
        recoverWakeFailure,
        space,
        name: target.name,
        target,
        seq: message.seq,
        fallback: target.previous,
        deliveries,
        deliveryKey: message.seq !== undefined && message.seq !== null
          ? `msg:${message.seq}`
          : null,
        memberId: target.name,
        maxAttempts,
        baseDelayMs,
        maxDelayMs,
        circuitThreshold,
        circuitBreaker: breaker,
        clock,
        lockOwner,
      });
    } catch (err) {
      outcomes[index] = {
        woken: false,
        warning: { name: target.name, reason: errorReason(err) },
      };
    }
  }

  const workerCount = Math.min(concurrency, targets.length);
  const runners = [];
  for (let i = 0; i < workerCount; i += 1) {
    runners.push((async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= targets.length) return;
        await runIndex(index);
      }
    })());
  }
  await Promise.allSettled(runners);

  const woken = [];
  const deliveryWarnings = [];
  for (let i = 0; i < targets.length; i += 1) {
    const outcome = outcomes[i];
    if (!outcome) {
      deliveryWarnings.push({ name: targets[i].name, reason: 'wake_failed' });
      continue;
    }
    if (outcome.woken) woken.push(targets[i].name);
    else if (outcome.warning) deliveryWarnings.push(outcome.warning);
  }
  return { woken, deliveryWarnings };
}

export function formatTaskReadyWakeText({ space, taskId, title } = {}) {
  const id = typeof taskId === 'string' ? taskId : String(taskId ?? '');
  const taskTitle = typeof title === 'string' && title.length > 0 ? title : '(untitled)';
  return `[task_ready] Task ${id}: ${taskTitle} is now ready on space ${space}. Call swarm{action:"task", task_op:"claim", task:{id:"${id}"}} to claim and start work, or read_board for context.`;
}

function taskReadyState({ backend, space, taskId }) {
  if (typeof taskId !== 'string' || taskId.length === 0) {
    return { obsolete: true, reason: 'missing_task_id' };
  }
  if (typeof backend.tasks !== 'function') {
    return { obsolete: false, task: null };
  }
  try {
    const store = backend.tasks(space);
    if (!store || typeof store.get !== 'function') {
      return { obsolete: false, task: null };
    }
    const task = store.get(taskId);
    if (!task) return { obsolete: true, reason: 'task_not_found' };
    if (task.status !== TASK_STATE.READY) {
      return { obsolete: true, reason: `task_${task.status}` };
    }
    return { obsolete: false, task };
  } catch (err) {
    if (err?.code === 'UNKNOWN_SPACE' || err?.code === 'SPACE_CLOSED') {
      return { obsolete: true, reason: err.code };
    }
    return { obsolete: false, task: null };
  }
}

function rowDeliveryKey(row) {
  if (typeof row.deliveryKey === 'string' && row.deliveryKey.length > 0) {
    return { deliveryKey: row.deliveryKey, memberId: row.memberId };
  }
  if (row.seq !== null && row.seq !== undefined) {
    return { seq: row.seq, memberId: row.memberId };
  }
  return row.id;
}

function requeueDeadRow(store, row, ts) {
  if (typeof store.requeueDead === 'function') {
    try {
      const updated = store.requeueDead(row.id, { now: ts, nextAttemptAt: ts, attempts: 0 });
      if (updated === false) return false;
      if (updated && typeof updated === 'object' && updated.state) {
        return updated.state === DELIVERY_STATE.PENDING;
      }
      return true;
    } catch {
      // Fall through to the transaction context update when available.
    }
  }
  const ctx = store?.ctx;
  if (ctx
    && typeof ctx.transaction === 'function'
    && typeof ctx.stmt === 'function'
    && row.id !== undefined
    && row.id !== null) {
    return ctx.transaction(() => {
      if (typeof ctx.requireOpenSpace === 'function') {
        ctx.requireOpenSpace(store.space);
      }
      const result = ctx
        .stmt(
          `UPDATE wake_deliveries SET
             state = ?, attempts = 0, next_attempt_at = ?, last_error = NULL,
             locked_at = NULL, locked_by = NULL, updated_at = ?
           WHERE space = ? AND id = ? AND state = ?`,
        )
        .run(
          DELIVERY_STATE.PENDING,
          ts,
          ts,
          store.space,
          row.id,
          DELIVERY_STATE.DEAD,
        );
      return (Number(result?.changes) || 0) > 0;
    });
  }
  if (typeof store.recordAttemptFailure === 'function') {
    try {
      const updated = store.recordAttemptFailure(rowDeliveryKey(row), {
        error: null,
        dead: false,
        nextAttemptAt: ts,
        now: ts,
      });
      return updated?.state === DELIVERY_STATE.PENDING;
    } catch {
      return false;
    }
  }
  return false;
}

function pumpTarget({ backend, space, row }) {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  let member = null;
  try {
    if (typeof backend.roster === 'function') {
      member = backend.roster(space).get(row.memberId);
    }
  } catch {
    member = null;
  }
  if (row.kind === 'task_ready') {
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
    const title = typeof payload.title === 'string' ? payload.title : '';
    const status = taskReadyState({ backend, space, taskId });
    if (status.obsolete) {
      return { member, target: null, obsolete: true, reason: status.reason };
    }
    return {
      member,
      obsolete: false,
      target: {
        name: row.memberId,
        sessionID: member?.sessionID ?? null,
        space,
        seq: row.seq ?? 0,
        channel: 'main',
        from: 'coordinator',
        text: formatTaskReadyWakeText({ space, taskId, title }),
        delivery: 'steer',
        kind: 'task_ready',
        taskId,
        ...(member ? { previous: { ...member } } : {}),
      },
    };
  }
  const seq = row.seq ?? payload.seq ?? 0;
  return {
    member,
    obsolete: false,
    target: {
      name: row.memberId,
      sessionID: member?.sessionID ?? null,
      space,
      seq,
      channel: payload.channel ?? 'main',
      from: payload.from ?? null,
      text: typeof payload.text === 'string' ? payload.text : '',
      delivery: 'steer',
      ...(member ? { previous: { ...member } } : {}),
    },
  };
}

/**
 * Background wake outbox pump. Retries pending due rows with bounded backoff
 * and a shared per-session circuit breaker.
 */
export function createDeliveryPump({
  backend,
  peerRuntime,
  recoverWakeFailure,
  clock = null,
  intervalMs = 15000,
  limit = 50,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  circuitThreshold = DEFAULT_CIRCUIT_THRESHOLD,
  circuitBreaker = null,
  lockOwner = 'pump',
  diagnostics = null,
} = {}) {
  if (!backend) throw new Error('createDeliveryPump requires backend');
  const now = resolveClock(clock);
  const breaker = circuitBreaker ?? createCircuitBreaker({ threshold: circuitThreshold });
  const interval = Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0
    ? Math.floor(Number(intervalMs))
    : 15000;
  let timer = null;
  let stopped = false;
  let busy = false;

  function recordPump(code, message) {
    try {
      diagnostics?.record?.({
        module: 'swarm',
        phase: 'pump',
        code,
        message: message instanceof Error ? reasonOf(message) : String(message ?? ''),
      });
    } catch {
      // Diagnostics are best effort.
    }
  }

  async function drainSpace(space, options = {}) {
    const summary = { delivered: 0, dead: 0, failed: 0, skipped: 0, obsolete: 0 };
    const fixedNow = options && options.now !== undefined && options.now !== null
      && Number.isFinite(Number(options.now))
      ? Number(options.now)
      : null;
    const at = () => (fixedNow === null ? now() : fixedNow);
    if (typeof backend.deliveries !== 'function') return summary;
    let store;
    try {
      store = backend.deliveries(space);
    } catch (err) {
      if (err?.code !== 'UNKNOWN_SPACE' && err?.code !== 'SPACE_CLOSED') {
        recordPump('drain-space-failed', err);
      }
      return summary;
    }
    if (!store || typeof store.listPending !== 'function') return summary;
    let rows;
    try {
      rows = store.listPending({ now: at(), limit });
    } catch (err) {
      recordPump('list-pending-failed', err);
      return summary;
    }
    for (const row of Array.isArray(rows) ? rows : []) {
      if (stopped) break;
      if (!row || typeof row.memberId !== 'string') continue;
      try {
        const { member, target, obsolete } = pumpTarget({ backend, space, row });
        if (obsolete) {
          const ts = at();
          try {
            if (typeof store.markDelivered === 'function') {
              store.markDelivered(rowDeliveryKey(row), { now: ts });
            }
          } catch {
            // Best effort cleanup of obsolete work.
          }
          summary.skipped += 1;
          summary.obsolete += 1;
          continue;
        }
        if (!member || member.killed || member.state === 'killed') {
          const ts = at();
          try {
            store.recordAttemptFailure(
              rowDeliveryKey(row),
              {
                error: !member ? 'unknown_target' : 'member_killed',
                dead: true,
                nextAttemptAt: ts,
                now: ts,
              },
            );
          } catch {
            // Best effort.
          }
          summary.dead += 1;
          continue;
        }
        const outcome = await deliverWakeWithRetry({
          wakeMember: (t) => peerRuntime.wakeMember(t),
          recoverWakeFailure: typeof recoverWakeFailure === 'function'
            ? recoverWakeFailure
            : async () => ({ restored: true, retryTarget: null }),
          space,
          name: row.memberId,
          target,
          seq: row.kind === 'task_ready' ? null : (row.seq ?? target.seq),
          fallback: target.previous,
          deliveries: store,
          deliveryKey: row.deliveryKey,
          memberId: row.memberId,
          maxAttempts,
          baseDelayMs,
          maxDelayMs,
          circuitThreshold,
          circuitBreaker: breaker,
          clock: now,
          lockOwner,
        });
        if (outcome?.woken) summary.delivered += 1;
        else if (outcome?.skipped) summary.skipped += 1;
        else if (outcome?.warning?.dead) summary.dead += 1;
        else summary.failed += 1;
      } catch (err) {
        summary.failed += 1;
        recordPump('delivery-failed', err);
      }
    }
    return summary;
  }

  async function drainAll() {
    if (busy) return { delivered: 0, dead: 0, failed: 0, skipped: 0, obsolete: 0 };
    busy = true;
    const total = { delivered: 0, dead: 0, failed: 0, skipped: 0, obsolete: 0 };
    try {
      let spaces = [];
      try {
        spaces = backend.spaces?.list?.() ?? [];
      } catch {
        spaces = [];
      }
      for (const spaceRecord of spaces) {
        if (stopped) break;
        if (!spaceRecord || spaceRecord.state !== 'open') continue;
        const part = await drainSpace(spaceRecord.id);
        total.delivered += part.delivered;
        total.dead += part.dead;
        total.failed += part.failed;
        total.skipped += part.skipped;
        total.obsolete += part.obsolete ?? 0;
      }
    } finally {
      busy = false;
    }
    return total;
  }

  async function retryDeadLetters(space, options = {}) {
    const summary = {
      delivered: 0,
      dead: 0,
      failed: 0,
      skipped: 0,
      obsolete: 0,
      requeued: 0,
    };
    if (typeof backend.deliveries !== 'function') return summary;
    let store;
    try {
      store = backend.deliveries(space);
    } catch (err) {
      if (err?.code !== 'UNKNOWN_SPACE' && err?.code !== 'SPACE_CLOSED') {
        recordPump('retry-dead-failed', err);
      }
      return summary;
    }
    if (!store || typeof store.listByState !== 'function') return summary;
    let ts;
    let explicitNow = false;
    if (typeof options?.now === 'function') {
      ts = Number(options.now());
      explicitNow = Number.isFinite(ts);
    } else if (typeof options?.now === 'number' && Number.isFinite(options.now)) {
      ts = options.now;
      explicitNow = true;
    } else {
      ts = now();
    }
    if (!Number.isFinite(ts)) ts = now();
    let deadRows;
    try {
      deadRows = store.listByState([DELIVERY_STATE.DEAD], { limit: 500 });
    } catch (err) {
      recordPump('list-dead-failed', err);
      return summary;
    }
    const resetKeys = new Set();
    for (const row of Array.isArray(deadRows) ? deadRows : []) {
      if (!row || typeof row.memberId !== 'string') continue;
      let member = null;
      try {
        member = typeof backend.roster === 'function'
          ? backend.roster(space).get(row.memberId)
          : null;
      } catch {
        member = null;
      }
      if (!isLiveMember(member)) continue;
      if (row.kind === 'task_ready') {
        const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
        const status = taskReadyState({ backend, space, taskId: payload.taskId });
        if (status.obsolete) {
          try {
            if (typeof store.markDelivered === 'function') {
              store.markDelivered(rowDeliveryKey(row), { now: ts });
            }
          } catch {
            // Best effort cleanup of obsolete dead letter.
          }
          summary.skipped += 1;
          summary.obsolete += 1;
          continue;
        }
      }
      let requeued = false;
      try {
        requeued = requeueDeadRow(store, row, ts);
      } catch (err) {
        recordPump('requeue-dead-failed', err);
      }
      if (!requeued) continue;
      summary.requeued += 1;
      resetKeys.add(member.sessionID ?? `${space}:${row.memberId}`);
    }
    for (const key of resetKeys) breaker.reset(key);
    if (summary.requeued === 0) return summary;
    const drained = explicitNow
      ? await drainSpace(space, { now: ts })
      : await drainSpace(space);
    return {
      delivered: drained.delivered,
      dead: drained.dead,
      failed: drained.failed,
      skipped: (drained.skipped ?? 0) + summary.skipped,
      obsolete: (drained.obsolete ?? 0) + summary.obsolete,
      requeued: summary.requeued,
    };
  }

  const pump = {
    start() {
      if (timer || stopped) return pump;
      timer = setInterval(() => {
        if (stopped) return;
        pump.drainAll().catch((err) => recordPump('pump-cycle-failed', err));
      }, interval);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return pump;
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    drainSpace,
    drainAll,
    retryDeadLetters,
    get running() {
      return Boolean(timer) && !stopped;
    },
    get circuitBreaker() {
      return breaker;
    },
  };
  return pump;
}
