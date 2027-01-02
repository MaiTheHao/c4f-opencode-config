/**
 * Loopback-only HTTP server for the local Swarm Issue UI.
 *
 * Every board/task/delivery operation is routed through `boardService` (as the
 * owner `coordinator`) or `deliveryPump`; this module never opens SQLite or
 * reads raw tables. Optional Phase 2 service helpers (`ensureProjectSpace`,
 * `listSpaces`, `task_op: 'land'`, `deliveryPump.retryDeadLetters`) are used
 * when present and gracefully fall back when a host or test double omits them.
 */

import http from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import {
  CSRF_HEADER_NAME,
  SESSION_COOKIE_NAME,
  generateNonce,
  generateSecretToken,
  validateHost,
  validateOrigin,
  validateBearerToken,
  readCookie,
  readHeader,
  createRateLimiter,
  createSessionStore,
  formatSessionCookie,
  formatClearCookie,
  securityHeaders,
  hasCredentialsInQuery,
  timingSafeEqualString,
  DEFAULT_SESSION_TTL_MS,
} from './security.js';
import { renderAppHtml, STYLES_CSS, APP_JS } from './ui-assets.js';
import { validateSpaceId } from '../../contract/board-schemas.js';
import { BusError, errorCategory } from '../../contract/domain-errors.js';
import { resolveClock } from '../../core/helpers.js';

export const SERVICE_NAME = 'c4f-swarm-ui';
export const SERVICE_VERSION = '2.0.0';
export const OWNER_CALLER = 'coordinator';

const BODY_LIMIT_BYTES = 512 * 1024;
const API_RATE_LIMIT = 120;
const AUTH_RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const lenient = (schema) => schema.catch(undefined);
const withoutUndefined = (value) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
const taskCreateSchema = z.object({
  title: lenient(z.string()), description: lenient(z.string()), acceptance_criteria: lenient(z.string()), depends_on: lenient(z.array(z.string())), priority: lenient(z.string()), labels: lenient(z.array(z.string())),
  source: lenient(z.string()), external_ref: lenient(z.string()), metadata: lenient(z.record(z.string(), z.unknown())), id: lenient(z.string()), accept: lenient(z.boolean()),
}).strip();
const taskActionSchema = z.object({
  op: z.enum(['accept', 'approve', 'reject', 'cancel', 'release', 'land']), expected_version: z.number().int().min(0).optional(),
  reason: lenient(z.string()), reopen_to: lenient(z.string()), branch: lenient(z.string()), name: lenient(z.string()), base_head: lenient(z.string()),
}).strip();
const taskListQuerySchema = z.object({
  status: lenient(z.string()), owner: lenient(z.string()), label: lenient(z.string()), limit: z.number().int().min(1).max(200).optional(),
}).strip();
const taskIdSchema = z.string().max(128).refine((value) => value.trim().length > 0);
const ERROR_LABELS = Object.freeze({
  400: 'validation_error',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  413: 'payload_too_large',
  429: 'rate_limited',
  500: 'internal_error',
});

function errorLabel(status) {
  return ERROR_LABELS[status] ?? 'error';
}

function statusForError(err) {
  if (!err) return 500;
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'RATE_LIMITED') return 429;
  let category = typeof err.category === 'string' ? err.category : null;
  if (!category && code) {
    try {
      category = errorCategory(code);
    } catch {
      category = null;
    }
  }
  switch (category) {
    case 'VALIDATION':
      return 400;
    case 'PERMISSION':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT':
    case 'CAPACITY':
      return 409;
    default:
      return 500;
  }
}

function extractSpaceId(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return null;
  if (typeof value.spaceId === 'string' && value.spaceId.length > 0) return value.spaceId;
  if (typeof value.space === 'string' && value.space.length > 0) return value.space;
  if (value.space && typeof value.space === 'object' && typeof value.space.id === 'string') {
    return value.space.id;
  }
  if (typeof value.id === 'string' && value.id.length > 0) return value.id;
  if (value.record && typeof value.record === 'object' && typeof value.record.id === 'string') {
    return value.record.id;
  }
  return null;
}

function extractSpaceRecord(value, spaceId) {
  if (value && typeof value === 'object') {
    if (value.space && typeof value.space === 'object' && typeof value.space.id === 'string') {
      return value.space;
    }
    if (value.record && typeof value.record === 'object' && typeof value.record.id === 'string') {
      return value.record;
    }
    if (typeof value.id === 'string' && value.id === spaceId) return value;
  }
  return { id: spaceId };
}

