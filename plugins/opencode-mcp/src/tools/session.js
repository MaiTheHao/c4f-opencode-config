// opencode_session: unified session management (status, wait, messages,
// interrupt, approve, reject, list).

import {
  extractPartialTurn,
  formatModel,
  isSessionActive,
  normalizePermission,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';
import {
  createPermissionEvaluator,
  parseGuardOptions,
} from '../permission-guard.js';
import {
  computeTotalElapsedMs,
  extractTelemetryFromMessages,
  getApprovedPermissions,
  getSessionMeta,
} from '../session-telemetry.js';
import { applyOutputFormatting, parseOutputOptions } from '../output-formatter.js';
import {
  buildSessionEnrichment,
  copyExtraFields,
  isSettledStatus,
  optionalString,
  parseBool,
  parseLimitOptions,
  parsePolicy,
  parseWaitSeconds,
  requireNonEmptyString,
  sessionDir,
} from './shared.js';

const ACTIONS = new Set(['status', 'wait', 'messages', 'interrupt', 'approve', 'reject', 'list']);
const ORDERS = new Set(['asc', 'desc']);

function parseLimit(value, fallback = 20) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error('limit must be a positive integer');
  }
  return value;
}

function parseOrder(value, fallback = undefined) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !ORDERS.has(value.trim().toLowerCase())) {
    throw new Error(`order must be one of asc, desc (got ${JSON.stringify(value)})`);
  }
  return value.trim().toLowerCase();
}

function normalizePermissionsList(raw, sid) {
  let list = raw;
  if (!Array.isArray(list)) {
    if (Array.isArray(list?.items)) list = list.items;
    else if (Array.isArray(list?.data)) list = list.data;
    else list = [];
  }
  return list
    .map((p) => normalizePermission(p, sid))
    .filter(
      (p) =>
        p && (p.sessionID === undefined || p.sessionID === null || p.sessionID === sid),
    );
}

function countInbox(inbox) {
  if (!inbox) return 0;
  if (Array.isArray(inbox)) return inbox.length;
  if (typeof inbox === 'object') {
    if (Array.isArray(inbox.items)) return inbox.items.length;
    if (Array.isArray(inbox.data)) return inbox.data.length;
    if (typeof inbox.count === 'number') return inbox.count;
  }
  return 0;
}

function toArray(raw, keys = []) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    for (const key of keys) {
      if (Array.isArray(raw[key])) return raw[key];
    }
  }
  return [];
}

function parseSessionIDList(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new Error('sessionIDs must be an array of non-empty strings');
  }
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string' || value[i].trim() === '') {
      throw new Error(`sessionIDs[${i}] must be a non-empty string`);
    }
    out.push(value[i].trim());
  }
  return out;
}

function buildIdentityFields(sessionID, session, status) {
  const meta = getSessionMeta(sessionID);
  const directory = meta?.dir ?? session?.location?.directory ?? null;
  const agent =
    meta?.agent ?? (typeof session?.agent === 'string' ? session.agent : null);
  const model =
    meta?.model ??
    (session?.model && typeof session.model === 'object'
      ? formatModel(session.model)
      : null);
  const title = meta?.title ?? session?.title ?? null;
  const label = meta?.label ?? null;
  const startedAt = meta?.startedAt ?? session?.time?.created ?? null;
  const finishedAt = isSettledStatus(status)
    ? session?.time?.idle ?? Date.now()
    : null;
  const fields = { directory, agent, model, title, startedAt, finishedAt };
  if (label !== null && label !== undefined) fields.label = label;
  return fields;
}

async function resolveSessionIdentity(bridge, sessionID, status) {
  let session = null;
  if (bridge && typeof bridge.getSession === 'function') {
    try {
      const raw = await bridge.getSession(sessionID);
      if (raw && typeof raw === 'object') session = raw;
    } catch {
      session = null;
    }
  }
  return buildIdentityFields(sessionID, session, status);
}

function summarizeWaitResults(results) {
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
  return { status, summary };
}

