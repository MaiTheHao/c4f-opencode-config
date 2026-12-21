// opencode_session: unified session management (status, wait, messages,
// interrupt, approve, reject, list).

import {
  clampWaitSeconds,
  isSessionActive,
  normalizePermission,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';

const ACTIONS = new Set(['status', 'wait', 'messages', 'interrupt', 'approve', 'reject', 'list']);
const POLICIES = new Set(['ask', 'once', 'always', 'reject']);
const ORDERS = new Set(['asc', 'desc']);

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required and must be a non-empty string`);
  }
  return value;
}

function optionalString(value, name) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
}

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

function parseWaitSeconds(value, context) {
  if (value === undefined) {
    const fallback = context?.config?.defaultWaitSeconds;
    return clampWaitSeconds(fallback, 45);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('waitSeconds must be a number');
  }
  return clampWaitSeconds(value, 45);
}

function parsePolicy(value) {
  if (value === undefined || value === null) return 'ask';
  if (typeof value !== 'string') {
    throw new Error('permissionPolicy must be one of ask, once, always, reject');
  }
  const v = value.trim().toLowerCase();
  if (!POLICIES.has(v)) {
    throw new Error(
      `permissionPolicy must be one of ask, once, always, reject (got ${JSON.stringify(value)})`,
    );
  }
  return v;
}

function parseBool(value, name, fallback = undefined) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`);
  return value;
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
    const payload = {
      sessionID,
      status,
      active,
      pendingPermissions,
      inboxCount: countInbox(inboxRaw),
      lastMessage: messages[0] ?? null,
      session: session ?? null,
    };
    return toolResult(payload, false);
  }

  if (action === 'wait') {
    const waitSeconds = parseWaitSeconds(a.waitSeconds, context);
    const permissionPolicy = parsePolicy(a.permissionPolicy);
    const result = await waitForSessions({
      bridge,
      sessionIDs: [sessionID],
      sinceBySession: {},
      waitSeconds,
      permissionPolicy,
      onProgress: context?.onProgress,
      signal: context?.signal,
    });
    const payload = { ...result, action: 'wait' };
    return toolResult(payload, result.status === 'error');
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
    return toolResult(payload, false);
  }

  if (action === 'interrupt') {
    const resume = parseBool(a.resume, 'resume', false);
    await call('interruptSession', sessionID, { resume });
    const payload = {
      sessionID,
      interrupted: true,
      resume,
    };
    return toolResult(payload, false);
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