function sanitizeSpaceRecord(record) {
  const source = record && typeof record === 'object' ? record : {};
  const out = {};
  if (typeof source.id === 'string') out.id = source.id;
  out.title = typeof source.title === 'string' ? source.title : null;
  if (typeof source.state === 'string') out.state = source.state;
  if (source.createdAt !== undefined && source.createdAt !== null) {
    const createdAt = Number(source.createdAt);
    if (Number.isFinite(createdAt)) out.createdAt = createdAt;
  }
  if (typeof source.description === 'string' && source.description.length > 0) {
    out.description = source.description;
  }
  if (source.project === true || source.isProject === true || source.kind === 'project') {
    out.project = true;
  }
  return out;
}

function compactTask(task) {
  if (!task || typeof task !== 'object') return null;
  const description = typeof task.description === 'string' ? task.description : '';
  return {
    id: task.id,
    number: task.number,
    title: task.title,
    description: description.length > 240 ? description.slice(0, 240) : description,
    status: task.status,
    priority: task.priority,
    labels: Array.isArray(task.labels) ? task.labels : [],
    dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
    owner: task.owner ?? null,
    createdBy: task.createdBy ?? null,
    blockedReason: task.blockedReason ?? null,
    branch: task.branch ?? null,
    version: task.version,
    createdAt: task.createdAt ?? 0,
    updatedAt: task.updatedAt ?? 0,
  };
}

function synthesizeTimeline(task) {
  const events = [];
  if (!task || typeof task !== 'object') return events;
  if (task.createdAt) {
    events.push({
      eventType: 'created',
      actor: task.createdBy ?? null,
      actorType: 'owner',
      createdAt: Number(task.createdAt) || 0,
      payload: null,
    });
  }
  if (task.acceptedAt) {
    events.push({
      eventType: 'accepted',
      actor: task.acceptedBy ?? null,
      actorType: 'owner',
      createdAt: Number(task.acceptedAt) || 0,
      payload: null,
    });
  }
  if (task.claimedAt) {
    events.push({
      eventType: 'claimed',
      actor: task.owner ?? null,
      actorType: 'peer',
      createdAt: Number(task.claimedAt) || 0,
      payload: { owner: task.owner ?? null },
    });
  }
  if (task.status === 'review' && task.updatedAt) {
    events.push({
      eventType: 'review',
      actor: task.owner ?? null,
      actorType: 'peer',
      createdAt: Number(task.updatedAt) || 0,
      payload: null,
    });
  }
  if (task.status === 'completed' && task.completedAt) {
    events.push({
      eventType: 'completed',
      actor: null,
      actorType: 'system',
      createdAt: Number(task.completedAt) || 0,
      payload: null,
    });
  }
  if (task.status === 'cancelled' && task.updatedAt) {
    events.push({
      eventType: 'cancelled',
      actor: null,
      actorType: 'system',
      createdAt: Number(task.updatedAt) || 0,
      payload: { reason: task.lastError ?? null },
    });
  }
  events.sort((a, b) => a.createdAt - b.createdAt);
  return events;
}

function readJsonBody(req, limit = BODY_LIMIT_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > limit) {
      try {
        req.resume();
      } catch {
        // ignore drain failure
      }
      const err = new Error('payload_too_large');
      err.code = 'E_TOO_LARGE';
      reject(err);
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) {
        chunks.length = 0;
        const err = new Error('payload_too_large');
        err.code = 'E_TOO_LARGE';
        fail(err);
        try {
          req.resume();
        } catch {
          // ignore drain failure
        }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim().length === 0) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        const err = new Error('invalid_json');
        err.code = 'E_INVALID_JSON';
        reject(err);
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const err = new Error('invalid_json');
        err.code = 'E_INVALID_JSON';
        reject(err);
        return;
      }
      resolve(parsed);
    });
    req.on('error', () => {
      const err = new Error('aborted');
      err.code = 'E_ABORTED';
      fail(err);
    });
    req.on('aborted', () => {
      const err = new Error('aborted');
      err.code = 'E_ABORTED';
      fail(err);
    });
  });
}

function pickTaskCreateInput(body) {
  const source = body && typeof body === 'object' ? body : {};
  const parsed = taskCreateSchema.safeParse({
    ...source,
    acceptance_criteria: source.acceptance_criteria ?? source.acceptanceCriteria,
    depends_on: Array.isArray(source.depends_on ?? source.dependsOn)
      ? (source.depends_on ?? source.dependsOn).filter((item) => typeof item === 'string') : undefined,
    labels: Array.isArray(source.labels) ? source.labels.filter((item) => typeof item === 'string') : undefined,
    external_ref: source.external_ref ?? source.externalRef,
  });
  const task = withoutUndefined(parsed.success ? parsed.data : {});
  // UI triage default: new issues start as drafts unless explicitly accepted.
  task.accept = task.accept === true;
  return task;
}

