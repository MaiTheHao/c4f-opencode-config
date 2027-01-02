// Event-driven bounded wait engine + shared model/attachment/summary helpers.
// Pure ESM, Node/Bun built-ins only. Uses only injected bridge methods so the
// module is fully unit-testable with mock bridges.

import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildQuotaHint, classifyQuotaError } from './quota-handler.js';
import { formatModel, parseModel } from './model-ref.js';
import {
  collectToolBlocks,
  getSessionMeta,
  getToolName,
  recordSessionActivity,
  recordSessionEnd,
  recordSessionLimits,
  recordSessionStep,
} from './session-telemetry.js';

export { formatModel, parseModel };

export const MAX_TRANSIENT_CHECK_ERRORS = 3;

export const WAIT_EVENT_TYPES = [
  'session.idle',
  'session.status',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.tool.started',
  'session.tool.completed',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
  'session.step.started',
  'session.step.ended',
  'session.step.completed',
  'permission.asked',
  'permission.replied',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.instructions.updated',
];

const DEFAULT_WAIT_SECONDS = 45;
const MAX_WAIT_SECONDS = 300;

const HINT_RUNNING =
  "Session is still running. Call opencode_session with action='wait' or action='status' and this sessionID.";
const HINT_PERMISSION =
  "Permission required. Call opencode_session with action='approve' or action='reject' and this sessionID.";
const HINT_ERROR =
  "Check OpenCode service health and retry opencode_session with action='status'.";

const backgroundMaxRunTimers = new Map();

function clearBackgroundMaxRun(sessionID) {
  const timer = backgroundMaxRunTimers.get(sessionID);
  if (timer) {
    clearTimeout(timer);
    backgroundMaxRunTimers.delete(sessionID);
  }
}

export function clearAllBackgroundMaxRunTimers() {
  for (const timer of backgroundMaxRunTimers.values()) {
    clearTimeout(timer);
  }
  backgroundMaxRunTimers.clear();
}

function scheduleBackgroundMaxRun(bridge, sessionID, remainingMs, maxRunSec) {
  clearBackgroundMaxRun(sessionID);
  if (remainingMs <= 0) {
    try {
      if (typeof bridge.interruptSession === 'function') {
        bridge.interruptSession(sessionID, { resume: false }).catch?.(() => {});
      }
    } catch {
      // best effort
    }
    return;
  }
  const timer = setTimeout(() => {
    backgroundMaxRunTimers.delete(sessionID);
    try {
      if (typeof bridge.interruptSession === 'function') {
        const maybe = bridge.interruptSession(sessionID, { resume: false });
        if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {});
      }
    } catch {
      // best effort
    }
  }, Math.min(remainingMs, 2147483647));
  if (typeof timer.unref === 'function') timer.unref();
  backgroundMaxRunTimers.set(sessionID, timer);
  void maxRunSec;
}

// --------------------------------------------------------------------------- //
// Shared helpers
// --------------------------------------------------------------------------- //

export function clampWaitSeconds(value, fallback = DEFAULT_WAIT_SECONDS) {
  let fb = Number(fallback);
  if (!Number.isFinite(fb)) fb = DEFAULT_WAIT_SECONDS;
  fb = Math.min(MAX_WAIT_SECONDS, Math.max(0, fb));
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
  else n = fb;
  if (!Number.isFinite(n)) n = fb;
  return Math.min(MAX_WAIT_SECONDS, Math.max(0, n));
}

export function normalizePermissionPolicy(value) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (v === 'once' || v === 'always' || v === 'reject') return v;
  return 'ask';
}

/**
 * Terminal statuses for a session result (including transport/runtime errors).
 */
export function isSettledStatus(status) {
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'interrupted' ||
    status === 'error'
  );
}

export function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: Boolean(isError),
  };
}

function expandHome(value) {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function attachmentFor(value) {
  const raw = String(value);
  if (/^(file:|data:|media:)/i.test(raw)) {
    return { uri: raw };
  }
  const resolved = path.resolve(expandHome(raw));
  return { uri: pathToFileURL(resolved).href, name: path.basename(resolved) };
}

export function buildFileAttachments(files) {
  if (!files) return [];
  const list = Array.isArray(files) ? files : [files];
  const out = [];
  for (const item of list) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'string') {
      if (!item.trim()) continue;
      out.push(attachmentFor(item));
      continue;
    }
    if (typeof item === 'object') {
      const raw = item.uri ?? item.path ?? item.file;
      if (raw === null || raw === undefined || String(raw).trim() === '') continue;
      const base = attachmentFor(raw);
      if (item.name) out.push({ ...base, name: String(item.name) });
      else out.push(base);
    }
  }
  return out;
}

export function buildSkillAttachments(skills) {
  if (!skills) return [];
  const list = Array.isArray(skills) ? skills : [skills];
  const out = [];
  for (const item of list) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'string') {
      if (!item.trim()) continue;
      out.push({ id: item });
    } else if (typeof item === 'object') {
      const id = item.id ?? item.name;
      if (id !== undefined && id !== null && String(id).trim() !== '') out.push({ id: String(id) });
    }
  }
  return out;
}

export function buildAgentAttachments(agents) {
  if (!agents) return [];
  const list = Array.isArray(agents) ? agents : [agents];
  const out = [];
  for (const item of list) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'string') {
      if (!item.trim()) continue;
      out.push({ name: item });
    } else if (typeof item === 'object') {
      const name = item.name ?? item.id;
      if (name !== undefined && name !== null && String(name).trim() !== '') out.push({ name: String(name) });
    }
  }
  return out;
}

// --------------------------------------------------------------------------- //
// Secret masking & partial-turn extraction
// --------------------------------------------------------------------------- //

const SENSITIVE_KEY_RE =
  /\b(password|passwd|secret|token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?key|access[_-]?key|authorization)\b(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&"']+)/gi;

function preserveQuotesReplacement(m, key, sep, value) {
  const q = value && (value[0] === '"' || value[0] === "'") ? value[0] : '';
  return `${key}${sep}${q}***${q}`;
}

export function maskSecrets(text) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  if (!out) return out;
  // Authorization header values (optionally prefixed with Bearer/Basic/Token).
  out = out.replace(
    /\b(authorization)\b(["']?\s*[:=]\s*)(?:(Bearer|Basic|Token)\s+)?("[^"]*"|'[^']*'|[^\s,;&"']+)/gi,
    (m, key, sep) => `${key}${sep}***`,
  );
  // Standalone Bearer/Basic credentials.
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, (m, scheme) => `${scheme} ***`);
  // key=value / key: value pairs for sensitive keys.
  out = out.replace(SENSITIVE_KEY_RE, preserveQuotesReplacement);
  // Well-known standalone token prefixes.
  out = out.replace(/\bsk-[A-Za-z0-9_-]+/g, '***');
  out = out.replace(/\bghp_[A-Za-z0-9_-]+/g, '***');
  return out;
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function extractPartialTurn(messagesDesc) {
  const messages = Array.isArray(messagesDesc) ? messagesDesc : [];

  let partialText = '';
  let lastMessageID = null;
  if (messages.length > 0 && messages[0] && messages[0].id !== undefined && messages[0].id !== null) {
    lastMessageID = messages[0].id;
  }

  // Latest assistant message with text content blocks (descending input).
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.type !== 'assistant') continue;
    let joined = '';
    if (typeof msg.content === 'string') {
      joined = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      const blocks = [];
      for (const block of msg.content) {
        if (block && block.type === 'text' && typeof block.text === 'string' && block.text) {
          blocks.push(block.text);
        }
      }
      joined = blocks.join('\n').trim();
    }
    if (joined) {
      partialText = joined;
      break;
    }
  }

  const tools = [];
  const seenTools = new Set();
  const addTool = (name) => {
    if (!name || typeof name !== 'string') return;
    if (seenTools.has(name)) return;
    seenTools.add(name);
    tools.push(name);
  };
  // Scan oldest -> newest so completedTools reflects chronological order.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    for (const block of collectToolBlocks(msg)) {
      addTool(getToolName(block));
    }
  }

  return { partialText, completedTools: tools, lastMessageID };
}

