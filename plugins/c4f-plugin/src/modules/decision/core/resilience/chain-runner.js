import {
  DecisionError,
  classifyDecisionFailure,
  isRetryableFailure,
  shouldCooldownFailure,
} from '../errors/index.js';
import { createCooldownTracker, modelKey } from './cooldown.js';

/**
 * Execute a fallback chain sequentially. Cooldown-worthy failures record a
 * per-model cooldown; non-retryable failures and caller aborts fail closed.
 */
export async function runModelChain(chainInput = {}) {
  if (!chainInput || typeof chainInput !== 'object') {
    throw new DecisionError('runModelChain requires an input object', { kind: 'invalid_request' });
  }
  const {
    attempt,
    signal,
    priorPrimaryFault,
  } = chainInput;
  const chain = chainInput.chain ?? chainInput.models ?? chainInput.runnableChain ?? [];
  if (typeof attempt !== 'function') {
    throw new DecisionError('runModelChain requires an attempt function', { kind: 'invalid_request' });
  }
  if (!Array.isArray(chain) || chain.length === 0) {
    throw new DecisionError('decision model chain is empty', { kind: 'invalid_request' });
  }
  const tracker = chainInput.cooldownTracker
    ?? chainInput.cooldown
    ?? chainInput.tracker
    ?? createCooldownTracker({ cooldownMs: chainInput.cooldownMs ?? 0, clock: chainInput.clock });

  const selection = typeof tracker.selectRunnableChain === 'function'
    ? tracker.selectRunnableChain(chain)
    : { chain: [...chain], skippedPrimary: false, priorPrimaryFault: undefined };
  const runnable = selection.chain ?? selection.runnable ?? [...chain];
  const preservedPrimaryFault = priorPrimaryFault ?? selection.priorPrimaryFault;

  let lastError;
  for (const ref of runnable) {
    if (signal?.aborted) {
      throw new DecisionError('decision request aborted', { kind: 'aborted' });
    }
    const key = modelKey(ref);
    try {
      return await attempt(ref);
    } catch (rawError) {
      let error;
      if (rawError instanceof DecisionError) {
        error = rawError;
      } else {
        const classified = classifyDecisionFailure(rawError);
        error = new DecisionError(classified.detail || String(rawError?.message ?? rawError), {
          kind: classified.kind,
          status: classified.status,
          detail: classified.detail,
          providerID: classified.providerID,
          model: classified.model ?? key,
          cause: rawError,
        });
      }
      lastError = error;
      if (shouldCooldownFailure(error.kind) && typeof tracker.noteFailure === 'function') {
        tracker.noteFailure(key, error.kind, error);
      }
      if (!isRetryableFailure(error.kind)) throw error;
      if (signal?.aborted) {
        throw new DecisionError('decision request aborted', { kind: 'aborted' });
      }
    }
  }

  if (preservedPrimaryFault) throw preservedPrimaryFault;
  throw lastError ?? new DecisionError('decision model chain exhausted', { kind: 'outage' });
}