function pickTaskActionInput(body, taskId) {
  const source = body && typeof body === 'object' ? body : {};
  const rawExpected = 'expected_version' in source ? source.expected_version : source.expectedVersion;
  const parsed = taskActionSchema.safeParse({
    ...source,
    reopen_to: source.reopen_to ?? source.reopenTo, base_head: source.base_head ?? source.baseHead,
    ...(rawExpected !== undefined ? { expected_version: rawExpected } : {}),
  });
  if (!parsed.success) {
    const expected = parsed.error.issues.some((issue) => issue.path[0] === 'expected_version');
    throw new BusError('INVALID_ACTION', expected
      ? { field: 'expected_version' }
      : { field: 'op', op: typeof source.op === 'string' ? source.op : null });
  }
  const { op, ...fields } = parsed.data;
  const task = { id: taskId, ...withoutUndefined(fields) };
  // Deliberately ignore verify/verifyCommand and all execution fields: host-configured only.
  return { op, task };
}

function validateTaskIdParam(id) {
  const parsed = taskIdSchema.safeParse(id);
  if (!parsed.success) throw new BusError('INVALID_TASK', { field: 'id' });
  return parsed.data;
}

/**
 * Start the loopback-only Swarm Issue UI server.
 *
 * @param {Object} opts
 * @param {Object} opts.boardService Swarm board service (owner coordinator)
 * @param {Object|null} [opts.deliveryPump] Optional delivery pump
 * @param {string} [opts.rootDir] Repository/shared root for project space
 * @param {number} [opts.port] Preferred port (default 4098, 0 = ephemeral)
 * @param {boolean} [opts.strictPort] Fail instead of incrementing on EADDRINUSE
 * @param {string} [opts.token] Injected access token (tests/env)
 * @param {Function|Object} [opts.clock] Clock function or { now }
 */
