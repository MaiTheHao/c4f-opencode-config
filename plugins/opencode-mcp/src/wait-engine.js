// Event-driven bounded wait engine + shared model/attachment/summary helpers.
// Pure ESM, Node/Bun built-ins only. Uses only injected bridge methods so the
// module is fully unit-testable with mock bridges.

import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
];

const DEFAULT_WAIT_SECONDS = 45;
const MAX_WAIT_SECONDS = 300;

const HINT_RUNNING =
  "Session is still running. Call opencode_session with action='wait' or action='status' and this sessionID.";
const HINT_PERMISSION =
  "Permission required. Call opencode_session with action='approve' or action='reject' and this sessionID.";
const HINT_ERROR =
  "Check OpenCode service health and retry opencode_session with action='status'.";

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

export function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: Boolean(isError),
  };
}

export function parseModel(ref) {
  if (ref === null || ref === undefined) return null;
  if (typeof ref !== 'string') {
    throw new Error(`model must be provider/model#variant (got ${typeof ref})`);
  }
  const spec = ref;
  if (!spec || !spec.includes('/')) {
    throw new Error(`model must be provider/model#variant (got ${JSON.stringify(ref)})`);
  }
  const hashIndex = spec.indexOf('#');
  const head = hashIndex >= 0 ? spec.slice(0, hashIndex) : spec;
  const variant = hashIndex >= 0 ? spec.slice(hashIndex + 1) : '';
  const slashIndex = head.indexOf('/');
  const providerID = slashIndex >= 0 ? head.slice(0, slashIndex) : '';
  const id = slashIndex >= 0 ? head.slice(slashIndex + 1) : '';
  if (!providerID || !id) {
    throw new Error(`model must be provider/model#variant (got ${JSON.stringify(ref)})`);
  }
  const out = { providerID, id };
  if (variant) out.variant = variant;
  return out;
}

