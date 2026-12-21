import { FAILURE_KIND_SET } from '../constants.js';
import { DecisionError, isRetryableFailure } from './decision-error.js';
import { redactSecrets } from './redactor.js';

const NETWORK_CODE_PATTERN = /\b(ECONN[A-Z]*|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|UND_ERR_[A-Z_]+)\b/;
const CONTEXT_OVERFLOW_PATTERNS = [
  /context[_ ]length[_ ]exceeded/i,
  /context[_ ]window/i,
  /context length/i,
  /maximum context length/i,
  /prompt is too long/i,
  /input is too long/i,
  /input token count.*exceeds/i,
  /too many tokens/i,
  /token limit exceeded/i,
  /request_too_large/i,
  /request too large/i,
  /payload too large/i,
  /exceeded this model context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length/i,
  /too large for the model'?s configured input limit/i,
  /input length.*exceeds.*context length/i,
  /maximum allowed input length/i,
  /greater than the context length/i,
  /exceeds the limit of \d+/i,
];
const QUOTA_PATTERNS = [
  /insufficient[_ -]?quota/i,
  /insufficient[_ -]?funds/i,
  /resource_exhausted/i,
  /gousagelimiterror/i,
  /freeusagelimiterror/i,
  /creditlimitexceeded/i,
  /quota[_ -]?exceeded/i,
  /usage limit/i,
  /billing_error/i,
  /usage_not_included/i,
];
const MODEL_HINT_PATTERN = /(unavailable|not found|unknown|invalid|unsupported|no such model|wrong model|model_not_found)/i;
const AUTH_TEXT_PATTERN = /(incorrect api key|api[_ -]?key[_ -]?invalid|authentication_error|permission_denied)/i;
const UPSTREAM_UNAVAILABLE_PATTERN = /(upstream request failed|endpoint is unavailable|upstream.*unavailable)/i;

function bodyText(body) {
  if (body === undefined || body === null) return { text: '', code: '' };
  if (typeof body === 'string') return { text: body, code: '' };
  if (typeof body !== 'object') return { text: '', code: '' };
  const pieces = [];
  const codes = [];
  if (typeof body.error === 'string') pieces.push(body.error);
  if (body.error && typeof body.error === 'object') {
    if (typeof body.error.message === 'string') pieces.push(body.error.message);
    if (typeof body.error.code === 'string' || typeof body.error.code === 'number') {
      codes.push(String(body.error.code));
    }
    if (typeof body.error.type === 'string') codes.push(body.error.type);
    if (Array.isArray(body.error.details)) {
      for (const detail of body.error.details) {
        if (typeof detail?.reason === 'string') codes.push(detail.reason);
        if (typeof detail?.message === 'string') pieces.push(detail.message);
      }
    }
  }
  for (const key of ['message', 'detail', 'title', 'code', 'error_code', 'reason']) {
    if (typeof body[key] === 'string') {
      pieces.push(body[key]);
      if (key === 'code' || key === 'reason') codes.push(body[key]);
    }
  }
  if (Array.isArray(body.errors)) {
    for (const entry of body.errors) {
      if (typeof entry?.message === 'string') pieces.push(entry.message);
      if (typeof entry?.code === 'string') codes.push(entry.code);
    }
  }
  return { text: pieces.join(' | '), code: codes.join(' ') };
}

function extractError(err) {
  const texts = [];
  const codes = [];
  let status;

  const collectBody = (body) => {
    if (body === undefined) return;
    const extracted = bodyText(body);
    if (extracted.text) texts.push(extracted.text);
    if (extracted.code) codes.push(extracted.code);
  };

  if (typeof err === 'string') {
    texts.push(err);
    return { texts, codes, status };
  }
  if (!err || typeof err !== 'object') return { texts, codes, status };

  for (const key of ['message', 'detail', 'title']) {
    if (typeof err[key] === 'string') texts.push(err[key]);
  }
  if (typeof err.code === 'string' || typeof err.code === 'number') codes.push(String(err.code));
  for (const key of ['status', 'statusCode']) {
    if (typeof err[key] === 'number' && Number.isFinite(err[key])) status = err[key];
  }
  if (status === undefined && typeof err.response?.status === 'number') {
    status = err.response.status;
  }

  for (const bodyKey of ['body', 'data', 'payload', 'responseBody', 'rawBody']) {
    collectBody(err[bodyKey]);
  }
  if (err.error !== undefined) collectBody({ error: err.error });
  if (err.response && typeof err.response === 'object') collectBody(err.response.body);

  // Follow the cause chain to pick up wrapped network errors.
  let cause = err.cause;
  for (let depth = 0; cause && depth < 6; depth += 1) {
    if (typeof cause === 'string') {
      texts.push(cause);
      break;
    }
    if (typeof cause !== 'object') break;
    if (typeof cause.message === 'string') texts.push(cause.message);
    if (typeof cause.code === 'string' || typeof cause.code === 'number') codes.push(String(cause.code));
    if (status === undefined && typeof cause.status === 'number') status = cause.status;
    cause = cause.cause;
  }

  return { texts, codes, status };
}

