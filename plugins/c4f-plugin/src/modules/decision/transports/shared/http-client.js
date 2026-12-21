import { DecisionError, classifyDecisionFailure } from '../../core/errors/index.js';

async function extractErrorDetail(response) {
  let raw = '';
  if (response && typeof response.text === 'function') {
    try {
      raw = await response.text();
    } catch {
      raw = '';
    }
  }
  if (!raw && response && typeof response.body === 'string') raw = response.body;
  if (raw) {
    const trimmed = raw.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        const message = extractBodyMessage(parsed);
        if (message) return message;
      } catch {
        // Plain-text error body.
      }
      return trimmed;
    }
  }
  if (response && typeof response.json === 'function') {
    try {
      const message = extractBodyMessage(await response.json());
      if (message) return message;
    } catch {
      // Ignore body decode errors.
    }
  }
  if (response && typeof response.statusText === 'string' && response.statusText) return response.statusText;
  return `HTTP ${response?.status ?? 'error'}`;
}

function extractBodyMessage(body) {
  if (!body || typeof body !== 'object') return undefined;
  const candidates = [
    body.error && typeof body.error === 'object' ? body.error.message : undefined,
    typeof body.error === 'string' ? body.error : undefined,
    body.message,
    body.detail,
    body.title,
    body.error && typeof body.error === 'object' ? body.error.code : undefined,
    body.error && typeof body.error === 'object' && Array.isArray(body.error.details)
      ? body.error.details[0]?.reason
      : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

/**
 * Shared fetch + abort/timeout + HTTP error classification helper used by the
 * direct HTTP adapters. All errors are redacted with `knownSecrets`.
 */
export async function requestJsonWithAbort({
  url,
  headers,
  body,
  signal,
  timeoutMs = 30_000,
  knownSecrets = [],
  fetchFn,
  providerID,
  model,
}) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new DecisionError('decision: no endpoint configured for model', {
      kind: 'invalid_request',
      providerID,
      model,
      knownSecrets,
    });
  }
  const fetchImpl = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch?.bind(globalThis);
  if (typeof fetchImpl !== 'function') {
    throw new DecisionError('decision: fetch is unavailable', {
      kind: 'invalid_request',
      providerID,
      model,
      knownSecrets,
    });
  }
  if (signal?.aborted) {
    throw new DecisionError('decision request aborted', {
      kind: 'aborted',
      providerID,
      model,
      knownSecrets,
    });
  }

  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
  const timeoutSignal = AbortSignal.timeout(ms);
  const combinedSignal = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  let timer;
  let onAbort;
  const guard = new Promise((_, reject) => {
    if (signal) {
      onAbort = () => reject(new DecisionError('decision request aborted', {
        kind: 'aborted',
        providerID,
        model,
        knownSecrets,
      }));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => reject(new DecisionError('decision attempt timed out', {
      kind: 'timeout',
      providerID,
      model,
      knownSecrets,
    })), ms);
  });

  let response;
  try {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const requestPromise = Promise.resolve().then(() => fetchImpl(url, {
      method: 'POST',
      headers: { ...(headers ?? {}) },
      body: payload,
      signal: combinedSignal,
    }));
    response = await Promise.race([requestPromise, guard]);
  } catch (err) {
    if (err instanceof DecisionError) {
      throw new DecisionError(err.message, {
        kind: err.kind,
        detail: err.detail,
        providerID: providerID ?? err.providerID,
        model: model ?? err.model,
        knownSecrets: [...(err._knownSecrets ?? []), ...knownSecrets],
        cause: err,
      });
    }
    if (signal?.aborted) {
      throw new DecisionError('decision request aborted', {
        kind: 'aborted',
        providerID,
        model,
        knownSecrets,
        cause: err,
      });
    }
    if (timeoutSignal.aborted || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new DecisionError('decision attempt timed out', {
        kind: 'timeout',
        providerID,
        model,
        knownSecrets,
        cause: err,
      });
    }
    const classified = classifyDecisionFailure(err, { knownSecrets, providerID, model });
    throw new DecisionError(classified.detail || 'decision network request failed', {
      kind: classified.kind,
      status: classified.status,
      detail: classified.detail,
      providerID,
      model,
      knownSecrets,
      cause: err,
    });
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }

  const ok = typeof response?.ok === 'boolean'
    ? response.ok
    : typeof response?.status === 'number'
      ? response.status >= 200 && response.status < 300
      : true;
  if (!ok) {
    const status = typeof response?.status === 'number' ? response.status : undefined;
    const detail = await extractErrorDetail(response);
    const classified = classifyDecisionFailure({ status, message: detail, detail }, {
      knownSecrets,
      providerID,
      model,
    });
    throw new DecisionError(`decision: ${status ?? 'error'} - ${detail}`, {
      kind: classified.kind,
      status,
      detail,
      providerID,
      model,
      knownSecrets,
    });
  }

  if (response && typeof response.json === 'function') {
    try {
      return await response.json();
    } catch {
      throw new DecisionError('decision: malformed response (invalid JSON)', {
        kind: 'malformed',
        detail: 'malformed response (invalid JSON)',
        providerID,
        model,
        knownSecrets,
      });
    }
  }
  if (response && typeof response === 'object') return response;
  throw new DecisionError('decision: malformed response (invalid body)', {
    kind: 'malformed',
    detail: 'malformed response (invalid body)',
    providerID,
    model,
    knownSecrets,
  });
}