export function buildProgressSnapshot(st, now = Date.now()) {
  const s = st && typeof st === 'object' ? st : {};
  const startedAt = typeof s.currentStepStartedAt === 'number' ? s.currentStepStartedAt : null;
  return {
    currentTool: s.currentTool ?? null,
    lastToolSummary: s.lastToolSummary ?? null,
    lastCommandSnippet: s.lastCommandSnippet ?? null,
    elapsedInCurrentStepMs: startedAt ? Math.max(0, now - startedAt) : 0,
    stepsCompleted: typeof s.stepsCompleted === 'number' ? s.stepsCompleted : 0,
    stepCount: typeof s.stepCount === 'number' ? s.stepCount : 0,
    completedTools: Array.isArray(s.completedTools) ? [...s.completedTools] : [],
    recentLogTail: Array.isArray(s.recentLogTail) ? [...s.recentLogTail] : [],
  };
}

export function summarizeTurn(sessionID, messagesDesc) {
  const messages = Array.isArray(messagesDesc) ? messagesDesc : [];
  const idle = messages.find((m) => m && m.type === 'idle') ?? null;
  let lastUserIndex = messages.findIndex((m) => m && m.type === 'user');
  if (lastUserIndex < 0) lastUserIndex = messages.length;
  const recent = messages.slice(0, lastUserIndex);

  const assistantText = (msg) => {
    if (!msg || msg.type !== 'assistant') return '';
    const content = Array.isArray(msg.content) ? msg.content : [];
    const blocks = [];
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string' && block.text) {
        blocks.push(block.text);
      }
    }
    return blocks.join('\n').trim();
  };

  let text = '';
  for (const msg of recent) {
    const joined = assistantText(msg);
    if (joined) {
      text = joined;
      break;
    }
  }
  if (!text) {
    for (const msg of messages) {
      const joined = assistantText(msg);
      if (joined) {
        text = joined;
        break;
      }
    }
  }

  const result = {
    sessionID,
    outcome: idle && idle.outcome !== undefined ? idle.outcome : 'unknown',
    text,
    lastMessageID: messages.length ? messages[0].id ?? null : null,
  };
  if (idle && idle.error) result.error = idle.error;
  return result;
}

export function normalizePermission(raw, fallbackSessionID) {
  const p = raw && typeof raw === 'object' ? raw : {};
  let request = p;
  if (p.permission && typeof p.permission === 'object') request = p.permission;
  else if (p.request && typeof p.request === 'object') request = p.request;
  else if (p.data && typeof p.data === 'object') request = p.data;
  if (request !== p && request.permission && typeof request.permission === 'object') {
    request = request.permission;
  }
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');
  const id = pick(
    request.id,
    request.requestID,
    request.requestId,
    p.requestID,
    p.requestId,
    request.permissionID,
    p.id,
  );
  const sid = pick(
    request.sessionID,
    request.sessionId,
    p.sessionID,
    p.sessionId,
    fallbackSessionID,
  );
  const action = pick(request.action, p.action) ?? 'unknown';
  let resources = pick(request.resources, p.resources);
  if (!Array.isArray(resources)) {
    if (resources === undefined || resources === null || resources === '') resources = [];
    else resources = [resources];
  }
  const message = pick(request.message, p.message) ?? '';
  const out = {
    id: id !== undefined ? id : null,
    action: String(action),
    resources,
    message,
  };
  if (sid !== undefined && sid !== null && sid !== '') out.sessionID = sid;
  return out;
}

export function isSessionActive(active, sessionID) {
  if (!active) return false;
  if (active instanceof Map) return active.has(sessionID);
  if (Array.isArray(active)) {
    return active.some((entry) => {
      if (typeof entry === 'string') return entry === sessionID;
      if (entry && typeof entry === 'object') {
        return (entry.id ?? entry.sessionID ?? entry.sessionId) === sessionID;
      }
      return false;
    });
  }
  if (typeof active === 'object') {
    if (!Object.prototype.hasOwnProperty.call(active, sessionID)) return false;
    const val = active[sessionID];
    return Boolean(val);
  }
  return false;
}

function inboxHasItems(inbox) {
  if (!inbox) return false;
  if (Array.isArray(inbox)) return inbox.length > 0;
  if (typeof inbox === 'object') {
    if (Array.isArray(inbox.items)) return inbox.items.length > 0;
    if (Array.isArray(inbox.data)) return inbox.data.length > 0;
    if (typeof inbox.count === 'number') return inbox.count > 0;
    return Object.keys(inbox).length > 0;
  }
  return false;
}

function statusFromOutcome(outcome, error) {
  const o = String(outcome ?? '').trim().toLowerCase();
  if (o === 'succeeded' || o === 'success' || o === 'completed') return 'succeeded';
  if (o === 'failed' || o === 'failure' || o === 'error') return 'failed';
  if (o === 'interrupted' || o === 'cancelled' || o === 'canceled' || o === 'aborted') {
    return 'interrupted';
  }
  if (error) return 'failed';
  return 'succeeded';
}

function extractToolName(payload) {
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const candidates = [
    pick(payload?.tool),
    pick(payload?.toolName),
    pick(payload?.name),
    pick(payload?.tool?.name),
    pick(payload?.call?.name),
    pick(payload?.call?.tool),
  ];
  return candidates.find(Boolean) ?? 'tool';
}

function flattenToolDetail(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') return value.trim() ? value : null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => flattenToolDetail(item))
      .filter((item) => item !== null && item !== '');
    return parts.length ? parts.join(' ') : null;
  }
  if (typeof value === 'object') {
    const inner =
      value.command ??
      value.cmd ??
      value.path ??
      value.file ??
      value.filePath ??
      value.filepath ??
      value.pattern ??
      value.query ??
      value.url;
    if (inner !== undefined && inner !== null && inner !== '') return flattenToolDetail(inner);
    const json = safeStringify(value);
    return json && json !== '{}' ? json : null;
  }
  return null;
}

function extractToolDetail(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const candidates = [
    p.command,
    p.cmd,
    p.args,
    p.arguments,
    p.input,
    p.params,
    p.path,
    p.file,
    p.filePath,
    p.filepath,
    p.pattern,
    p.query,
    p.url,
    p.tool?.command,
    p.tool?.cmd,
    p.tool?.args,
    p.tool?.input,
    p.call?.arguments,
    p.call?.input,
    p.call?.args,
    p.data?.command,
    p.data?.args,
  ];
  for (const candidate of candidates) {
    const detail = flattenToolDetail(candidate);
    if (detail) return detail;
  }
  return null;
}

