import { DecisionError, classifyDecisionFailure, redactSecrets } from '../core/errors/index.js';
import { runModelChain } from '../core/resilience/index.js';
import { estimateRequestTokens, normalizeDecisionRequest } from '../core/schema/index.js';
import { boundsForChain, resolveModelChain } from '../core/model-ref.js';
import { isCredentialRejected } from '../credentials/index.js';
import { isPlainObject } from '../shared/guards.js';
import { dispatchDirect, isOpencodeShapeError } from '../transports/index.js';

function toDecisionError(err, target, observedSecrets) {
  const secrets = [...observedSecrets];
  if (err instanceof DecisionError) {
    const merged = [...secrets, ...(err._knownSecrets ?? [])];
    return new DecisionError(err.message, {
      kind: err.kind,
      status: err.status,
      providerID: err.providerID ?? target?.providerID,
      model: err.model ?? target?.canonicalRef,
      detail: err.detail,
      retryable: err.retryable,
      attempts: err.attempts,
      knownSecrets: merged,
      cause: err.cause ?? err,
    });
  }
  const classified = classifyDecisionFailure(err, {
    knownSecrets: secrets,
    providerID: target?.providerID,
    model: target?.canonicalRef,
  });
  return new DecisionError(classified.detail || String(err?.message ?? err ?? 'decision failure'), {
    kind: classified.kind,
    status: classified.status,
    providerID: target?.providerID,
    model: target?.canonicalRef,
    detail: classified.detail,
    knownSecrets: secrets,
    cause: err,
  });
}

function sanitizeAttempts(attempts, observedSecrets) {
  const secrets = [...observedSecrets];
  return attempts.map((attempt) => {
    const out = {};
    for (const [key, value] of Object.entries(attempt)) {
      out[key] = typeof value === 'string' ? redactSecrets(value, secrets) : value;
    }
    return out;
  });
}

function assertWithinContextLimit(state, questions, target) {
  const estimated = estimateRequestTokens(state, questions);
  if (estimated > target.maxContextTokens) {
    throw new DecisionError(
      `decision: request exceeds context limit for ${target.canonicalRef} (${estimated} > ${target.maxContextTokens})`,
      {
        kind: 'context_overflow',
        detail: `estimated tokens ${estimated} exceeds maxContextTokens ${target.maxContextTokens}`,
        providerID: target.providerID,
        model: target.canonicalRef,
      },
    );
  }
}