export default async function sessionTool(args = {}, context = {}) {
  const bridge = context?.bridge;
  if (!bridge || typeof bridge !== 'object') throw new Error('OpenCode bridge is unavailable');
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

  const action = a.action;
  if (typeof action !== 'string' || !ACTIONS.has(action)) {
    throw new Error(
      `action must be one of status, wait, messages, interrupt, approve, reject, list (got ${JSON.stringify(action)})`,
    );
  }
  const outputOptions = parseOutputOptions(a);

  const call = (method, ...callArgs) => {
    if (typeof bridge[method] !== 'function') return Promise.resolve(undefined);
    return bridge[method](...callArgs);
  };

  if (action === 'list') {
    const limit = parseLimit(a.limit, 20);
    const order = parseOrder(a.order, undefined);
    const search = optionalString(a.search, 'search');
    const parentID = optionalString(a.parentID, 'parentID');
    const dir = optionalString(a.dir, 'dir');
    const cursor = optionalString(a.cursor, 'cursor');
    const archived = parseBool(a.archived, 'archived', undefined);

    const query = { limit };
    if (order !== undefined) query.order = order;
    if (search !== undefined) query.search = search;
    if (archived !== undefined) query.archived = archived;
    if (parentID !== undefined) query.parentID = parentID;
    if (dir !== undefined) query.dir = dir;
    if (cursor !== undefined) query.cursor = cursor;

    const raw = await call('listSessions', query);
    const sessions = toArray(raw, ['sessions', 'items', 'data']);
    const payload = { sessions, count: sessions.length, limit };
    return toolResult(payload, false);
  }

  if (action === 'wait') {
    const listedIDs = parseSessionIDList(a.sessionIDs);
    const batchMode = Array.isArray(listedIDs) && listedIDs.length > 0;
    const sessionID = batchMode
      ? null
      : requireNonEmptyString(a.sessionID, 'sessionID');
    const waitIDs = batchMode ? listedIDs : [sessionID];
    const waitSeconds = parseWaitSeconds(a.waitSeconds, context);
    const permissionPolicy = parsePolicy(a.permissionPolicy);
    const guard = parseGuardOptions(a, { allowAll: false });
    const limits = parseLimitOptions(a);
    const returnOnFirstDone = parseBool(a.returnOnFirstDone, 'returnOnFirstDone', false);
    const dirOverride = optionalString(a.dir, 'dir');

    let permissionEvaluator;
    const evaluators = new Map();
    for (const sid of waitIDs) {
      let effectiveGuard = guard;
      if (!effectiveGuard || !effectiveGuard.active) {
        const storedGuard = getSessionMeta(sid)?.guard;
        if (storedGuard && typeof storedGuard === 'object') {
          try {
            effectiveGuard = parseGuardOptions(storedGuard, { allowAll: false });
          } catch {
            effectiveGuard = null;
          }
        }
      }
      if (effectiveGuard && effectiveGuard.active) {
        evaluators.set(
          sid,
          createPermissionEvaluator(effectiveGuard, {
            dir: dirOverride ?? sessionDir(sid),
            fallbackPolicy: permissionPolicy,
          }),
        );
      }
    }
    if (evaluators.size > 0) {
      permissionEvaluator = (perm, sid) => {
        const fn = evaluators.get(sid);
        return fn ? fn(perm, sid) : null;
      };
    }

    const result = await waitForSessions({
      bridge,
      sessionIDs: waitIDs,
      sinceBySession: {},
      waitSeconds,
      permissionPolicy,
      permissionEvaluator,
      limits,
      returnOnFirstDone,
      onProgress: context?.onProgress,
      signal: context?.signal,
    });

    const enrichResult = async (r, sid, extra = {}) => {
      const status = r?.status ?? 'running';
      const fallbackElapsedMs = r?.elapsedMs ?? 0;
      const enrichment = await buildSessionEnrichment(bridge, sid, {
        dir: dirOverride ?? sessionDir(sid),
        fallbackElapsedMs,
        status,
        approvedPermissions: r?.approvedPermissions,
      });
      const identity = await resolveSessionIdentity(bridge, sid, status);
      const enriched = {
        ...(r && typeof r === 'object' ? r : {}),
        ...extra,
        ...identity,
        approvedPermissions: enrichment.approvedPermissions,
        totalElapsedMs: enrichment.totalElapsedMs,
        toolCallCount: enrichment.toolCallCount,
        tokenUsage: enrichment.tokenUsage,
        changedFiles: enrichment.changedFiles,
      };
      copyExtraFields(enriched, r);
      return applyOutputFormatting(enriched, outputOptions);
    };

    if (!batchMode) {
      const enriched = await enrichResult(result, sessionID, { action: 'wait' });
      return toolResult(enriched, enriched.status === 'error');
    }

    const rawResults = Array.isArray(result?.results)
      ? result.results
      : result && result.sessionID !== undefined
        ? [result]
        : [];
    const enrichedResults = [];
    for (let i = 0; i < rawResults.length; i += 1) {
      const r = rawResults[i];
      const sid = String(r?.sessionID ?? waitIDs[i] ?? '');
      enrichedResults.push(await enrichResult(r, sid));
    }
    const { status, summary } = summarizeWaitResults(enrichedResults);
    const payload = {
      action: 'wait',
      status,
      results: enrichedResults,
      elapsedMs: result?.elapsedMs ?? 0,
      summary,
    };
    return toolResult(payload, false);
  }

  const sessionID = requireNonEmptyString(a.sessionID, 'sessionID');

  if (action === 'status') {
    const [session, activeRaw, inboxRaw, messagesRaw, permsRaw] = await Promise.all([
      call('getSession', sessionID),
      call('getActiveSessions'),
      call('getInbox', sessionID),
      call('getMessages', sessionID, { order: 'desc', limit: 1 }),
      call('listPermissions', sessionID),
    ]);
    const active = isSessionActive(activeRaw, sessionID);
    const pendingPermissions = normalizePermissionsList(permsRaw, sessionID);
    const messages = Array.isArray(messagesRaw) ? messagesRaw : [];
    const status = pendingPermissions.length
      ? 'permission_required'
      : active
        ? 'running'
        : 'idle';
    const sessionObj = session && typeof session === 'object' ? session : null;
    const identity = buildIdentityFields(sessionID, sessionObj, status);
    const totalElapsedMs = computeTotalElapsedMs(sessionID, {
      session: sessionObj,
      fallbackElapsedMs: 0,
    });
    const payload = {
      sessionID,
      status,
      active,
      pendingPermissions,
      inboxCount: countInbox(inboxRaw),
      lastMessage: messages[0] ?? null,
      session: session ?? null,
      ...identity,
      approvedPermissions: getApprovedPermissions(sessionID),
      totalElapsedMs,
    };
    return toolResult(applyOutputFormatting(payload, outputOptions), false);
  }

  if (action === 'messages') {
    const limit = parseLimit(a.limit, 20);
    const order = parseOrder(a.order, 'desc') ?? 'desc';
    const cursor = optionalString(a.cursor, 'cursor');
    const query = { limit, order };
    if (cursor !== undefined) query.cursor = cursor;
    const raw = await call('getMessages', sessionID, query);
    const messages = toArray(raw, ['messages', 'items', 'data']);
    const payload = {
      sessionID,
      messages,
      count: messages.length,
      limit,
      order,
      cursor: cursor ?? null,
    };
    return toolResult(applyOutputFormatting(payload, outputOptions), false);
  }

  if (action === 'interrupt') {
    const resume = parseBool(a.resume, 'resume', false);
    await call('interruptSession', sessionID, { resume });

    let messages = [];
    try {
      if (typeof bridge.getMessages === 'function') {
        const raw = await bridge.getMessages(sessionID, { order: 'desc', limit: 20 });
        if (Array.isArray(raw)) messages = raw;
        else if (Array.isArray(raw?.items)) messages = raw.items;
        else if (Array.isArray(raw?.data)) messages = raw.data;
      }
    } catch {
      messages = [];
    }
    const partial = extractPartialTurn(messages);
    const telemetry = extractTelemetryFromMessages(messages, {
      baseDir: sessionDir(sessionID),
    });
    const completedTools = Array.isArray(partial.completedTools) && partial.completedTools.length
      ? partial.completedTools
      : telemetry.completedTools;

    const payload = {
      sessionID,
      interrupted: true,
      resume,
      text: partial.partialText ?? '',
      partialText: partial.partialText ?? '',
      completedTools,
      lastMessageID: partial.lastMessageID ?? null,
      changedFiles: telemetry.changedFiles,
    };
    const formatted = applyOutputFormatting(payload, outputOptions);
    if (formatted.textTruncated) formatted.partialText = formatted.text;
    return toolResult(formatted, false);
  }

  // approve / reject
  const always = action === 'approve' ? parseBool(a.always, 'always', false) : false;
  let requestID = a.requestID;
  if (requestID === undefined || requestID === null || requestID === '') {
    requestID = undefined;
  } else if (typeof requestID !== 'string') {
    throw new Error('requestID must be a string');
  }

  const decision = action === 'reject' ? 'reject' : always ? 'always' : 'once';

  if (requestID === undefined) {
    const raw = await call('listPermissions', sessionID);
    const pendingPermissions = normalizePermissionsList(raw, sessionID);
    if (pendingPermissions.length === 0) {
      return toolResult(
        {
          error: `No pending permission requests for session ${sessionID}`,
          sessionID,
          pendingPermissions: [],
        },
        true,
      );
    }
    if (pendingPermissions.length > 1) {
      const ids = pendingPermissions.map((p) => p.id).filter((id) => id !== null && id !== undefined);
      return toolResult(
        {
          error: `Multiple pending permission requests for session ${sessionID}; specify requestID (${ids.join(', ')})`,
          sessionID,
          pendingPermissions,
        },
        true,
      );
    }
    const only = pendingPermissions[0];
    if (only.id === null || only.id === undefined) {
      return toolResult(
        {
          error: `Pending permission request for session ${sessionID} has no id`,
          sessionID,
          pendingPermissions,
        },
        true,
      );
    }
    requestID = String(only.id);
  }

  await call('replyPermission', sessionID, requestID, decision);
  const payload = {
    sessionID,
    requestID,
    decision,
    replied: true,
  };
  return toolResult(payload, false);
}
