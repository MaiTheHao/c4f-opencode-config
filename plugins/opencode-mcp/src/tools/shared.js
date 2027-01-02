// Shared validation and telemetry helpers for the MCP tool handlers.

import {
  computeTotalElapsedMs,
  extractTelemetryFromMessages,
  getApprovedPermissions,
  getSessionMeta,
  recordApprovedPermissions,
  recordSessionEnd,
} from '../session-telemetry.js';
import * as sessionTelemetry from '../session-telemetry.js';
import { parseGuardOptions } from '../permission-guard.js';
import { clampWaitSeconds, formatModel, isSettledStatus, parseModel } from '../wait-engine.js';
import {
  buildQuotaHint,
  getModelCooldown,
  isModelCoolingDown,
  parseFallbackModels,
} from '../quota-handler.js';

export { isSettledStatus };

const PERMISSION_POLICIES = new Set(['ask', 'once', 'always', 'reject']);

export function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required and must be a non-empty string`);
  }
  return value;
}

export function optionalString(value, name) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
}

export function parseBool(value, name, fallback = undefined) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`);
  return value;
}

export function parseList(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  return value;
}

export function parsePolicy(value) {
  if (value === undefined || value === null) return 'ask';
  if (typeof value !== 'string') {
    throw new Error('permissionPolicy must be one of ask, once, always, reject');
  }
  const v = value.trim().toLowerCase();
  if (!PERMISSION_POLICIES.has(v)) {
    throw new Error(
      `permissionPolicy must be one of ask, once, always, reject (got ${JSON.stringify(value)})`,
    );
  }
  return v;
}

export function parseWaitSeconds(value, context) {
  if (value === undefined) {
    const fallback = context?.config?.defaultWaitSeconds;
    return clampWaitSeconds(fallback, 45);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('waitSeconds must be a number');
  }
  return clampWaitSeconds(value, 45);
}

/**
 * Validate an optional positive number argument.
 */
export function parseOptionalPositiveNumber(value, name, { integer = false } = {}) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} must be a positive ${integer ? 'integer' : 'number'}`);
  }
  if (value <= 0) {
    throw new Error(`${name} must be a positive ${integer ? 'integer' : 'number'}`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * Parse the timeout / step limit options shared by all waiting tools.
 */
export function parseLimitOptions(args = {}) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  return {
    maxRunSeconds: parseOptionalPositiveNumber(a.maxRunSeconds, 'maxRunSeconds'),
    idleTimeoutSeconds: parseOptionalPositiveNumber(a.idleTimeoutSeconds, 'idleTimeoutSeconds'),
    maxSteps: parseOptionalPositiveNumber(a.maxSteps, 'maxSteps', { integer: true }),
  };
}

/**
 * Merge per-job timeout overrides over top-level values.
 */
export function mergeLimitOptions(topLimits, jobArgs = {}) {
  const job = jobArgs && typeof jobArgs === 'object' ? jobArgs : {};
  return {
    maxRunSeconds:
      job.maxRunSeconds !== undefined
        ? parseOptionalPositiveNumber(job.maxRunSeconds, 'jobs[].maxRunSeconds')
        : topLimits.maxRunSeconds,
    idleTimeoutSeconds:
      job.idleTimeoutSeconds !== undefined
        ? parseOptionalPositiveNumber(job.idleTimeoutSeconds, 'jobs[].idleTimeoutSeconds')
        : topLimits.idleTimeoutSeconds,
    maxSteps:
      job.maxSteps !== undefined
        ? parseOptionalPositiveNumber(job.maxSteps, 'jobs[].maxSteps', { integer: true })
        : topLimits.maxSteps,
  };
}

/**
 * Best-effort fetch of recent messages + telemetry enrichment for a session.
 */
export async function collectSessionTelemetry(
  bridge,
  sessionID,
  { dir = null, session = null, fallbackElapsedMs = 0, settled = true } = {},
) {
  let messages = [];
  if (bridge && typeof bridge.getMessages === 'function') {
    try {
      const raw = await bridge.getMessages(sessionID, { order: 'desc', limit: 200 });
      if (Array.isArray(raw)) messages = raw;
      else if (Array.isArray(raw?.items)) messages = raw.items;
      else if (Array.isArray(raw?.data)) messages = raw.data;
    } catch {
      messages = [];
    }
  }
  if (settled) recordSessionEnd(sessionID);
  const telemetry = extractTelemetryFromMessages(messages, { baseDir: dir });
  const totalElapsedMs = computeTotalElapsedMs(sessionID, {
    session,
    fallbackElapsedMs,
  });
  return {
    totalElapsedMs,
    toolCallCount: telemetry.toolCallCount,
    tokenUsage: telemetry.tokenUsage,
    changedFiles: telemetry.changedFiles,
  };
}

/**
 * Shared post-wait enrichment: telemetry + approved permission audit log.
 */
export async function buildSessionEnrichment(
  bridge,
  sessionID,
  {
    dir = null,
    session = null,
    fallbackElapsedMs = 0,
    status = 'running',
    approvedPermissions = [],
  } = {},
) {
  const settled = isSettledStatus(status);
  const telemetry = await collectSessionTelemetry(bridge, sessionID, {
    dir,
    session,
    fallbackElapsedMs,
    settled,
  });
  recordApprovedPermissions(sessionID, approvedPermissions);
  return {
    totalElapsedMs: telemetry.totalElapsedMs,
    toolCallCount: telemetry.toolCallCount,
    tokenUsage: telemetry.tokenUsage,
    changedFiles: telemetry.changedFiles,
    approvedPermissions: getApprovedPermissions(sessionID),
    finishedAt: settled ? Date.now() : null,
  };
}

/**
 * Canonical payload for a quota/rate-limit failure before a session settles.
 */
export function buildQuotaFailurePayload(info, overrides = {}) {
  const base = {
    sessionID: null,
    status: 'failed',
    error: info?.message ?? 'quota exceeded',
    hint: buildQuotaHint(info),
    quotaExceeded: true,
    errorCode: info?.kind ?? null,
    retryAfterSeconds: info?.retryAfterSeconds ?? null,
    elapsedMs: 0,
    totalElapsedMs: 0,
    toolCallCount: 0,
    tokenUsage: null,
    changedFiles: [],
    approvedPermissions: [],
  };
  return { ...base, ...overrides };
}

const EXTRA_FIELDS = [
  'progressSnapshot',
  'interruptedReason',
  'partialText',
  'completedTools',
  'guardRejections',
  'quotaExceeded',
  'errorCode',
  'retryAfterSeconds',
];

/**
 * Canonicalize a model ref string ("provider/id#variant") for dedupe checks.
 */
export function canonicalModelRef(ref) {
  if (typeof ref !== 'string' || ref.trim() === '') return null;
  try {
    return formatModel(parseModel(ref.trim()));
  } catch {
    return ref.trim();
  }
}

/**
 * Switch an existing session to a parsed model ref (including `#persistent`).
 */