function extractCommandSnippet(payload) {
  const candidates = [
    payload?.command,
    payload?.cmd,
    payload?.args?.command,
    payload?.input?.command,
    payload?.tool?.command,
    payload?.call?.arguments?.command,
    typeof payload?.args === 'string' ? payload.args : null,
    typeof payload?.input === 'string' ? payload.input : null,
  ];
  const raw = candidates.find((value) => typeof value === 'string' && value.trim() !== '');
  if (!raw) return null;
  return maskSecrets(raw).slice(0, 160);
}

function summarizeToolActivity(toolName, payload, previous = null) {
  const name = (typeof toolName === 'string' && toolName.trim()) || 'tool';
  const detail = extractToolDetail(payload);
  if (
    !detail &&
    previous &&
    (previous === name ||
      String(previous).startsWith(`${name}:`) ||
      String(previous).startsWith(`${name} `))
  ) {
    return previous;
  }
  const raw = detail ? `${name}: ${detail}` : name;
  return maskSecrets(raw).slice(0, 160);
}

function mergeCompletedTools(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const name = typeof item === 'string' ? item.trim() : '';
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function errorMessage(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * True when a bridge check error is fatal rather than transient: any HTTP 4xx
 * error except 408 (timeout) and 429 (rate limit), or an error message that
 * clearly indicates a dead/missing/unauthorized session.
 */
export function isFatalBridgeError(err) {
  if (!err) return false;
  if (typeof err === 'object') {
    const candidates = [
      err.status,
      err.statusCode,
      err.response?.status,
      err.body?.status,
      err.data?.status,
    ];
    for (const raw of candidates) {
      let status = null;
      if (typeof raw === 'number' && Number.isFinite(raw)) status = raw;
      else if (typeof raw === 'string' && /^\d{3}$/.test(raw.trim())) status = Number(raw.trim());
      if (status === null) continue;
      if (status === 408 || status === 429) return false;
      if (status >= 400 && status <= 499) return true;
    }
  }
  const msg = typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : '';
  if (msg && /\b(?:404|not found|unauthorized|forbidden)\b/i.test(msg)) return true;
  return false;
}

function withLabel(result, label) {
  if (label !== undefined && label !== null && String(label) !== '') {
    result.label = label;
  }
  return result;
}

function makeRunningResult({
  sessionID,
  sid,
  label,
  elapsedMs = 0,
  pendingPermissions = [],
  lastActivity = null,
  hint,
  progressSnapshot,
  state,
}) {
  const result = {
    sessionID: sessionID ?? sid,
    status: 'running',
    elapsedMs,
    text: '',
    lastMessageID: null,
    pendingPermissions: Array.isArray(pendingPermissions) ? pendingPermissions : [],
    error: null,
    hint: hint || HINT_RUNNING,
    lastActivity: lastActivity ?? null,
    progressSnapshot: progressSnapshot ?? buildProgressSnapshot(state),
    approvedPermissions: [],
  };
  return withLabel(result, label);
}

// --------------------------------------------------------------------------- //
// Main bounded wait
// --------------------------------------------------------------------------- //

export async function waitForSessions(options = {}) {
  const {
    bridge,
    sessionIDs: rawSessionIDs = [],
    sinceBySession = {},
    waitSeconds = DEFAULT_WAIT_SECONDS,
    permissionPolicy = 'ask',
    permissionEvaluator,
    onProgress,
    signal: externalSignal,
    labels = {},
    reconcileMs = 10000,
    heartbeatMs = 5000,
    maxRunSeconds,
    idleTimeoutSeconds,
    maxSteps,
    limits = null,
    limitsBySession = null,
    startedAtBySession = null,
    returnOnFirstDone = false,
  } = options || {};

  if (!bridge || typeof bridge !== 'object') {
    throw new Error('waitForSessions requires a bridge');
  }

  const ids = [];
  const seen = new Set();
  for (const raw of Array.isArray(rawSessionIDs) ? rawSessionIDs : []) {
    if (raw === undefined || raw === null) continue;
    const sid = String(raw);
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    ids.push(sid);
  }
  if (ids.length === 0) throw new Error('sessionIDs must contain at least one session ID');

  const multi = ids.length > 1;
  const total = clampWaitSeconds(waitSeconds);
  const policy = normalizePermissionPolicy(permissionPolicy);
  const startTime = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startTime);

  const parsePositiveNumber = (value) => {
    let n;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
    else return null;
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const limitOptions = limits && typeof limits === 'object' ? limits : {};
  const maxRunSec = parsePositiveNumber(limitOptions.maxRunSeconds ?? maxRunSeconds);
  const idleTimeoutSec = parsePositiveNumber(
    limitOptions.idleTimeoutSeconds ?? idleTimeoutSeconds,
  );
  const maxStepsParsed = parsePositiveNumber(limitOptions.maxSteps ?? maxSteps);
  const lookupSessionOption = (source, sid) => {
    if (!source) return undefined;
    if (source instanceof Map) return source.get(sid);
    if (typeof source === 'object') return source[sid];
    return undefined;
  };
  const resolveSessionLimits = (sid) => {
    const raw = lookupSessionOption(limitsBySession, sid);
    const stored = getSessionMeta(sid)?.limits;
    const limit = raw && typeof raw === 'object' ? raw : {};
    const storedLimits = stored && typeof stored === 'object' ? stored : {};
    const runSec =
      parsePositiveNumber(limit.maxRunSeconds) ??
      parsePositiveNumber(storedLimits.maxRunSeconds) ??
      maxRunSec;
    const idleSec =
      parsePositiveNumber(limit.idleTimeoutSeconds) ??
      parsePositiveNumber(storedLimits.idleTimeoutSeconds) ??
      idleTimeoutSec;
    const stepsParsed =
      parsePositiveNumber(limit.maxSteps) ??
      parsePositiveNumber(storedLimits.maxSteps) ??
      maxStepsParsed;
    let stepsLimit = null;
    if (stepsParsed !== null) {
      const floored = Math.floor(stepsParsed);
      if (floored >= 1) stepsLimit = floored;
    }
    if (runSec !== null || idleSec !== null || stepsLimit !== null) {
      recordSessionLimits(sid, {
        maxRunSeconds: runSec,
        idleTimeoutSeconds: idleSec,
        maxSteps: stepsLimit,
      });
    }
    return {
      maxRunSec: runSec,
      maxRunMs: runSec !== null ? Math.max(1, Math.round(runSec * 1000)) : null,
      idleTimeoutSec: idleSec,
      idleTimeoutMs: idleSec !== null ? Math.max(1, Math.round(idleSec * 1000)) : null,
      maxStepsLimit: stepsLimit,
    };
  };

  const evaluatePermission = (st, perm) => {
    let decision = policy;
    let reason = null;
    if (typeof permissionEvaluator === 'function') {
      try {
        const res = permissionEvaluator(perm, st.sid);
        if (typeof res === 'string') {
          const normalized = res.trim().toLowerCase();
          if (
            normalized === 'once' ||
            normalized === 'always' ||
            normalized === 'reject' ||
            normalized === 'ask'
          ) {
            decision = normalized;
          }
        } else if (res && typeof res === 'object') {
          const rawDecision =
            typeof res.decision === 'string' ? res.decision.trim().toLowerCase() : '';
          if (
            rawDecision === 'once' ||
            rawDecision === 'always' ||
            rawDecision === 'reject' ||
            rawDecision === 'ask'
          ) {
            decision = rawDecision;
          }
          if (res.reason !== undefined && res.reason !== null) reason = res.reason;
        }
      } catch {
        // Evaluator errors fall back to the configured permission policy.
      }
    }
    return { decision, reason };
  };
  const labelOf = (sid) => {
    if (!labels || typeof labels !== 'object') return undefined;
    const value = labels[sid];
    return value === undefined || value === null || value === '' ? undefined : value;
  };

  const formatFinal = (results, elapsedMs) => {
    for (const r of results) {
      if (r && !Array.isArray(r.approvedPermissions)) r.approvedPermissions = [];
    }
    if (!multi) return results[0];
    const summary = {
      total: results.length,
      succeeded: 0,
      failed: 0,
      interrupted: 0,
      running: 0,
      permission_required: 0,
      error: 0,
    };
    for (const r of results) {
      if (summary[r.status] !== undefined) summary[r.status] += 1;
      else summary.error += 1;
    }
    let status;
    if (results.length > 0 && results.every((r) => r.status === 'succeeded')) {
      status = 'succeeded';
    } else if (
      results.length > 0 &&
      results.every((r) => r.status === 'running' || r.status === 'permission_required')
    ) {
      status = 'running';
    } else {
      status = 'partial';
    }
    return { status, results, elapsedMs, summary };
  };

  // waitSeconds === 0: immediate fire-and-return, no subscription.
  if (total === 0) {
    const results = ids.map((sid) =>
      makeRunningResult({ sid, label: labelOf(sid), elapsedMs: 0 }),
    );
    return formatFinal(results, 0);
  }

  // External signal already aborted: return immediately without subscribing.
  if (externalSignal?.aborted) {
    const results = ids.map((sid) =>
      makeRunningResult({ sid, label: labelOf(sid), elapsedMs: elapsed() }),
    );
    return formatFinal(results, elapsed());
  }

  const waitMs = Math.max(1, Math.round(total * 1000));
  const ac = new AbortController();
  let finished = false;
  let finishKind = null;
  let resolveFinish = null;
  const finishPromise = new Promise((resolve) => {
    resolveFinish = resolve;
  });

  let iterator = null;
  let abortListener = null;
  let timeoutTimer = null;
  let heartbeatTimer = null;
  let reconcileTimer = null;
  let idleTimer = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  const limitTimers = new Set();
  const fastRecheckTimers = new Map();
  const clearFastRecheck = (sid) => {
    const timer = fastRecheckTimers.get(sid);
    if (timer) {
      clearTimeout(timer);
      fastRecheckTimers.delete(sid);
    }
  };
  const clearAllFastRechecks = () => {
    for (const timer of fastRecheckTimers.values()) clearTimeout(timer);
    fastRecheckTimers.clear();
  };

  const stateBySid = new Map();
  for (const sid of ids) {
    const rawSince = sinceBySession && typeof sinceBySession === 'object' ? sinceBySession[sid] : undefined;
    let sinceNum;
    if (typeof rawSince === 'number' && Number.isFinite(rawSince)) sinceNum = rawSince;
    else if (
      typeof rawSince === 'string' &&
      rawSince.trim() !== '' &&
      Number.isFinite(Number(rawSince))
    ) {
      sinceNum = Number(rawSince);
    }
    const resolvedLimits = resolveSessionLimits(sid);
    const meta = getSessionMeta(sid);
    const rawStartedAt = lookupSessionOption(startedAtBySession, sid);
    const parsedStartedAt =
      typeof rawStartedAt === 'number' && Number.isFinite(rawStartedAt)
        ? rawStartedAt
        : typeof meta?.startedAt === 'number' && Number.isFinite(meta.startedAt)
          ? meta.startedAt
          : startTime;
    const rawLastActivity = meta?.lastActivityAt;
    const lastActivityAt =
      typeof rawLastActivity === 'number' && Number.isFinite(rawLastActivity)
        ? rawLastActivity
        : parsedStartedAt;
    stateBySid.set(sid, {
      sid,
      label: labelOf(sid),
      since: sinceNum,
      settled: false,
      result: null,
      pendingPermissions: [],
      lastActivity: null,
      lastActivityAt,
      sessionStartedAt: parsedStartedAt,
      ...resolvedLimits,
      repliedIds: new Set(),
      inFlightReplyIds: new Set(),
      consecutiveCheckErrors: 0,
      _checkCycleFailed: false,
      checking: null,
      recheck: false,
      currentTool: null,
      lastToolSummary: null,
      lastCommandSnippet: null,
      currentStepStartedAt: null,
      stepsCompleted: 0,
      stepCount:
        typeof meta?.stepCount === 'number' && Number.isFinite(meta.stepCount)
          ? meta.stepCount
          : 0,
      completedTools: [],
      recentLogTail: [],
      guardRejections: [],
      approvedPermissions: [],
      limitEnforced: false,
    });
  }
  let unsettledCount = ids.length;

  const emitProgress = (message) => {
    if (finished) return;
    if (typeof onProgress !== 'function') return;
    const progress = Number(Math.min(total, elapsed() / 1000).toFixed(3));
    try {
      const maybe = onProgress({ progress, total, message: String(message ?? '') });
      if (maybe && typeof maybe.then === 'function') maybe.catch(() => {});
    } catch {
      // Progress callbacks must never break the wait.
    }
  };

  const pushLogTail = (st, text) => {
    if (!st) return;
    const masked = maskSecrets(String(text ?? '')).trim();
    if (!masked) return;
    if (!Array.isArray(st.recentLogTail)) st.recentLogTail = [];
    st.recentLogTail.push(masked);
    if (st.recentLogTail.length > 10) {
      st.recentLogTail.splice(0, st.recentLogTail.length - 10);
    }
  };

  const recordCompletedTool = (st, toolName) => {
    if (!st) return;
    const name = typeof toolName === 'string' && toolName.trim() ? toolName.trim() : 'tool';
    if (!Array.isArray(st.completedTools)) st.completedTools = [];
    st.completedTools.push(name);
    if (st.completedTools.length > 50) {
      st.completedTools.splice(0, st.completedTools.length - 50);
    }
  };

  const recordApprovedPermission = (st, perm, decision) => {
    if (!st || !perm) return;
    if (decision !== 'once' && decision !== 'always') return;
    let targetStr = '';
    if (Array.isArray(perm.resources) && perm.resources.length > 0) {
      targetStr = perm.resources.join(', ');
    } else if (perm.message !== undefined && perm.message !== null) {
      targetStr = String(perm.message);
    }
    const entry = {
      id: perm.id ?? null,
      tool: perm.action ?? 'unknown',
      target: maskSecrets(targetStr).slice(0, 160),
      decision,
      timestamp: Date.now(),
    };
    if (!Array.isArray(st.approvedPermissions)) st.approvedPermissions = [];
    st.approvedPermissions.push(entry);
    if (st.approvedPermissions.length > 100) {
      st.approvedPermissions.splice(0, st.approvedPermissions.length - 100);
    }
  };

  const cleanup = () => {
    for (const timer of limitTimers) {
      clearTimeout(timer);
    }
    limitTimers.clear();
    clearAllFastRechecks();
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (externalSignal && abortListener) {
      try {
        externalSignal.removeEventListener('abort', abortListener);
      } catch {
        // ignore
      }
      abortListener = null;
    }
    try {
      ac.abort();
    } catch {
      // ignore
    }
    if (iterator && typeof iterator.return === 'function') {
      try {
        const maybe = iterator.return();
        if (maybe && typeof maybe.then === 'function') maybe.catch(() => {});
      } catch {
        // ignore
      }
    }
  };

  const requestFinish = (kind) => {
    if (finished) return;
    finishKind = kind;
    finished = true;
    cleanup();
    if (resolveFinish) resolveFinish(kind);
  };

  const withSessionExtras = (result, st) => {
    if (!result || typeof result !== 'object') return result;
    if (!result.progressSnapshot) result.progressSnapshot = buildProgressSnapshot(st);
    if (st && Array.isArray(st.guardRejections) && st.guardRejections.length > 0) {
      result.guardRejections = st.guardRejections.map((r) => ({ ...r }));
    }
    if (st && Array.isArray(st.approvedPermissions)) {
      result.approvedPermissions = st.approvedPermissions.map((r) => ({ ...r }));
    } else if (!Array.isArray(result.approvedPermissions)) {
      result.approvedPermissions = [];
    }
    return result;
  };

  const makePermissionResult = (st, pendingPermissions) => {
    const result = {
      sessionID: st.sid,
      status: 'permission_required',
      elapsedMs: elapsed(),
      text: '',
      lastMessageID: null,
      pendingPermissions,
      error: null,
      hint: HINT_PERMISSION,
      lastActivity: st.lastActivity,
      progressSnapshot: buildProgressSnapshot(st),
      approvedPermissions: Array.isArray(st.approvedPermissions)
        ? st.approvedPermissions.map((r) => ({ ...r }))
        : [],
    };
    return withLabel(result, st.label);
  };

  const makeErrorResult = (st, message) => {
    const result = {
      sessionID: st.sid,
      status: 'error',
      elapsedMs: elapsed(),
      text: '',
      lastMessageID: null,
      pendingPermissions: Array.isArray(st.pendingPermissions) ? st.pendingPermissions : [],
      error: message || 'Unknown error',
      hint: HINT_ERROR,
      lastActivity: st.lastActivity,
      approvedPermissions: Array.isArray(st.approvedPermissions)
        ? st.approvedPermissions.map((r) => ({ ...r }))
        : [],
    };
    return withLabel(result, st.label);
  };

  const settleSession = (st, result) => {
    if (st.settled || finished) return false;
    st.settled = true;
    clearFastRecheck(st.sid);
    clearBackgroundMaxRun(st.sid);
    if (result && (result.status === 'failed' || result.status === 'error')) {
      const info = classifyQuotaError(result.error ?? result.hint ?? result);
      if (info.isQuotaError) {
        result.quotaExceeded = true;
        result.errorCode = info.kind;
        result.retryAfterSeconds = info.retryAfterSeconds;
        result.hint = buildQuotaHint(info);
      }
    }
    if (result && isSettledStatus(result.status)) {
      recordSessionEnd(st.sid, Date.now());
    }
    withSessionExtras(result, st);
    withLabel(result, st.label);
    st.result = result;
    unsettledCount -= 1;
    if (
      result.status === 'succeeded' ||
      result.status === 'failed' ||
      result.status === 'interrupted'
    ) {
      emitProgress('session idle');
    } else if (result.status === 'permission_required') {
      const first = Array.isArray(result.pendingPermissions) ? result.pendingPermissions[0] : null;
      emitProgress(`permission requested: ${first?.action ?? 'permission'}`);
    } else if (result.status === 'error') {
      emitProgress(`error: ${result.error ?? 'unknown'}`);
    }
    if (multi && returnOnFirstDone) requestFinish('first_done');
    else if (unsettledCount <= 0) requestFinish('done');
    return true;
  };

  const enforceLimit = async (st, reason, message) => {
    if (!st || st.settled || finished || st.limitEnforced) return;
    st.limitEnforced = true;
    pushLogTail(st, `limit exceeded: ${reason}`);
    try {
      if (typeof bridge.interruptSession === 'function') {
        await bridge.interruptSession(st.sid, { resume: false });
      }
    } catch {
      // Best-effort interrupt; continue gathering the partial turn.
    }
    let partial = { partialText: '', completedTools: [], lastMessageID: null };
    try {
      if (typeof bridge.getMessages === 'function') {
        const messages = await bridge.getMessages(st.sid, { order: 'desc', limit: 20 });
        partial = extractPartialTurn(messages);
      }
    } catch {
      // Best-effort partial turn; fall back to progress state only.
    }
    if (st.settled || finished) return;
    const partialText = typeof partial.partialText === 'string' ? partial.partialText : '';
    const mergedTools = mergeCompletedTools(st.completedTools, partial.completedTools);
    st.completedTools = mergedTools.slice(-50);
    const result = {
      sessionID: st.sid,
      status: 'interrupted',
      outcome: 'interrupted',
      interruptedReason: reason,
      elapsedMs: elapsed(),
      text: partialText,
      partialText,
      completedTools: mergedTools,
      lastMessageID: partial.lastMessageID ?? null,
      progressSnapshot: buildProgressSnapshot(st),
      pendingPermissions: Array.isArray(st.pendingPermissions) ? st.pendingPermissions : [],
      error: message || `limit exceeded: ${reason}`,
      hint: null,
      lastActivity: st.lastActivity,
    };
    settleSession(st, result);
  };

  const performReply = async (st, perm, decision = policy, reason = null) => {
    if (!perm || perm.id === null || perm.id === undefined) return false;
    if (st.repliedIds.has(perm.id)) return false;
    if (!(st.inFlightReplyIds instanceof Set)) st.inFlightReplyIds = new Set();
    if (st.inFlightReplyIds.has(perm.id)) return false;
    st.inFlightReplyIds.add(perm.id);
    const effective = decision || policy;
    try {
      if (typeof bridge.replyPermission === 'function') {
        await bridge.replyPermission(st.sid, perm.id, effective);
      }
    } catch {
      // Failed auto-reply: clear in-flight tracking so the next reconcile retries
      // cleanly without recording the permission as replied/approved/rejected.
      st.inFlightReplyIds.delete(perm.id);
      return false;
    }
    st.inFlightReplyIds.delete(perm.id);
    st.repliedIds.add(perm.id);
    st.lastActivity = `permission ${effective}: ${perm.action}`;
    st.lastActivityAt = Date.now();
    emitProgress(`permission ${effective}: ${perm.action}`);
    if (effective === 'reject') {
      if (!Array.isArray(st.guardRejections)) st.guardRejections = [];
      st.guardRejections.push({
        id: perm.id,
        action: perm.action,
        resources: Array.isArray(perm.resources) ? [...perm.resources] : [],
        reason: reason ?? null,
      });
      pushLogTail(st, `permission rejected: ${perm.action}`);
    } else {
      recordApprovedPermission(st, perm, effective);
      pushLogTail(st, `permission ${effective}: ${perm.action}`);
    }
    return true;
  };

  const scheduleFastRecheck = (st) => {
    if (!st || st.settled || finished) return;
    if (fastRecheckTimers.has(st.sid)) return;
    const baseReconcile =
      typeof reconcileMs === 'number' && Number.isFinite(reconcileMs) && reconcileMs > 0
        ? reconcileMs
        : 10000;
    const delayMs = Math.min(500, Math.max(20, Math.floor(baseReconcile / 4)));
    const timer = setTimeout(() => {
      fastRecheckTimers.delete(st.sid);
      if (st.settled || finished) return;
      checkCompletion(st.sid).catch(() => {});
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    fastRecheckTimers.set(st.sid, timer);
  };

  const recordTransientCheckError = (st, err) => {
    if (!st || st.settled || finished) return;
    if (isFatalBridgeError(err)) {
      // Fatal 4xx / missing-session errors must settle immediately; retrying
      // can never recover and would mask dead sessions behind a timeout.
      settleSession(st, makeErrorResult(st, errorMessage(err)));
      return;
    }
    const prev = Number.isFinite(st.consecutiveCheckErrors)
      ? st.consecutiveCheckErrors
      : 0;
    st.consecutiveCheckErrors = prev + 1;
    if (st.consecutiveCheckErrors >= MAX_TRANSIENT_CHECK_ERRORS) {
      settleSession(st, makeErrorResult(st, errorMessage(err)));
      return;
    }
    // Transient failures get a fast bounded recheck so recovery/settlement
    // happens within ~1.5s instead of waiting for the next reconcile interval.
    scheduleFastRecheck(st);
  };

  const runCheck = async (st) => {
    const sid = st.sid;
    const isStopped = () => st.settled || finished;
    if (isStopped()) return;
    st._checkCycleFailed = false;
    const callBridge = async (fn) => {
      try {
        const value = await fn();
        return { ok: true, value };
      } catch (err) {
        st._checkCycleFailed = true;
        recordTransientCheckError(st, err);
        return { ok: false, value: undefined };
      }
    };

    // 1. Pending permissions (checked first so permission_required wins over active).
    let permsRaw = [];
    if (typeof bridge.listPermissions === 'function') {
      try {
        permsRaw = await bridge.listPermissions(sid);
      } catch {
        if (isStopped()) return;
        permsRaw = [];
      }
    }
    if (isStopped()) return;
    if (!Array.isArray(permsRaw)) {
      if (Array.isArray(permsRaw?.items)) permsRaw = permsRaw.items;
      else if (Array.isArray(permsRaw?.data)) permsRaw = permsRaw.data;
      else permsRaw = [];
    }
    const perms = permsRaw
      .map((p) => normalizePermission(p, sid))
      .filter(
        (p) =>
          p &&
          (p.sessionID === undefined || p.sessionID === null || p.sessionID === sid),
      );
    st.pendingPermissions = perms;
    if (perms.length > 0) {
      const askPerms = [];
      for (const perm of perms) {
        const { decision, reason } = evaluatePermission(st, perm);
        if (decision === 'ask') {
          askPerms.push(perm);
          continue;
        }
        if (perm.id === null || perm.id === undefined) continue;
        if (!st.repliedIds.has(perm.id)) {
          const replied = await performReply(st, perm, decision, reason);
          if (isStopped()) return;
          if (!replied) return;
        }
      }
      if (askPerms.length > 0) {
        const first = askPerms[0];
        st.lastActivity = `permission requested: ${first.action}`;
        st.lastActivityAt = Date.now();
        pushLogTail(st, `permission requested: ${first.action}`);
        emitProgress(`permission requested: ${first.action}`);
        settleSession(st, makePermissionResult(st, askPerms));
        return;
      }
    }

    // 2. Active map must not contain the session.
    if (typeof bridge.getActiveSessions === 'function') {
      const res = await callBridge(() => bridge.getActiveSessions());
      if (isStopped()) return;
      if (!res.ok) return;
      if (isSessionActive(res.value, sid)) return;
    }

    // 3. Inbox must be empty.
    if (typeof bridge.getInbox === 'function') {
      const res = await callBridge(() => bridge.getInbox(sid));
      if (isStopped()) return;
      if (!res.ok) return;
      if (inboxHasItems(res.value)) return;
    }

    // 4. Newest message must be an idle marker (optionally newer than baseline).
    if (typeof bridge.getMessages !== 'function') return;
    const msgRes = await callBridge(() =>
      bridge.getMessages(sid, { order: 'desc', limit: 20 }),
    );
    if (isStopped()) return;
    if (!msgRes.ok) return;
    const messages = msgRes.value;
    if (!Array.isArray(messages) || messages.length === 0) return;
    const newest = messages[0];
    if (!newest || newest.type !== 'idle') return;
    if (st.since) {
      const rawCreated = newest?.time?.created;
      let created = 0;
      if (typeof rawCreated === 'number' && Number.isFinite(rawCreated)) created = rawCreated;
      else if (
        typeof rawCreated === 'string' &&
        rawCreated.trim() !== '' &&
        Number.isFinite(Number(rawCreated))
      ) {
        created = Number(rawCreated);
      }
      if (created < st.since) return;
    }

    // 5. Re-check active/inbox once to avoid concluding during a handoff gap.
    if (typeof bridge.getActiveSessions === 'function') {
      const res = await callBridge(() => bridge.getActiveSessions());
      if (isStopped()) return;
      if (!res.ok) return;
      if (isSessionActive(res.value, sid)) return;
    }
    if (typeof bridge.getInbox === 'function') {
      const res = await callBridge(() => bridge.getInbox(sid));
      if (isStopped()) return;
      if (!res.ok) return;
      if (inboxHasItems(res.value)) return;
    }

    const summary = summarizeTurn(sid, messages);
    const result = {
      sessionID: sid,
      status: statusFromOutcome(summary.outcome, summary.error),
      outcome: summary.outcome,
      elapsedMs: elapsed(),
      text: summary.text ?? '',
      lastMessageID: summary.lastMessageID ?? null,
      pendingPermissions: [],
      error: summary.error ?? null,
      hint: null,
      lastActivity: st.lastActivity,
    };
    settleSession(st, result);
  };

  const checkCompletion = (sid) => {
    const st = stateBySid.get(sid);
    if (!st || st.settled || finished) return Promise.resolve();
    if (st.checking) {
      st.recheck = true;
      return st.checking;
    }
    st.checking = (async () => {
      try {
        do {
          st.recheck = false;
          if (st.settled || finished) break;
          await runCheck(st);
          if (!st._checkCycleFailed && !st.settled && !finished) {
            st.consecutiveCheckErrors = 0;
          }
        } while (st.recheck && !st.settled && !finished);
      } catch (err) {
        if (!st.settled && !finished && !ac.signal.aborted) {
          settleSession(st, makeErrorResult(st, errorMessage(err)));
        }
      } finally {
        st.checking = null;
      }
    })();
    return st.checking;
  };

  const handlePermissionAsked = (perm, sid) => {
    const st = stateBySid.get(sid);
    if (!st || st.settled || finished) return;
    st.consecutiveCheckErrors = 0;
    const action = perm?.action ?? 'permission';
    st.lastActivity = `permission requested: ${action}`;
    st.lastActivityAt = Date.now();
    pushLogTail(st, `permission requested: ${action}`);
    emitProgress(`permission requested: ${action}`);
    if (!perm || perm.id === null || perm.id === undefined) {
      checkCompletion(sid).catch(() => {});
      return;
    }
    const { decision, reason } = evaluatePermission(st, perm);
    if (decision === 'ask') {
      const existing = Array.isArray(st.pendingPermissions) ? st.pendingPermissions : [];
      const merged = existing.some((p) => p && p.id === perm.id) ? existing : [perm, ...existing];
      st.pendingPermissions = merged;
      settleSession(st, makePermissionResult(st, merged));
      return;
    }
    performReply(st, perm, decision, reason)
      .then(() => {
        if (!st.settled && !finished) checkCompletion(sid).catch(() => {});
      })
      .catch(() => {});
  };

  const handleEvent = (evt) => {
    if (!evt || finished) return;
    const payload =
      evt.data && typeof evt.data === 'object'
        ? evt.data
        : evt.properties && typeof evt.properties === 'object'
          ? evt.properties
          : evt;
    const type = typeof evt.type === 'string' ? evt.type : typeof payload?.type === 'string' ? payload.type : '';
    if (!type) return;
    const rawSid =
      payload?.sessionID ?? payload?.sessionId ?? payload?.session_id ?? evt.sessionID ?? evt.sessionId;
    const sid = rawSid !== undefined && rawSid !== null && rawSid !== '' ? String(rawSid) : null;

    if (type === 'permission.asked') {
      const perm = normalizePermission(payload, sid ?? undefined);
      const targetSid = perm.sessionID ?? sid;
      if (!targetSid) return;
      handlePermissionAsked(perm, String(targetSid));
      return;
    }
    if (type === 'permission.replied') {
      if (!sid) return;
      const st = stateBySid.get(sid);
      if (!st || st.settled) return;
      st.consecutiveCheckErrors = 0;
      const perm = normalizePermission(payload, sid);
      st.lastActivity = `permission replied${perm.action && perm.action !== 'unknown' ? `: ${perm.action}` : ''}`;
      st.lastActivityAt = Date.now();
      recordSessionActivity(sid, st.lastActivityAt);
      pushLogTail(st, st.lastActivity);
      emitProgress(st.lastActivity);
      return;
    }

    if (!sid) return;
    const st = stateBySid.get(sid);
    if (!st || st.settled) return;
    st.consecutiveCheckErrors = 0;
    const now = Date.now();
    st.lastActivityAt = now;
    recordSessionActivity(sid, now);

    switch (type) {
      case 'session.idle': {
        st.lastActivity = 'session idle';
        pushLogTail(st, 'session idle');
        emitProgress('session idle');
        checkCompletion(sid).catch(() => {});
        return;
      }
      case 'session.status': {
        const rawStatus = payload?.status;
        let statusStr = '';
        if (typeof rawStatus === 'string') statusStr = rawStatus;
        else if (rawStatus && typeof rawStatus === 'object') {
          statusStr = String(rawStatus.type ?? rawStatus.status ?? rawStatus.state ?? '');
        } else if (typeof payload?.state === 'string') statusStr = payload.state;
        const isIdle = payload?.idle === true || statusStr.toLowerCase().includes('idle');
        if (isIdle) {
          st.lastActivity = 'session idle';
          pushLogTail(st, 'session idle');
          emitProgress('session idle');
          checkCompletion(sid).catch(() => {});
        } else if (statusStr) {
          st.lastActivity = `status: ${statusStr}`;
          pushLogTail(st, st.lastActivity);
          emitProgress(`status: ${statusStr}`);
        }
        return;
      }
      case 'session.execution.started': {
        st.lastActivity = 'execution started';
        pushLogTail(st, st.lastActivity);
        emitProgress('execution started');
        return;
      }
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        const suffix = type.slice('session.execution.'.length);
        st.lastActivity = `execution ${suffix}`;
        pushLogTail(st, st.lastActivity);
        emitProgress(`execution ${suffix}`);
        checkCompletion(sid).catch(() => {});
        return;
      }
      case 'session.step.started': {
        st.stepCount += 1;
        recordSessionStep(sid, st.stepCount);
        st.currentStepStartedAt = now;
        st.lastActivity = 'step started';
        pushLogTail(st, 'step started');
        emitProgress('step started');
        if (st.maxStepsLimit !== null && st.stepCount > st.maxStepsLimit) {
          enforceLimit(st, 'max_steps', `maxSteps reached (${st.maxStepsLimit})`).catch(() => {});
        }
        return;
      }
      case 'session.step.ended':
      case 'session.step.completed': {
        st.stepsCompleted += 1;
        st.currentStepStartedAt = null;
        st.lastActivity = 'step completed';
        pushLogTail(st, 'step completed');
        emitProgress('step completed');
        return;
      }
      case 'session.tool.called':
      case 'session.tool.started': {
        const toolName = extractToolName(payload);
        st.currentTool = toolName;
        if (st.currentStepStartedAt === null) st.currentStepStartedAt = now;
        const snippet = extractCommandSnippet(payload);
        if (snippet) st.lastCommandSnippet = snippet;
        st.lastToolSummary = summarizeToolActivity(toolName, payload, st.lastToolSummary);
        st.lastActivity = `tool: ${toolName}`;
        pushLogTail(st, `tool started: ${st.lastToolSummary}`);
        emitProgress(`tool: ${toolName}`);
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed':
      case 'session.tool.completed': {
        const toolName = extractToolName(payload);
        st.currentTool = null;
        const snippet = extractCommandSnippet(payload);
        if (snippet) st.lastCommandSnippet = snippet;
        st.lastToolSummary = summarizeToolActivity(toolName, payload, st.lastToolSummary);
        recordCompletedTool(st, toolName);
        st.lastActivity = `tool: ${toolName}`;
        const suffix = type.slice('session.tool.'.length);
        pushLogTail(st, `tool ${suffix}: ${st.lastToolSummary}`);
        emitProgress(`tool ${suffix}: ${toolName}`);
        return;
      }
      case 'session.tool.progress': {
        const toolName = extractToolName(payload);
        if (!st.currentTool) st.currentTool = toolName;
        if (st.currentStepStartedAt === null) st.currentStepStartedAt = now;
        const snippet = extractCommandSnippet(payload);
        if (snippet) st.lastCommandSnippet = snippet;
        st.lastToolSummary = summarizeToolActivity(toolName, payload, st.lastToolSummary);
        st.lastActivity = `tool: ${toolName}`;
        pushLogTail(st, `tool progress: ${st.lastToolSummary}`);
        emitProgress(`tool progress: ${toolName}`);
        return;
      }
      case 'session.inbox.enqueued':
      case 'session.inbox.delivered': {
        st.lastActivity = type === 'session.inbox.enqueued' ? 'inbox enqueued' : 'inbox delivered';
        pushLogTail(st, st.lastActivity);
        return;
      }
      case 'session.instructions.updated': {
        st.lastActivity = 'instructions updated';
        pushLogTail(st, st.lastActivity);
        emitProgress('instructions updated');
        return;
      }
      default:
        return;
    }
  };

  const EVENT_RECONNECT_BASE_DELAY_MS = 250;
  const EVENT_RECONNECT_MAX_DELAY_MS = 5000;
  const MAX_EVENT_RECONNECT_ATTEMPTS = 5;

  const scheduleEventReconnect = () => {
    if (finished || ac.signal.aborted || externalSignal?.aborted) return;
    if (reconnectTimer) return;
    if (reconnectAttempts >= MAX_EVENT_RECONNECT_ATTEMPTS) return;
    const delayMs = Math.min(
      EVENT_RECONNECT_MAX_DELAY_MS,
      EVENT_RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempts,
    );
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (finished || ac.signal.aborted || externalSignal?.aborted) return;
      subscribeAndAttach();
    }, delayMs);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  };

  const attachIterator = (iterable) => {
    if (!iterable) return;
    let it = null;
    if (typeof iterable[Symbol.asyncIterator] === 'function') {
      it = iterable[Symbol.asyncIterator]();
    } else if (typeof iterable.next === 'function') {
      it = iterable;
    } else if (typeof iterable[Symbol.iterator] === 'function') {
      it = (async function* () {
        for (const value of iterable) yield value;
      })();
    }
    if (!it) return;
    if (finished) {
      try {
        const maybe = it.return?.();
        if (maybe && typeof maybe.then === 'function') maybe.catch(() => {});
      } catch {
        // ignore
      }
      return;
    }
    iterator = it;
    (async () => {
      try {
        while (!finished) {
          const step = await it.next();
          if (!step || step.done) break;
          if (finished) break;
          try {
            handleEvent(step.value);
          } catch {
            // ignore event handler errors
          }
        }
      } catch {
        // Stream error; escalate to bounded reconnect below.
      }
      if (!finished && !ac.signal.aborted && !externalSignal?.aborted) {
        scheduleEventReconnect();
      }
    })().catch(() => {});
  };

  const subscribeAndAttach = () => {
    if (finished || ac.signal.aborted || externalSignal?.aborted) return;
    try {
      if (typeof bridge.subscribeEvents !== 'function') return;
      const sub = bridge.subscribeEvents({ types: WAIT_EVENT_TYPES, signal: ac.signal });
      if (sub && typeof sub.then === 'function') {
        sub
          .then((iterable) => {
            if (finished) return;
            attachIterator(iterable);
          })
          .catch(() => {
            if (!finished && !ac.signal.aborted && !externalSignal?.aborted) {
              scheduleEventReconnect();
            }
          });
      } else {
        attachIterator(sub);
      }
    } catch {
      scheduleEventReconnect();
    }
  };

  // Start subscription first, then immediate initial reconciliation.
  subscribeAndAttach();

  for (const sid of ids) {
    checkCompletion(sid).catch(() => {});
  }

  emitProgress('waiting');

  timeoutTimer = setTimeout(() => {
    if (finished) return;
    emitProgress('session still running');
    requestFinish('timeout');
  }, waitMs);

  if (typeof heartbeatMs === 'number' && Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (finished) return;
      const open = ids
        .map((sid) => stateBySid.get(sid))
        .filter((st) => st && !st.settled);
      const last = open.map((st) => st.lastActivity).filter(Boolean).pop();
      emitProgress(last ? `waiting (${last})` : 'waiting');
    }, heartbeatMs);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  }

  if (typeof reconcileMs === 'number' && Number.isFinite(reconcileMs) && reconcileMs > 0) {
    reconcileTimer = setInterval(() => {
      if (finished) return;
      for (const sid of ids) {
        const st = stateBySid.get(sid);
        if (st && !st.settled) checkCompletion(sid).catch(() => {});
      }
    }, reconcileMs);
    if (typeof reconcileTimer.unref === 'function') reconcileTimer.unref();
  }

  for (const sid of ids) {
    const st = stateBySid.get(sid);
    if (!st || st.maxRunMs === null) continue;
    const elapsedSinceStart = Math.max(0, Date.now() - st.sessionStartedAt);
    const remainingMs = Math.max(0, st.maxRunMs - elapsedSinceStart);
    const timer = setTimeout(() => {
      if (finished) return;
      const current = stateBySid.get(sid);
      if (current && !current.settled && !current.limitEnforced) {
        enforceLimit(
          current,
          'max_run_seconds',
          `maxRunSeconds exceeded (${current.maxRunSec}s)`,
        ).catch(() => {});
      }
    }, remainingMs);
    if (typeof timer.unref === 'function') timer.unref();
    limitTimers.add(timer);
  }

  const idleTimeoutValues = ids
    .map((sid) => stateBySid.get(sid)?.idleTimeoutMs)
    .filter((value) => value !== null && value !== undefined);
  if (idleTimeoutValues.length > 0) {
    const minIdleTimeoutMs = Math.min(...idleTimeoutValues);
    const idleIntervalMs = Math.max(10, Math.min(1000, Math.floor(minIdleTimeoutMs / 4) || 1));
    idleTimer = setInterval(() => {
      if (finished) return;
      const current = Date.now();
      for (const sid of ids) {
        const st = stateBySid.get(sid);
        if (!st || st.settled || st.limitEnforced) continue;
        if (st.idleTimeoutMs === null) continue;
        if (current - st.lastActivityAt >= st.idleTimeoutMs) {
          enforceLimit(
            st,
            'idle_timeout',
            `idleTimeoutSeconds exceeded (${st.idleTimeoutSec}s without activity)`,
          ).catch(() => {});
        }
      }
    }, idleIntervalMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  if (externalSignal) {
    abortListener = () => {
      if (finished) return;
      requestFinish('aborted');
    };
    if (externalSignal.aborted) requestFinish('aborted');
    else externalSignal.addEventListener('abort', abortListener, { once: true });
  }

  if (!finished) await finishPromise;

  const finalResults = ids.map((sid) => {
    const st = stateBySid.get(sid);
    if (st && st.settled && st.result) return st.result;
    const running = makeRunningResult({
      sid,
      label: st?.label,
      elapsedMs: elapsed(),
      pendingPermissions: st?.pendingPermissions ?? [],
      lastActivity: st?.lastActivity ?? null,
      hint: HINT_RUNNING,
      progressSnapshot: buildProgressSnapshot(st),
    });
    return st ? withSessionExtras(running, st) : running;
  });
  for (const sid of ids) {
    const st = stateBySid.get(sid);
    if (st && !st.settled && st.maxRunMs !== null) {
      const remainingMs = st.maxRunMs - Math.max(0, Date.now() - st.sessionStartedAt);
      scheduleBackgroundMaxRun(bridge, sid, remainingMs, st.maxRunSec);
    }
  }
  const finalElapsed = elapsed();
  return formatFinal(finalResults, finalElapsed);
}