const isContextOverflowText = (text) => CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
const isQuotaText = (text) => QUOTA_PATTERNS.some((pattern) => pattern.test(text));
const isModelHintText = (text) => /\bmodel\b/i.test(text) && MODEL_HINT_PATTERN.test(text);

function classifyByHttpStatus(status, combined, joinedCodes) {
  if (status === 401) return 'credential';
  if (status === 403) return 'gate';
  if (status === 402) return 'quota';
  if (status === 429) {
    return isQuotaText(combined) || /insufficient[_ -]?quota/i.test(joinedCodes)
      ? 'quota'
      : 'rate_limit';
  }
  if (status === 413) return 'context_overflow';
  if (status === 408 || status === 425) return 'timeout';
  if (status >= 500 && status <= 599) return 'outage';
  if (status === 422) {
    return UPSTREAM_UNAVAILABLE_PATTERN.test(combined) ? 'outage' : 'invalid_request';
  }
  if (status === 400) {
    if (isContextOverflowText(combined)) return 'context_overflow';
    if (AUTH_TEXT_PATTERN.test(combined)) return 'credential';
    if (isModelHintText(combined)) return 'model';
    return 'invalid_request';
  }
  if (status >= 400 && status < 500) {
    return isModelHintText(combined) ? 'model' : 'invalid_request';
  }
  return undefined;
}

function resolveFailureKind(err, context, status, combined, joinedCodes) {
  if (err instanceof DecisionError && FAILURE_KIND_SET.has(err.kind)) return err.kind;
  if (context?.aborted === true
    || err?.name === 'AbortError'
    || err?.code === 'ABORT_ERR'
    || /^(?:the operation was aborted|request aborted|aborted)$/i.test(String(err?.message ?? '').trim())) {
    return 'aborted';
  }
  if (err?.name === 'TimeoutError' || err?.code === 'TIMEOUT') return 'timeout';
  if (NETWORK_CODE_PATTERN.test(`${joinedCodes} ${combined}`)
    || /fetch failed/i.test(String(err?.message ?? ''))) {
    return 'network';
  }
  if (typeof status === 'number') {
    const byStatus = classifyByHttpStatus(status, combined, joinedCodes);
    if (byStatus) return byStatus;
  }
  if (context?.overflow === true || isContextOverflowText(combined)) return 'context_overflow';
  if (isQuotaText(combined)) return 'quota';
  if (UPSTREAM_UNAVAILABLE_PATTERN.test(combined)) return 'outage';
  return 'invalid_request';
}

/**
 * Classify an arbitrary error/response into one of the 13 normalized
 * DecisionFailureKind buckets plus status/detail metadata.
 */
export function classifyDecisionFailure(err, context = {}) {
  const knownSecrets = context?.knownSecrets;
  const extracted = extractError(err);
  const joinedCodes = extracted.codes.join(' ');
  const combined = [...extracted.texts, ...extracted.codes].join(' ');
  let status = extracted.status;
  if (status === undefined) {
    const match = /(?:decision:\s*)?\b([45]\d{2})\b/.exec(combined);
    if (match) status = Number(match[1]);
  }

  const detailSource = typeof err?.detail === 'string' && err.detail.trim()
    ? err.detail
    : typeof err?.message === 'string' && err.message.trim()
      ? err.message
      : extracted.texts.find((text) => typeof text === 'string' && text.trim()) ?? combined;
  const detail = redactSecrets(detailSource || 'unknown decision failure', knownSecrets);
  const kind = resolveFailureKind(err, context, status, combined, joinedCodes);

  const result = {
    kind,
    status,
    detail,
    retryable: isRetryableFailure(kind),
  };
  if (context?.providerID !== undefined) result.providerID = context.providerID;
  if (context?.model !== undefined) result.model = context.model;
  return result;
}
