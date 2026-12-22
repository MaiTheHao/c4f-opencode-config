// Quota / rate-limit error detection and fallback model validation.
// Pure ESM, zero external dependencies.

import { parseModel } from './wait-engine.js';

const DURATION_RE =
  /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|msecs?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/gi;

function parseDurationToSeconds(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let total = 0;
  let matched = false;
  DURATION_RE.lastIndex = 0;
  let m;
  while ((m = DURATION_RE.exec(text)) !== null) {
    matched = true;
    const value = Number(m[1]);
    if (!Number.isFinite(value)) continue;
    const unit = m[2].toLowerCase();
    if (unit.startsWith('ms') || unit.startsWith('milli') || unit.startsWith('msec')) {
      total += value / 1000;
    } else if (unit === 's' || unit.startsWith('sec')) {
      total += value;
    } else if (unit === 'm' || unit.startsWith('min')) {
      total += value * 60;
    } else if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) {
      total += value * 3600;
    }
  }
  if (!matched) return null;
  return Number.isFinite(total) ? total : null;
}

function parseRetryValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }
    const duration = parseDurationToSeconds(trimmed);
    if (duration !== null) return duration;
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
      return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
    }
  }
  return null;
}

const RETRY_KEYS = [
  'retryAfter',
  'retry_after',
  'retry-after',
  'Retry-After',
  'retryAfterSeconds',
  'retry_after_seconds',
];

const RETRY_MS_KEYS = ['retryAfterMs', 'retry_after_ms'];

function extractRetryAfterFromObject(input) {
  const seen = new Set();
  const visit = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 5 || seen.has(obj)) return null;
    seen.add(obj);
    for (const key of RETRY_KEYS) {
      if (obj[key] !== undefined && obj[key] !== null) {
        const parsed = parseRetryValue(obj[key]);
        if (parsed !== null) return parsed;
      }
    }
    for (const key of RETRY_MS_KEYS) {
      if (obj[key] !== undefined && obj[key] !== null) {
        const raw = typeof obj[key] === 'number' ? obj[key] : Number(obj[key]);
        if (Number.isFinite(raw) && raw >= 0) return Math.ceil(raw / 1000);
      }
    }
    if (obj.headers && typeof obj.headers === 'object') {
      for (const [key, value] of Object.entries(obj.headers)) {
        const lower = key.toLowerCase();
        if (
          lower === 'retry-after' ||
          lower === 'retry_after' ||
          lower === 'retryafterseconds'
        ) {
          const parsed = parseRetryValue(value);
          if (parsed !== null) return parsed;
        }
      }
    }
    for (const key of ['body', 'error', 'response', 'data', 'details', 'cause', 'headers']) {
      if (obj[key] && typeof obj[key] === 'object') {
        const parsed = visit(obj[key], depth + 1);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  };
  return visit(input, 0);
}

function extractRetryAfterFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  const re =
    /\b(?:retry[-\s]?after|retry\s+in|try\s+again\s+in)\b\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|msecs?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?/i;
  const m = re.exec(text);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = (m[2] ?? 's').toLowerCase();
  if (unit.startsWith('ms') || unit.startsWith('milli') || unit.startsWith('msec')) {
    return value / 1000;
  }
  if (unit === 's' || unit.startsWith('sec')) return value;
  if (unit === 'm' || unit.startsWith('min')) return value * 60;
  if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) return value * 3600;
  return value;
}

function collectStrings(input, out, depth = 0, seen = new Set()) {
  if (input === undefined || input === null || depth > 5) return;
  if (typeof input === 'string') {
    if (input.trim()) out.push(input);
    return;
  }
  if (typeof input === 'number' || typeof input === 'boolean') {
    out.push(String(input));
    return;
  }
  if (typeof input !== 'object' || seen.has(input)) return;
  seen.add(input);
  if (input instanceof Error) {
    if (typeof input.message === 'string' && input.message) out.push(input.message);
    if (input.code !== undefined) out.push(String(input.code));
    if (input.status !== undefined) out.push(String(input.status));
    if (input.statusCode !== undefined) out.push(String(input.statusCode));
    collectStrings(input.body, out, depth + 1, seen);
    collectStrings(input.cause, out, depth + 1, seen);
    return;
  }
  for (const key of ['code', 'type', 'error', 'message', 'detail', 'reason', 'status', 'body', 'data', 'response', 'cause']) {
    if (input[key] !== undefined && input[key] !== null) {
      collectStrings(input[key], out, depth + 1, seen);
    }
  }
}