export async function startIssueUiServer({
  boardService,
  deliveryPump = null,
  rootDir = process.cwd(),
  port = 4098,
  strictPort = false,
  token: injectedToken,
  clock,
} = {}) {
  if (!boardService || typeof boardService.swarm !== 'function') {
    throw new Error('startIssueUiServer requires a boardService with swarm()');
  }

  const now = resolveClock(clock);
  const root = path.resolve(typeof rootDir === 'string' && rootDir.trim().length > 0 ? rootDir : process.cwd());
  const envToken = typeof process.env.C4F_SWARM_UI_TOKEN === 'string'
    ? process.env.C4F_SWARM_UI_TOKEN.trim()
    : '';
  const serverToken = typeof injectedToken === 'string' && injectedToken.length > 0
    ? injectedToken
    : (envToken.length > 0 ? envToken : generateSecretToken(32));

  const sessions = createSessionStore({
    ttlMs: DEFAULT_SESSION_TTL_MS,
    now,
    maxSessions: 128,
  });
  const generalLimiter = createRateLimiter({
    limit: API_RATE_LIMIT,
    windowMs: RATE_WINDOW_MS,
    now,
  });
  const authLimiter = createRateLimiter({
    limit: AUTH_RATE_LIMIT,
    windowMs: RATE_WINDOW_MS,
    now,
  });

  const knownSpaces = new Map();
  let cachedProjectSpaceId = null;
  let boundPort = null;
  let boundUrl = null;
  const sockets = new Set();

  // Kept intentionally small: any direct wiring helper must be optional.
  const hasListSpaces = typeof boardService.listSpaces === 'function';
  const hasEnsureProjectSpace = typeof boardService.ensureProjectSpace === 'function';
  const hasReadBoard = typeof boardService.readBoard === 'function';
  const hasPostMessage = typeof boardService.postMessage === 'function';
  const hasTaskEvents = typeof boardService.taskEvents === 'function';
  const hasEvents = typeof boardService.events === 'function';
  const hasRetryDeadLetters = Boolean(
    deliveryPump && typeof deliveryPump.retryDeadLetters === 'function',
  );

  function send(res, nonce, status, body, options = {}) {
    if (res.writableEnded || res.destroyed) return;
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
    res.writeHead(status, {
      ...securityHeaders({ nonce }),
      'Content-Type': options.contentType ?? 'application/json; charset=utf-8',
      'Content-Length': payload.length,
      ...options.headers,
    });
    res.end(payload);
  }

  function sendJson(res, nonce, status, payload, headers) {
    send(res, nonce, status, JSON.stringify(payload), {
      contentType: 'application/json; charset=utf-8',
      headers,
    });
  }

  function sendUnauthorized(res, nonce) {
    sendJson(
      res,
      nonce,
      401,
      { ok: false, error: 'unauthorized', code: 'UNAUTHORIZED' },
      { 'WWW-Authenticate': 'Bearer realm="c4f-swarm-ui"' },
    );
  }

  function sendError(res, nonce, err) {
    if (res.writableEnded || res.destroyed) return;
    if (err && err.code === 'E_TOO_LARGE') {
      sendJson(
        res,
        nonce,
        413,
        { ok: false, error: 'payload_too_large', code: 'PAYLOAD_TOO_LARGE' },
        { Connection: 'close' },
      );
      return;
    }
    if (err && err.code === 'E_INVALID_JSON') {
      sendJson(res, nonce, 400, { ok: false, error: 'invalid_json', code: 'INVALID_JSON' });
      return;
    }
    if (err && err.code === 'E_ABORTED') {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return;
    }
    const status = statusForError(err);
    const body = { ok: false, error: errorLabel(status) };
    if (status === 500) {
      body.code = 'INTERNAL';
    } else if (err && typeof err.code === 'string' && SAFE_CODE_RE.test(err.code)) {
      body.code = err.code;
    }
    sendJson(res, nonce, status, body);
  }

  function authenticateRequest(req) {
    const authHeader = readHeader(req.headers, 'authorization');
    if (typeof authHeader === 'string' && authHeader.length > 0) {
      if (validateBearerToken(authHeader, serverToken)) {
        return { ok: true, method: 'bearer', session: null, sid: null };
      }
      return { ok: false, method: null, session: null, sid: null };
    }
    const sid = readCookie(req.headers?.cookie, SESSION_COOKIE_NAME);
    if (sid) {
      const session = sessions.get(sid);
      if (session) return { ok: true, method: 'cookie', session, sid };
    }
    return { ok: false, method: null, session: null, sid: null };
  }

  function csrfValid(req, session) {
    const provided = readHeader(req.headers, CSRF_HEADER_NAME) ?? '';
    const equal = timingSafeEqualString(provided, session?.csrfToken ?? '');
    return provided.length > 0 && equal;
  }

  async function loadSpacesList() {
    let listed = [];
    let activeFromService = null;
    if (hasListSpaces) {
      try {
        const result = await boardService.listSpaces();
        if (Array.isArray(result)) {
          listed = result;
        } else if (result && typeof result === 'object') {
          if (Array.isArray(result.spaces)) listed = result.spaces;
          else if (Array.isArray(result.items)) listed = result.items;
          const projectRef = result.activeProjectSpace ?? result.projectSpace ?? result.project ?? null;
          activeFromService = extractSpaceId(projectRef);
        }
      } catch {
        listed = [];
      }
    }

    const byId = new Map();
    for (const known of knownSpaces.values()) {
      if (known && typeof known.id === 'string') byId.set(known.id, { ...known });
    }
    for (const raw of listed) {
      if (!raw || typeof raw !== 'object') continue;
      const record = sanitizeSpaceRecord(raw);
      if (typeof record.id !== 'string') continue;
      const existing = byId.get(record.id);
      const merged = existing ? { ...existing, ...record } : record;
      if (existing?.project || record.project) merged.project = true;
      byId.set(record.id, merged);
    }

    let activeId = cachedProjectSpaceId ?? activeFromService ?? null;
    if (!activeId) {
      for (const record of byId.values()) {
        if (record.project) {
          activeId = record.id;
          break;
        }
      }
    }
    if (activeId && byId.has(activeId)) {
      const record = byId.get(activeId);
      record.project = true;
    }
    const spaces = Array.from(byId.values()).map((record) => ({
      ...record,
      active: record.id === activeId,
    }));
    return { spaces, activeProjectSpace: activeId };
  }

  async function ensureProjectSpace(title) {
    const providedTitle = typeof title === 'string' && title.trim().length > 0
      ? title
      : undefined;
    let raw;
    if (hasEnsureProjectSpace) {
      raw = await boardService.ensureProjectSpace({
        rootDir: root,
        ...(providedTitle !== undefined ? { title: providedTitle } : {}),
      });
    } else if (typeof boardService.ensureCoordinator === 'function') {
      const sessionID = `c4f-project:${root}`;
      const started = await boardService.ensureCoordinator({ sessionID, rootDir: root });
      const startedId = extractSpaceId(started);
      if (providedTitle !== undefined && startedId) {
        try {
          await boardService.swarm(startedId, OWNER_CALLER, {
            action: 'title',
            title: providedTitle,
          });
        } catch {
          // The project space exists; title refinement is best effort here.
        }
      }
      raw = {
        ...(started && typeof started === 'object' ? started : {}),
        space: startedId ?? started,
        created: Boolean(started && typeof started === 'object' ? started.created : false),
      };
    } else {
      throw new BusError('INVALID_ACTION', { field: 'ensureProjectSpace' });
    }

    const spaceId = extractSpaceId(raw);
    if (!spaceId) {
      throw new Error('project space creation returned no id');
    }
    validateSpaceId(spaceId);
    const record = sanitizeSpaceRecord(extractSpaceRecord(raw, spaceId));
    record.id = spaceId;
    if (providedTitle !== undefined && !record.title) record.title = providedTitle;
    record.project = true;
    record.active = true;
    cachedProjectSpaceId = spaceId;
    knownSpaces.set(spaceId, { ...record });
    return { spaceId, record, created: Boolean(raw && typeof raw === 'object' ? raw.created : false) };
  }

  function rememberSpace(spaceId) {
    if (!knownSpaces.has(spaceId)) {
      const record = { id: spaceId };
      if (spaceId === cachedProjectSpaceId) record.project = true;
      knownSpaces.set(spaceId, record);
    }
  }

  async function handleAuthSession(req, res, nonce) {
    const body = await readJsonBody(req);
    const provided = typeof body.token === 'string' ? body.token : '';
    const valid = provided.length > 0 && timingSafeEqualString(provided, serverToken);
    if (!valid) {
      sendJson(res, nonce, 401, {
        ok: false,
        error: 'unauthorized',
        code: 'INVALID_TOKEN',
      });
      return;
    }
    const session = sessions.create();
    sendJson(
      res,
      nonce,
      200,
      { ok: true, csrfToken: session.csrfToken },
      { 'Set-Cookie': formatSessionCookie(session.id) },
    );
  }

  async function handleAuthLogout(req, res, nonce) {
    const auth = authenticateRequest(req);
    if (!auth.ok) {
      sendUnauthorized(res, nonce);
      return;
    }
    if (auth.method === 'cookie' && !csrfValid(req, auth.session)) {
      sendJson(res, nonce, 403, {
        ok: false,
        error: 'forbidden',
        code: 'CSRF_FAILED',
      });
      return;
    }
    if (auth.method === 'cookie' && auth.sid) {
      sessions.delete(auth.sid);
    } else {
      const sid = readCookie(req.headers?.cookie, SESSION_COOKIE_NAME);
      if (sid) sessions.delete(sid);
    }
    sendJson(res, nonce, 200, { ok: true }, { 'Set-Cookie': formatClearCookie() });
  }

  function handleListSpaces(res, nonce) {
    return loadSpacesList().then(({ spaces, activeProjectSpace }) => {
      const active = spaces.find((space) => space.id === activeProjectSpace) ?? null;
      sendJson(res, nonce, 200, {
        ok: true,
        spaces,
        activeProjectSpace,
        ...(active ? { project: active } : {}),
      });
    });
  }

  function handleCreateProject(req, res, nonce) {
    return readJsonBody(req).then(async (body) => {
      const result = await ensureProjectSpace(body.title);
      sendJson(res, nonce, 200, {
        ok: true,
        space: result.record,
        spaceId: result.spaceId,
        created: result.created,
      });
    });
  }

  async function handleSnapshot(space, res, nonce) {
    validateSpaceId(space);
    rememberSpace(space);
    const status = await boardService.swarm(space, OWNER_CALLER, { action: 'status' });
    let taskResult = { tasks: [], summary: null };
    try {
      const raw = await boardService.swarm(space, OWNER_CALLER, {
        action: 'task',
        task_op: 'list',
        task: { limit: 200 },
      });
      if (raw && Array.isArray(raw.tasks)) taskResult = raw;
    } catch {
      // Snapshot remains useful with status alone on minimal board doubles.
    }
    const tasks = taskResult.tasks.map(compactTask).filter(Boolean);
    let board = { messages: [] };
    if (hasReadBoard) {
      try {
        const read = await boardService.readBoard(space, OWNER_CALLER, { limit: 25 });
        if (read && Array.isArray(read.messages)) {
          board = {
            messages: read.messages.slice(-25),
            ...(read.truncated !== undefined ? { truncated: Boolean(read.truncated) } : {}),
            ...(read.nextSince !== undefined ? { nextSince: read.nextSince } : {}),
          };
        }
      } catch {
        // Board read is best effort for the snapshot endpoint.
      }
    }
    sendJson(res, nonce, 200, {
      ok: true,
      space,
      status,
      tasks,
      taskSummary: taskResult.summary ?? null,
      board,
    });
  }

  function parseListQuery(params) {
    const parsed = taskListQuerySchema.safeParse({
      status: params.get('status') || undefined,
      owner: params.get('owner') || undefined,
      label: params.get('label') || undefined,
      limit: params.get('limit') ? Number(params.get('limit')) : undefined,
    });
    if (!parsed.success) throw new BusError('INVALID_ACTION', { field: 'limit' });
    return withoutUndefined(parsed.data);
  }

  async function handleListTasks(space, url, res, nonce) {
    validateSpaceId(space);
    rememberSpace(space);
    const task = parseListQuery(url.searchParams);
    const result = await boardService.swarm(space, OWNER_CALLER, {
      action: 'task',
      task_op: 'list',
      task,
    });
    sendJson(res, nonce, 200, {
      ok: true,
      tasks: Array.isArray(result?.tasks) ? result.tasks : [],
      ...(result?.summary ? { summary: result.summary } : {}),
    });
  }

  async function handleCreateTask(space, req, res, nonce) {
    validateSpaceId(space);
    rememberSpace(space);
    const body = await readJsonBody(req);
    const taskInput = pickTaskCreateInput(body);
    const result = await boardService.swarm(space, OWNER_CALLER, {
      action: 'task',
      task_op: 'create',
      task: taskInput,
    });
    const task = result && typeof result === 'object' && result.task !== undefined
      ? result.task
      : result;
    sendJson(res, nonce, 201, {
      ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
      ok: true,
      task,
    });
  }

  async function handleTaskDetail(space, taskId, res, nonce) {
    validateSpaceId(space);
    rememberSpace(space);
    validateTaskIdParam(taskId);
    const result = await boardService.swarm(space, OWNER_CALLER, {
      action: 'task',
      task_op: 'get',
      task: { id: taskId },
    });
    const task = result && typeof result === 'object' && result.task !== undefined
      ? result.task
      : result;
    if (!task) {
      sendJson(res, nonce, 404, { ok: false, error: 'not_found', code: 'NOT_FOUND' });
      return;
    }
    let events;
    if (hasTaskEvents) {
      events = await boardService.taskEvents(space, OWNER_CALLER, taskId);
    } else if (hasEvents) {
      events = await boardService.events(space, taskId);
    } else {
      events = synthesizeTimeline(task);
    }
    if (!Array.isArray(events)) events = [];
    sendJson(res, nonce, 200, {
      ...(task && typeof task === 'object' ? task : {}),
      ok: true,
      task,
      events,
    });
  }

  async function handleTaskAction(space, taskId, req, res, nonce) {
    validateSpaceId(space);
    rememberSpace(space);
    validateTaskIdParam(taskId);
    const body = await readJsonBody(req);
    const { op, task } = pickTaskActionInput(body, taskId);
    const result = await boardService.swarm(space, OWNER_CALLER, {
      action: 'task',
      task_op: op,
      task,
    });
    const taskResult = result && typeof result === 'object' && result.task !== undefined
      ? result.task
      : result;
    sendJson(res, nonce, 200, {
      ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
      ok: true,
      task: taskResult,
    });
  }

  async function handleInspect(space, name, res, nonce) {
    validateSpaceId(space);
    rememberSpace(space);
    if (typeof name !== 'string' || name.length === 0) {
      throw new BusError('INVALID_ID', { name });
    }
    const result = await boardService.swarm(space, OWNER_CALLER, {
      action: 'inspect',
      name,
    });
    const targets = Array.isArray(result?.targets) ? result.targets : [];
    const target = targets[0] ?? null;
    sendJson(res, nonce, 200, {
      ok: true,
      space,
      targets,
      ...(target
        ? {
            target,
            name: target.name,
            diffStat: target.diffStat,
            changedFiles: target.changedFiles,
            aheadCount: target.aheadCount,
            mergeable: target.mergeable,
            conflictFiles: target.conflictFiles,
          }
        : {}),
    });
  }

  async function handleBoardPost(space, req, res, nonce) {
    validateSpaceId(space);
    rememberSpace(space);
    if (!hasPostMessage) {
      throw new BusError('INVALID_ACTION', { field: 'postMessage' });
    }
    const body = await readJsonBody(req);
    const input = {};
    if (typeof body.text === 'string') input.text = body.text;
    if (body.channel !== undefined && body.channel !== null) {
      if (typeof body.channel !== 'string') {
        throw new BusError('INVALID_CHANNEL', { channel: body.channel });
      }
      if (body.channel.length > 0) input.channel = body.channel;
    }
    const result = await boardService.postMessage(space, OWNER_CALLER, input);
    const seq = result && typeof result === 'object' ? result.seq : undefined;
    const channel = result && typeof result === 'object' ? result.channel : input.channel;
    sendJson(res, nonce, 201, {
      ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
      ok: true,
      message: {
        seq,
        channel: channel ?? 'main',
        from: OWNER_CALLER,
        text: input.text ?? '',
        time: now(),
      },
    });
  }

  async function handleDeliveriesRetry(space, res, nonce) {
    validateSpaceId(space);
    rememberSpace(space);
    if (hasRetryDeadLetters) {
      const result = await deliveryPump.retryDeadLetters(space);
      sendJson(res, nonce, 200, {
        ok: true,
        supported: true,
        ...(result && typeof result === 'object' && !Array.isArray(result)
          ? result
          : { retried: Number(result) || 0 }),
      });
      return;
    }
    sendJson(res, nonce, 200, {
      ok: true,
      supported: false,
      retried: 0,
    });
  }

  async function handleRequest(req, res) {
    const nonce = generateNonce();
    try {
      const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
      const hostHeader = readHeader(req.headers, 'host');
      if (!validateHost(hostHeader, boundPort)) {
        sendJson(res, nonce, 403, { ok: false, error: 'forbidden', code: 'FORBIDDEN_HOST' });
        return;
      }
      const originHeader = readHeader(req.headers, 'origin');
      if (!validateOrigin(originHeader, boundPort)) {
        sendJson(res, nonce, 403, { ok: false, error: 'forbidden', code: 'FORBIDDEN_ORIGIN' });
        return;
      }
      if (method !== 'GET' && method !== 'POST') {
        sendJson(
          res,
          nonce,
          405,
          { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' },
          { Allow: 'GET, POST' },
        );
        return;
      }

      let url;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        sendJson(res, nonce, 400, { ok: false, error: 'validation_error', code: 'INVALID_URL' });
        return;
      }
      if (hasCredentialsInQuery(url)) {
        sendJson(res, nonce, 400, {
          ok: false,
          error: 'validation_error',
          code: 'CREDENTIALS_IN_QUERY',
        });
        return;
      }

      const pathname = url.pathname.length > 1 && url.pathname.endsWith('/')
        ? url.pathname.slice(0, -1)
        : url.pathname;

      if (pathname === '/api/auth/session' || pathname === '/api/auth/logout') {
        const authKey = `auth:${req.socket?.remoteAddress ?? 'unknown'}`;
        const authCheck = authLimiter.check(authKey);
        if (!authCheck.allowed) {
          const retryAfter = Math.max(1, Math.ceil(authCheck.retryAfterMs / 1000));
          sendJson(
            res,
            nonce,
            429,
            { ok: false, error: 'rate_limited', code: 'RATE_LIMITED' },
            { 'Retry-After': String(retryAfter) },
          );
          return;
        }
      }
      if (pathname.startsWith('/api/')) {
        const clientKey = `api:${req.socket?.remoteAddress ?? 'unknown'}`;
        const check = generalLimiter.check(clientKey);
        if (!check.allowed) {
          const retryAfter = Math.max(1, Math.ceil(check.retryAfterMs / 1000));
          sendJson(
            res,
            nonce,
            429,
            { ok: false, error: 'rate_limited', code: 'RATE_LIMITED' },
            { 'Retry-After': String(retryAfter) },
          );
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/') {
        send(res, nonce, 200, renderAppHtml(nonce), { contentType: 'text/html; charset=utf-8' });
        return;
      }
      if (req.method === 'GET' && pathname === '/styles.css') {
        send(res, nonce, 200, STYLES_CSS, { contentType: 'text/css; charset=utf-8' });
        return;
      }
      if (req.method === 'GET' && pathname === '/app.js') {
        send(res, nonce, 200, APP_JS, { contentType: 'application/javascript; charset=utf-8' });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, nonce, 200, {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
        });
        return;
      }
      if (pathname === '/api/auth/session') {
        if (req.method !== 'POST') {
          sendJson(
            res,
            nonce,
            405,
            { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' },
            { Allow: 'GET, POST' },
          );
          return;
        }
        await handleAuthSession(req, res, nonce);
        return;
      }
      if (pathname === '/api/auth/logout') {
        if (req.method !== 'POST') {
          sendJson(
            res,
            nonce,
            405,
            { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' },
            { Allow: 'GET, POST' },
          );
          return;
        }
        await handleAuthLogout(req, res, nonce);
        return;
      }

      if (!pathname.startsWith('/api/')) {
        sendJson(res, nonce, 404, { ok: false, error: 'not_found', code: 'NOT_FOUND' });
        return;
      }

      const auth = authenticateRequest(req);
      if (!auth.ok) {
        sendUnauthorized(res, nonce);
        return;
      }
      if (req.method === 'POST' && auth.method === 'cookie' && !csrfValid(req, auth.session)) {
        sendJson(res, nonce, 403, {
          ok: false,
          error: 'forbidden',
          code: 'CSRF_FAILED',
        });
        return;
      }

      let segments;
      try {
        segments = pathname.split('/').slice(1).map((part) => decodeURIComponent(part));
      } catch {
        sendJson(res, nonce, 400, { ok: false, error: 'validation_error', code: 'INVALID_URL' });
        return;
      }

      // /api/spaces
      if (segments.length === 2 && segments[0] === 'api' && segments[1] === 'spaces') {
        if (req.method !== 'GET') {
          sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
          return;
        }
        await handleListSpaces(res, nonce);
        return;
      }

      // /api/spaces/project
      if (
        segments.length === 3
        && segments[0] === 'api'
        && segments[1] === 'spaces'
        && segments[2] === 'project'
      ) {
        if (req.method !== 'POST') {
          sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
          return;
        }
        await handleCreateProject(req, res, nonce);
        return;
      }

      // /api/spaces/:space/...
      if (segments.length >= 4 && segments[0] === 'api' && segments[1] === 'spaces') {
        const space = segments[2];
        validateSpaceId(space);

        if (segments.length === 4 && segments[3] === 'snapshot') {
          if (req.method !== 'GET') {
            sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
            return;
          }
          await handleSnapshot(space, res, nonce);
          return;
        }

        if (segments.length === 4 && segments[3] === 'tasks') {
          if (req.method === 'GET') {
            await handleListTasks(space, url, res, nonce);
            return;
          }
          if (req.method === 'POST') {
            await handleCreateTask(space, req, res, nonce);
            return;
          }
          sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
          return;
        }

        if (segments.length === 5 && segments[3] === 'tasks') {
          if (req.method !== 'GET') {
            sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
            return;
          }
          await handleTaskDetail(space, segments[4], res, nonce);
          return;
        }

        if (segments.length === 6 && segments[3] === 'tasks' && segments[5] === 'action') {
          if (req.method !== 'POST') {
            sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
            return;
          }
          await handleTaskAction(space, segments[4], req, res, nonce);
          return;
        }

        if (segments.length === 5 && segments[3] === 'inspect') {
          if (req.method !== 'GET') {
            sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
            return;
          }
          await handleInspect(space, segments[4], res, nonce);
          return;
        }

        if (segments.length === 5 && segments[3] === 'board' && segments[4] === 'post') {
          if (req.method !== 'POST') {
            sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
            return;
          }
          await handleBoardPost(space, req, res, nonce);
          return;
        }

        if (
          segments.length === 5
          && segments[3] === 'deliveries'
          && segments[4] === 'retry'
        ) {
          if (req.method !== 'POST') {
            sendJson(res, nonce, 405, { ok: false, error: 'method_not_allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
            return;
          }
          await handleDeliveriesRetry(space, res, nonce);
          return;
        }

        sendJson(res, nonce, 404, { ok: false, error: 'not_found', code: 'NOT_FOUND' });
        return;
      }

      sendJson(res, nonce, 404, { ok: false, error: 'not_found', code: 'NOT_FOUND' });
    } catch (err) {
      sendError(res, nonce, err);
    }
  }

  const server = http.createServer((req, res) => {
    // Early rejections (401/403/405/429) may respond before reading a POST body;
    // drain any unread request bytes once the response finishes so keep-alive
    // sockets stay reusable.
    res.on('finish', () => {
      try {
        if (!req.complete && typeof req.resume === 'function') req.resume();
      } catch {
        // ignore drain failure
      }
    });
    handleRequest(req, res).catch(() => {
      if (!res.writableEnded && !res.destroyed) {
        try {
          sendError(res, generateNonce(), { code: 'INTERNAL' });
        } catch {
          try {
            res.destroy();
          } catch {
            // ignore
          }
        }
      }
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  function listenOn(serverInstance, tryPort) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        serverInstance.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        serverInstance.removeListener('error', onError);
        resolve();
      };
      serverInstance.once('error', onError);
      serverInstance.once('listening', onListening);
      try {
        serverInstance.listen(tryPort, '127.0.0.1');
      } catch (err) {
        serverInstance.removeListener('error', onError);
        serverInstance.removeListener('listening', onListening);
        reject(err);
      }
    });
  }

  const requestedPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 4098;
  let listenPort = requestedPort;
  let attempts = 0;
  for (;;) {
    try {
      await listenOn(server, listenPort);
      break;
    } catch (err) {
      if (
        err
        && err.code === 'EADDRINUSE'
        && strictPort !== true
        && requestedPort !== 0
        && attempts < 20
        && listenPort < 65535
      ) {
        listenPort += 1;
        attempts += 1;
        continue;
      }
      throw err;
    }
  }

  const address = server.address();
  boundPort = address && typeof address === 'object' && Number.isInteger(address.port)
    ? address.port
    : listenPort;
  boundUrl = `http://127.0.0.1:${boundPort}`;

  let closePromise = null;
  function close() {
    if (closePromise) return closePromise;
    closePromise = new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(() => finish());
      } catch {
        finish();
      }
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch {
          // ignore
        }
      }
    });
    return closePromise;
  }

  return {
    server,
    port: boundPort,
    url: boundUrl,
    close,
    token: serverToken,
  };
}