export async function applyModelSwitch(bridge, sessionID, ref) {
  if (!ref) return;
  if (typeof bridge?.switchModel === 'function') {
    return bridge.switchModel(sessionID, ref);
  }
  if (typeof bridge?.apiRequest === 'function') {
    return bridge.apiRequest(
      'POST',
      `/api/session/${encodeURIComponent(String(sessionID))}/model`,
      { body: { model: ref } },
    );
  }
  // Minimal test/mock bridges may not expose model switching; treat it as best-effort.
  return undefined;
}

/**
 * Build the ordered list of primary + fallback model candidates for a job.
 */
export function buildModelCandidates(primaryRaw, fallbackModels) {
  const candidates = [];
  const seen = new Set();
  const primary =
    typeof primaryRaw === 'string' && primaryRaw.trim() !== '' ? primaryRaw.trim() : null;
  if (primary) {
    candidates.push({ raw: primary, ref: parseModel(primary) });
    seen.add(canonicalModelRef(primary));
  } else {
    candidates.push({ raw: null, ref: null });
  }
  const fallbacks = parseFallbackModels(fallbackModels, 'fallbackModels');
  for (const fb of fallbacks) {
    const canon = canonicalModelRef(fb);
    if (seen.has(canon)) continue;
    seen.add(canon);
    candidates.push({ raw: fb, ref: parseModel(fb) });
  }
  return candidates;
}

/**
 * Create mutable candidate-tracking state shared by run/batch fallback loops.
 */
export function createCandidateState(primaryRaw, fallbackModels) {
  return {
    candidates: buildModelCandidates(primaryRaw, fallbackModels),
    candidateIdx: 0,
    tried: new Set(),
    attempts: [],
  };
}

export function skipTriedCandidates(state) {
  while (state.candidateIdx < state.candidates.length) {
    const canon = canonicalModelRef(state.candidates[state.candidateIdx].raw);
    if (canon && state.tried.has(canon)) state.candidateIdx += 1;
    else break;
  }
}