function extractMessage(input) {
  if (typeof input === 'string') return input;
  if (input instanceof Error) {
    if (typeof input.message === 'string' && input.message) return input.message;
  }
  if (input && typeof input === 'object') {
    const candidates = [
      input.message,
      input.error?.message,
      input.body?.error?.message,
      input.body?.message,
      input.data?.message,
      input.response?.data?.error?.message,
      input.error,
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) return c;
    }
  }
  if (input === undefined || input === null) return '';
  try {
    return typeof input === 'string' ? input : JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function extractStatus(input) {
  if (!input || typeof input !== 'object') return null;
  const candidates = [
    input.status,
    input.statusCode,
    input.response?.status,
    input.body?.status,
    input.error?.status,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
    if (typeof c === 'string' && /^\d{3}$/.test(c.trim())) return Number(c.trim());
  }
  return null;
}

/**
 * Classify an error / payload / string as a quota, rate-limit, or billing error.
 */
export function classifyQuotaError(errOrText) {
  const message = extractMessage(errOrText);
  const strings = [];
  collectStrings(errOrText, strings);
  ensureString(errOrText, strings, message);
  const haystack = strings.join('\n').toLowerCase();
  const status = extractStatus(errOrText);

  const billingFlag =
    status === 402 ||
    /credit balance|out of credits|insufficient credits|payment required|\bbilling\b/.test(
      haystack,
    );
  const strongQuotaFlag =
    /insufficient[ _-]?quota|\bquota\b|resource[ _-]?exhausted|usage limit|capacity exhausted|freelimit|provider\.go-active/.test(
      haystack,
    );
  const weakLimitFlag = /limit exceeded|limit reached/.test(haystack);
  const rateFlag =
    status === 429 ||
    /rate[ _-]?limit|too many requests|overloaded_error|overloaded error|retry-after|retry after/.test(
      haystack,
    );

  const isQuotaError = billingFlag || strongQuotaFlag || weakLimitFlag || rateFlag;
  let kind = null;
  if (isQuotaError) {
    if (billingFlag) kind = 'billing';
    else if (strongQuotaFlag) kind = 'quota_exceeded';
    else if (rateFlag) kind = 'rate_limit';
    else kind = 'quota_exceeded';
  }

  let retryAfterSeconds = extractRetryAfterFromObject(errOrText);
  if (retryAfterSeconds === null) {
    retryAfterSeconds = extractRetryAfterFromText(haystack);
  }
  if (retryAfterSeconds === null) {
    retryAfterSeconds = extractRetryAfterFromText(message);
  }

  return {
    isQuotaError,
    kind,
    retryAfterSeconds,
    message,
  };
}

function ensureString(input, strings, message) {
  if (typeof input === 'string' && input) strings.push(input);
  else if (message) strings.push(message);
  if (input && typeof input === 'object' && !(input instanceof Error)) {
    try {
      strings.push(JSON.stringify(input));
    } catch {
      // ignore circular/unserializable objects
    }
  }
}

export function isQuotaError(errOrText) {
  return classifyQuotaError(errOrText).isQuotaError;
}

export function buildQuotaHint(info) {
  const kind =
    info && typeof info === 'object' && info.kind ? String(info.kind) : 'quota_exceeded';
  const retryAfter =
    info && typeof info === 'object' && typeof info.retryAfterSeconds === 'number'
      ? info.retryAfterSeconds
      : null;
  if (retryAfter !== null) {
    return `Model quota or rate limit exceeded (${kind}). Retry after ${retryAfter}s or pass fallbackModels / switch to another model.`;
  }
  return `Model quota or rate limit exceeded (${kind}). Pass fallbackModels / switch to another model or retry later.`;
}

/**
 * Validate and dedupe an optional array of fallback model refs.
 */
export function parseFallbackModels(value, fieldName = 'fallbackModels') {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array of model refs`);
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`${fieldName}[${i}] must be a non-empty model ref string`);
    }
    const trimmed = item.trim();
    const parsed = parseModel(trimmed);
    const key = `${parsed.providerID}/${parsed.id}${parsed.variant ? `#${parsed.variant}` : ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}