export function formatModel(ref) {
  if (!ref) return '-';
  const providerID = ref.providerID;
  const id = ref.id;
  let base = `${providerID}/${id}`;
  if (ref.variant) base += `#${ref.variant}`;
  return base;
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
    onProgress,
    signal: externalSignal,
    labels = {},
    reconcileMs = 10000,
    heartbeatMs = 5000,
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
  const labelOf = (sid) => {
    if (!labels || typeof labels !== 'object') return undefined;
    const value = labels[sid];
    return value === undefined || value === null || value === '' ? undefined : value;
  };

  const formatFinal = (results, elapsedMs) => {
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
    stateBySid.set(sid, {
      sid,
      label: labelOf(sid),
      since: sinceNum,
      settled: false,
      result: null,
      pendingPermissions: [],
      lastActivity: null,
      repliedIds: new Set(),
      checking: null,
      recheck: false,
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

  const cleanup = () => {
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
    };
    return withLabel(result, st.label);
  };

  const settleSession = (st, result) => {
    if (st.settled || finished) return false;
    st.settled = true;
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
    if (unsettledCount <= 0) requestFinish('done');
    return true;
  };

  const performReply = async (st, perm) => {
    if (!perm || perm.id === null || perm.id === undefined) return false;
    if (st.repliedIds.has(perm.id)) return false;
    st.repliedIds.add(perm.id);
    st.lastActivity = `permission ${policy}: ${perm.action}`;
    emitProgress(`permission ${policy}: ${perm.action}`);
    try {
      if (typeof bridge.replyPermission === 'function') {
        await bridge.replyPermission(st.sid, perm.id, policy);
      }
    } catch {
      // Ignore auto-reply failures; the session stays pending and may time out.
    }
    return true;
  };

  const runCheck = async (st) => {
    const sid = st.sid;
    const isStopped = () => st.settled || finished;
    if (isStopped()) return;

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
      if (policy === 'ask') {
        const first = perms[0];
        st.lastActivity = `permission requested: ${first.action}`;
        emitProgress(`permission requested: ${first.action}`);
        settleSession(st, makePermissionResult(st, perms));
        return;
      }
      for (const perm of perms) {
        if (perm.id === null || perm.id === undefined) continue;
        if (!st.repliedIds.has(perm.id)) {
          await performReply(st, perm);
          if (isStopped()) return;
        }
      }
    }

    // 2. Active map must not contain the session.
    if (typeof bridge.getActiveSessions === 'function') {
      const active = await bridge.getActiveSessions();
      if (isStopped()) return;
      if (isSessionActive(active, sid)) return;
    }

    // 3. Inbox must be empty.
    if (typeof bridge.getInbox === 'function') {
      const inbox = await bridge.getInbox(sid);
      if (isStopped()) return;
      if (inboxHasItems(inbox)) return;
    }

    // 4. Newest message must be an idle marker (optionally newer than baseline).
    if (typeof bridge.getMessages !== 'function') return;
    const messages = await bridge.getMessages(sid, { order: 'desc', limit: 20 });
    if (isStopped()) return;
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
      const stillActive = await bridge.getActiveSessions();
      if (isStopped()) return;
      if (isSessionActive(stillActive, sid)) return;
    }
    if (typeof bridge.getInbox === 'function') {
      const stillInbox = await bridge.getInbox(sid);
      if (isStopped()) return;
      if (inboxHasItems(stillInbox)) return;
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
    const action = perm?.action ?? 'permission';
    st.lastActivity = `permission requested: ${action}`;
    emitProgress(`permission requested: ${action}`);
    if (!perm || perm.id === null || perm.id === undefined) {
      checkCompletion(sid).catch(() => {});
      return;
    }
    if (policy === 'ask') {
      const existing = Array.isArray(st.pendingPermissions) ? st.pendingPermissions : [];
      const merged = existing.some((p) => p && p.id === perm.id) ? existing : [perm, ...existing];
      st.pendingPermissions = merged;
      settleSession(st, makePermissionResult(st, merged));
      return;
    }
    performReply(st, perm)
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
      const perm = normalizePermission(payload, sid);
      st.lastActivity = `permission replied${perm.action && perm.action !== 'unknown' ? `: ${perm.action}` : ''}`;
      emitProgress(st.lastActivity);
      return;
    }

    if (!sid) return;
    const st = stateBySid.get(sid);
    if (!st || st.settled) return;

    switch (type) {
      case 'session.idle': {
        st.lastActivity = 'session idle';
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
          emitProgress('session idle');
          checkCompletion(sid).catch(() => {});
        } else if (statusStr) {
          st.lastActivity = `status: ${statusStr}`;
          emitProgress(`status: ${statusStr}`);
        }
        return;
      }
      case 'session.execution.started': {
        st.lastActivity = 'execution started';
        emitProgress('execution started');
        return;
      }
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        const suffix = type.slice('session.execution.'.length);
        st.lastActivity = `execution ${suffix}`;
        emitProgress(`execution ${suffix}`);
        checkCompletion(sid).catch(() => {});
        return;
      }
      case 'session.step.started': {
        st.lastActivity = 'step started';
        emitProgress('step started');
        return;
      }
      case 'session.step.ended':
      case 'session.step.completed': {
        st.lastActivity = 'step completed';
        emitProgress('step completed');
        return;
      }
      case 'session.tool.called':
      case 'session.tool.started': {
        const toolName = extractToolName(payload);
        st.lastActivity = `tool: ${toolName}`;
        emitProgress(`tool: ${toolName}`);
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed':
      case 'session.tool.completed':
      case 'session.tool.progress': {
        const toolName = extractToolName(payload);
        st.lastActivity = `tool: ${toolName}`;
        const suffix = type.slice('session.tool.'.length);
        emitProgress(`tool ${suffix}: ${toolName}`);
        return;
      }
      case 'session.inbox.enqueued':
      case 'session.inbox.delivered': {
        st.lastActivity = type === 'session.inbox.enqueued' ? 'inbox enqueued' : 'inbox delivered';
        return;
      }
      default:
        return;
    }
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
        // Ignore stream errors; safety reconciliation continues.
      }
    })().catch(() => {});
  };

  // Start subscription first, then immediate initial reconciliation.
  try {
    if (typeof bridge.subscribeEvents === 'function') {
      const sub = bridge.subscribeEvents({ types: WAIT_EVENT_TYPES, signal: ac.signal });
      if (sub && typeof sub.then === 'function') {
        sub.then(attachIterator).catch(() => {});
      } else {
        attachIterator(sub);
      }
    }
  } catch {
    // Subscription failure: fall back to reconciliation only.
  }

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
    return makeRunningResult({
      sid,
      label: st?.label,
      elapsedMs: elapsed(),
      pendingPermissions: st?.pendingPermissions ?? [],
      lastActivity: st?.lastActivity ?? null,
      hint: HINT_RUNNING,
    });
  });
  const finalElapsed = elapsed();
  return formatFinal(finalResults, finalElapsed);
}
