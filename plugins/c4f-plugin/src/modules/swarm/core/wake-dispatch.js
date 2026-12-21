import { errorReason } from './helpers.js';

/**
 * Attempt to wake a member, falling back to one bounded recover + retry cycle.
 *
 * Returns `{ woken: true }` on delivery, or `{ woken: false, warning }` on failure.
 */
export async function deliverWakeWithRetry({
  wakeMember,
  recoverWakeFailure,
  space,
  name,
  target,
  seq,
  fallback,
}) {
  try {
    await wakeMember(target);
    return { woken: true };
  } catch (firstErr) {
    let retryTarget = null;
    let recoveryThrew = false;
    try {
      const recovery = await recoverWakeFailure(space, name, {
        seq,
        previous: fallback,
        allowRetry: true,
      });
      retryTarget = recovery?.retryTarget ?? null;
    } catch {
      recoveryThrew = true;
      retryTarget = null;
    }
    if (recoveryThrew) {
      try {
        await recoverWakeFailure(space, name, {
          seq,
          previous: fallback,
          allowRetry: false,
        });
      } catch {
        // Best effort restore; the original delivery failure still warns.
      }
      return {
        woken: false,
        warning: { name, reason: errorReason(firstErr) },
      };
    }
    if (!retryTarget) {
      return {
        woken: false,
        warning: { name, reason: errorReason(firstErr) },
      };
    }
    try {
      await wakeMember(retryTarget);
      return { woken: true };
    } catch (retryErr) {
      try {
        await recoverWakeFailure(space, name, {
          seq: retryTarget.seq,
          previous: fallback,
          allowRetry: false,
        });
      } catch {
        // best effort restore
      }
      return {
        woken: false,
        warning: { name, reason: errorReason(retryErr) },
      };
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
}) {
  if (!targets || targets.length === 0) return { woken: [], deliveryWarnings: [] };
  const outcomes = new Array(targets.length);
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