export function createDecisionExecutor({
  options,
  catalog,
  credentials,
  cooldownTracker,
  opencodeTransport,
  env,
  deps = {},
}) {
  const transportFetchFn = deps.transportFetchFn ?? deps.httpFetchFn;

  async function tryRefreshCredential(providerID, previousKey) {
    try {
      await credentials.invalidate?.(providerID);
    } catch {
      // Invalidation is best effort; the retry below decides success.
    }
    try {
      const nextCred = await credentials.resolve(providerID);
      if (nextCred && typeof nextCred.key === 'string' && nextCred.key && nextCred.key !== previousKey) {
        return nextCred;
      }
    } catch {
      // Fall through to throw the original error.
    }
    return undefined;
  }

  async function executeDirectWithRefresh({ target, cred, requestContext, observedSecrets, record }) {
    let activeCred = cred;
    let refreshed = false;
    for (;;) {
      try {
        const raw = await dispatchDirect(target, activeCred, requestContext);
        record.ok = true;
        record.transport = 'direct';
        return { raw, target, transport: 'direct' };
      } catch (err) {
        const error = toDecisionError(err, target, observedSecrets);
        const canRefresh = !refreshed
          && (activeCred.source === 'cli-store' || activeCred.source === 'host-integration')
          && isCredentialRejected(error.status, error.detail);
        if (canRefresh) {
          refreshed = true;
          record.credentialRefreshed = true;
          const nextCred = await tryRefreshCredential(target.providerID, activeCred.key);
          if (nextCred) {
            observedSecrets.add(nextCred.key);
            activeCred = nextCred;
            continue;
          }
        }
        throw error;
      }
    }
  }

  return async function decide(requestInput = {}) {
    const request = isPlainObject(requestInput) ? requestInput : {};
    const chain = resolveModelChain(options, request);
    const bounds = boundsForChain(chain, options);
    const { state, questions } = normalizeDecisionRequest(request, bounds);
    const profile = request.profile ? options.profiles?.[request.profile] : undefined;
    const longContext = request.longContext === true || profile?.longContext === true;
    const timeoutMs = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
      ? request.timeoutMs
      : profile?.timeoutMs ?? options.timeoutMs;
    const signal = request.signal;
    const attempts = [];
    const observedSecrets = new Set();
    let failedModels = 0;

    const attempt = async (modelRef) => {
      const record = { model: modelRef, ok: false };
      attempts.push(record);
      let target;
      try {
        target = await catalog.targetFor(modelRef, { longContext });
        record.model = target.canonicalRef;
        record.providerID = target.providerID;
        record.id = target.id;
        record.transport = null;

        assertWithinContextLimit(state, questions, target);

        if (options.preferOpencodeApi && opencodeTransport.isAvailable() && target.allowOpencodeApi) {
          try {
            const raw = await opencodeTransport.execute({
              target,
              state,
              questions,
              signal,
              timeoutMs,
              bounds,
            });
            record.ok = true;
            record.transport = 'opencode';
            return { raw, target, transport: 'opencode' };
          } catch (err) {
            if (!isOpencodeShapeError(err)) throw err;
            record.opencodeDemoted = true;
          }
        }

        if (typeof target.endpoint !== 'string' || !target.endpoint) {
          throw new DecisionError(`decision: no endpoint for ${target.canonicalRef}`, {
            kind: 'invalid_request',
            detail: 'no endpoint configured for provider',
            providerID: target.providerID,
            model: target.canonicalRef,
          });
        }

        const cred = await credentials.resolve(target.providerID);
        if (!cred || typeof cred.key !== 'string' || !cred.key) {
          throw new DecisionError(`decision: no credential for ${target.providerID}`, {
            kind: 'credential',
            detail: 'credentials are unavailable',
            providerID: target.providerID,
            model: target.canonicalRef,
          });
        }
        observedSecrets.add(cred.key);

        return await executeDirectWithRefresh({
          target,
          cred,
          observedSecrets,
          record,
          requestContext: {
            state,
            questions,
            signal,
            timeoutMs,
            longContext,
            bounds,
            fetchFn: transportFetchFn,
            env,
            execFileFn: deps.execFileFn,
            readFileFn: deps.readFileFn,
            pid: deps.pid,
          },
        });
      } catch (err) {
        const error = toDecisionError(err, target, observedSecrets);
        record.ok = false;
        record.kind = error.kind;
        if (error.status !== undefined) record.status = error.status;
        record.detail = redactSecrets(String(error.detail ?? error.message ?? ''), [...observedSecrets]);
        throw error;
      }
    };

    let outcome;
    try {
      outcome = await runModelChain({
        chain,
        cooldownTracker,
        signal,
        attempt: async (modelRef) => {
          try {
            return await attempt(modelRef);
          } catch (err) {
            failedModels += 1;
            throw err;
          }
        },
      });
    } catch (err) {
      const error = toDecisionError(err, undefined, observedSecrets);
      throw new DecisionError(error.message, {
        kind: error.kind,
        status: error.status,
        providerID: error.providerID,
        model: error.model,
        detail: error.detail,
        retryable: error.retryable,
        attempts: sanitizeAttempts(attempts, observedSecrets),
        knownSecrets: [...observedSecrets],
        cause: error.cause ?? error,
      });
    }

    const { raw, target, transport } = outcome;
    return {
      answers: raw.answers,
      usage: raw.usage,
      model: target.canonicalRef,
      modelRef: target.canonicalRef,
      canonicalRef: target.canonicalRef,
      providerID: target.providerID,
      id: target.id,
      transport,
      fallbackUsed: failedModels > 0 || target.canonicalRef !== chain[0],
      attempts: sanitizeAttempts(attempts, observedSecrets),
    };
  };
}