function recordSkippedCooldownAttempt(state, candidate, cooldown) {
  if (!Array.isArray(state.attempts) || !cooldown) return;
  const model = candidate?.raw ?? null;
  const already = state.attempts.some(
    (entry) => entry && entry.skippedCooldown === true && entry.model === model,
  );
  if (already) return;
  state.attempts.push({
    model,
    sessionID: null,
    error: `model is cooling down (${cooldown.remainingSeconds}s remaining)`,
    errorCode: 'cooldown',
    retryAfterSeconds: cooldown.remainingSeconds,
    skippedCooldown: true,
  });
}

export function nextCandidate(state) {
  skipTriedCandidates(state);
  const candidates = Array.isArray(state.candidates) ? state.candidates : [];
  const start = state.candidateIdx;
  if (start >= candidates.length) return null;
  const startCandidate = candidates[start];
  const startCanon = canonicalModelRef(startCandidate.raw);

  // Only skip a cooling candidate when a usable later fallback is available.
  if (isModelCoolingDown(startCandidate.raw ?? startCanon)) {
    let chosenIdx = -1;
    for (let i = start + 1; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const canon = canonicalModelRef(candidate.raw);
      if (canon && state.tried.has(canon)) continue;
      if (!isModelCoolingDown(candidate.raw ?? canon)) {
        chosenIdx = i;
        break;
      }
    }

    if (chosenIdx !== -1) {
      for (let i = start; i < chosenIdx; i += 1) {
        const candidate = candidates[i];
        const canon = canonicalModelRef(candidate.raw);
        if (canon && state.tried.has(canon)) continue;
        const cooldown = getModelCooldown(candidate.raw ?? canon);
        if (cooldown) recordSkippedCooldownAttempt(state, candidate, cooldown);
        if (canon) state.tried.add(canon);
      }
      state.candidateIdx = chosenIdx;
      const candidate = candidates[chosenIdx];
      return {
        candidate,
        canon: canonicalModelRef(candidate.raw),
        index: chosenIdx,
      };
    }

    // All remaining candidates are cooling down: never deadlock — try the
    // earliest-expiring candidate (ties prefer the earlier/primary candidate).
    let pickIdx = start;
    let bestUntil = Number.POSITIVE_INFINITY;
    for (let i = start; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const canon = canonicalModelRef(candidate.raw);
      if (canon && state.tried.has(canon)) continue;
      const cooldown = getModelCooldown(candidate.raw ?? canon);
      const until = cooldown?.until ?? Number.POSITIVE_INFINITY;
      if (until < bestUntil) {
        bestUntil = until;
        pickIdx = i;
      }
    }
    state.candidateIdx = pickIdx;
    const candidate = candidates[pickIdx];
    return {
      candidate,
      canon: canonicalModelRef(candidate.raw),
      index: pickIdx,
    };
  }

  return {
    candidate: startCandidate,
    canon: startCanon,
    index: start,
  };
}

/**
 * Resolve the effective guard for an existing session: explicit guard args win,
 * otherwise inherit the stored guard recorded when the session was started.
 */
export function resolveSessionGuard(sessionID, explicitArgs = {}) {
  const explicit = parseGuardOptions(explicitArgs, { allowAll: false });
  if (explicit.active) return explicit;
  let stored = null;
  if (typeof sessionTelemetry.getSessionGuard === 'function') {
    stored = sessionTelemetry.getSessionGuard(sessionID);
  } else {
    stored = getSessionMeta(sessionID)?.guard;
  }
  if (stored && typeof stored === 'object') {
    try {
      const inherited = parseGuardOptions(stored, { allowAll: false });
      if (inherited.active) return inherited;
    } catch {
      // Ignore corrupt stored guards and keep the explicit guard.
    }
  }
  return explicit;
}

/**
 * Best-effort interrupt for sessions orphaned by a quota failure + fallback switch.
 */
export function interruptOrphanedSession(bridge, sessionID) {
  if (!sessionID || !bridge || typeof bridge.interruptSession !== 'function') return;
  try {
    const maybe = bridge.interruptSession(sessionID, { resume: false });
    if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {});
  } catch {
    // best effort
  }
}

/**
 * Record a failed attempt and advance the candidate cursor past duplicates.
 */
export function markCandidateFailed(state, canon) {
  if (canon) state.tried.add(canon);
  state.candidateIdx += 1;
  skipTriedCandidates(state);
}

/**
 * Copy optional rich fields from a wait-engine result onto a payload.
 */
export function copyExtraFields(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const key of EXTRA_FIELDS) {
    if (source[key] !== undefined) target[key] = source[key];
  }
  return target;
}

export function sessionDir(sessionID) {
  const meta = getSessionMeta(sessionID);
  return meta && typeof meta.dir === 'string' ? meta.dir : null;
}
