import fs from 'node:fs/promises';
import { resolveServiceStateFile } from './config.js';
import { appendPersistentToRef, resolveModelMetadata } from './model-metadata.js';
import { readServiceState } from './state-file.js';

export class OpenCodeBridgeError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'OpenCodeBridgeError';
    if (typeof options === 'number') {
      this.status = options;
      this.body = undefined;
    } else {
      this.status = options?.status;
      this.body = options?.body;
      if (options?.cause !== undefined) this.cause = options.cause;
    }
  }
}

/**
 * Real OpenCode 2.7.0 /api/event payload types accepted by this server.
 * Legacy mock aliases (session.tool.started, session.tool.completed,
 * session.step.completed) and legacy types rejected by 2.7 (env_secret.updated)
 * are intentionally NOT included in the real list; the wait engine still
 * tolerates mock aliases. Dynamic `rpc.*` template events are allowed via
 * `isValidEventType`.
 */
export const VALID_EVENT_TYPES = new Set([
  'agent.updated',
  'artifact.updated',
  'command.updated',
  'config.updated',
  'credential.switched',
  'credential.updated',
  'experimental.job.updated',
  'experimental.mcp.event',
  'experimental.push.updated',
  'filesystem.changed',
  'form.cancelled',
  'form.created',
  'form.replied',
  'installation.update-available',
  'installation.updated',
  'integration.updated',
  'location.shutdown',
  'mcp.resources.changed',
  'mcp.status.changed',
  'model.updated',
  'models-dev.refreshed',
  'permission.asked',
  'permission.replied',
  'persistent-pty.added',
  'persistent-pty.removed',
  'persistent-pty.updated',
  'plugin.updated',
  'project.updated',
  'provider.updated',
  'pty.created',
  'pty.deleted',
  'pty.exited',
  'pty.updated',
  'reference.updated',
  'session.agent.selected',
  'session.archived',
  'session.asset.added',
  'session.asset.removed',
  'session.asset.updated',
  'session.compaction.delta',
  'session.compaction.ended',
  'session.compaction.failed',
  'session.compaction.started',
  'session.created',
  'session.deleted',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.execution.started',
  'session.execution.succeeded',
  'session.forked',
  'session.idle',
  'session.inbox.cancelled',
  'session.inbox.delivered',
  'session.inbox.delivery.changed',
  'session.inbox.enqueued',
  'session.instructions.updated',
  'session.metadata.updated',
  'session.model.selected',
  'session.moved',
  'session.permissions',
  'session.reasoning.delta',
  'session.reasoning.ended',
  'session.reasoning.started',
  'session.renamed',
  'session.retry.scheduled',
  'session.revert.cleared',
  'session.revert.committed',
  'session.revert.staged',
  'session.shell.ended',
  'session.shell.started',
  'session.skill.activated',
  'session.status',
  'session.step.ended',
  'session.step.failed',
  'session.step.first-token',
  'session.step.started',
  'session.step.streamed',
  'session.synthetic',
  'session.text.delta',
  'session.text.ended',
  'session.text.started',
  'session.tool.called',
  'session.tool.durable',
  'session.tool.failed',
  'session.tool.input.delta',
  'session.tool.input.ended',
  'session.tool.input.started',
  'session.tool.progress',
  'session.tool.success',
  'session.unarchived',
  'session.usage.updated',
  'session.viewed',
  'shell.created',
  'shell.deleted',
  'shell.exited',
  'skill.updated',
  'tui.command.execute',
  'tui.prompt.append',
  'tui.session.select',
  'tui.toast.show',
  'vcs.branch.updated',
  'websearch.updated',
  'worktree.resolved',
  'worktree.updated',
]);

const DEFAULT_EVENT_TYPES = [
  'session.idle',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'permission.asked',
  'permission.replied',
  'session.step.started',
  'session.step.ended',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.instructions.updated',
];

const RPC_EVENT_TYPE = /^rpc\.[^\s]+$/;

function isValidEventType(type) {
  return VALID_EVENT_TYPES.has(type) || RPC_EVENT_TYPE.test(type);
}

function normalizeEventTypes(types) {
  const result = new Set(DEFAULT_EVENT_TYPES);
  const requested = Array.isArray(types) ? types : (types ? [types] : []);
  for (const type of requested) {
    if (typeof type === 'string' && isValidEventType(type)) result.add(type);
  }
  return [...result];
}

function str(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.enabled === false) return null;
  const providerID = str(
    raw.providerID !== undefined ? raw.providerID : raw.provider?.id,
    '',
  );
  const id = str(raw.id !== undefined ? raw.id : raw.modelID, '');
  if (!id) return null;
  const name = str(raw.name, id);
  const variants = [];
  if (Array.isArray(raw.variants)) {
    for (const variant of raw.variants) {
      const variantID = typeof variant === 'string' ? variant : str(variant?.id, '');
      if (variantID) variants.push(variantID);
    }
  }
  const metadata = resolveModelMetadata(raw, variants);
  let ref = providerID ? `${providerID}/${id}` : id;
  if (metadata.variants.length > 0) ref += `#${metadata.variants.join(',')}`;
  if (metadata.supportsPersistent) ref = appendPersistentToRef(ref);
  return {
    ref,
    providerID,
    id,
    name,
    variants: metadata.variants,
    reasoning: metadata.reasoning,
    supportsPersistent: metadata.supportsPersistent,
  };
}

function normalizeAgent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.hidden === true) return null;
  const id = str(raw.id !== undefined ? raw.id : raw.name, '');
  if (!id) return null;
  return {
    id,
    name: str(raw.name, id),
    mode: str(raw.mode, ''),
    description: str(raw.description, ''),
  };
}

function normalizeCommand(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = str(raw.name, '');
  if (!name) return null;
  return {
    name,
    description: str(raw.description, ''),
  };
}

function normalizeSkill(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(raw.id !== undefined ? raw.id : raw.name, '');
  if (!id) return null;
  return {
    id,
    name: str(raw.name, id),
    description: str(raw.description, ''),
  };
}

function normalizeMcpEntry(item) {
  if (Array.isArray(item)) {
    const name = str(item[0], '');
    if (!name) return null;
    const cfg = item[1];
    const status = cfg && typeof cfg === 'object' && cfg.status !== undefined && cfg.status !== null
      ? String(cfg.status)
      : (typeof cfg === 'string' && cfg ? cfg : 'unknown');
    return { name, status };
  }
  if (typeof item === 'string') {
    return item ? { name: item, status: 'unknown' } : null;
  }
  if (item && typeof item === 'object') {
    const rawName = item.name !== undefined ? item.name : item.id;
    if (rawName === undefined || rawName === null || String(rawName) === '') return null;
    return {
      name: String(rawName),
      status: item.status !== undefined && item.status !== null ? String(item.status) : 'unknown',
    };
  }
  return null;
}

function normalizeMcpList(raw) {
  let items;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (raw && typeof raw === 'object') {
    items = Object.entries(raw).map(([name, cfg]) => [name, cfg]);
  } else {
    items = [];
  }
  const out = [];
  for (const item of items) {
    const normalized = normalizeMcpEntry(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

function matchesQuery(fields, needle) {
  if (!needle) return true;
  for (const field of fields) {
    if (typeof field === 'string' && field.toLowerCase().includes(needle)) return true;
  }
  return false;
}

const CATALOG_SECTIONS = ['models', 'agents', 'commands', 'skills', 'mcp'];
const CATALOG_ENDPOINTS = {
  models: '/api/model',
  agents: '/api/agent',
  commands: '/api/command',
  skills: '/api/skill',
  mcp: '/api/mcp',
};
const CATALOG_CTX_METHODS = {
  models: ['model', 'list'],
  agents: ['agent', 'list'],
  commands: ['command', 'list'],
  skills: ['skill', 'list'],
  mcp: ['mcp', 'list'],
};

function combineAbortSignals(timeoutMs, callerSignal) {
  const signals = [];
  if (callerSignal) signals.push(callerSignal);
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      signals.push(AbortSignal.timeout(timeoutMs));
    }
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any(signals);
  }
  const ac = new AbortController();
  for (const sig of signals) {
    if (sig.aborted) {
      try {
        ac.abort(sig.reason);
      } catch {
        ac.abort();
      }
      return ac.signal;
    }
    sig.addEventListener(
      'abort',
      () => {
        try {
          ac.abort(sig.reason);
        } catch {
          ac.abort();
        }
      },
      { once: true },
    );
  }
  return ac.signal;
}

export function createOpenCodeBridge({
  ctx = null,
  config = {},
  env = process.env,
  fetchImpl = null,
  bridgeTimeoutMs = null,
} = {}) {
  const serviceStateFile = (typeof config?.serviceStateFile === 'string' && config.serviceStateFile)
    ? config.serviceStateFile
    : resolveServiceStateFile(env || process.env);
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const rawTimeoutMs = bridgeTimeoutMs ?? config?.bridgeTimeoutMs;
  const parsedTimeoutMs = Number(rawTimeoutMs);
  const defaultBridgeTimeoutMs =
    Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs > 0 ? parsedTimeoutMs : 30_000;

  let cachedService = null;
  let cachedKey = null;
  let cachedResolved = false;

  async function getServiceInfo() {
    let stat;
    try {
      stat = await fs.stat(serviceStateFile);
    } catch {
      cachedService = null;
      cachedKey = null;
      cachedResolved = true;
      return null;
    }
    const key = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
    if (cachedResolved && cachedKey === key) return cachedService;
    const data = await readServiceState(serviceStateFile);
    cachedKey = key;
    cachedResolved = true;
    if (!data || typeof data.url !== 'string' || !data.url) {
      cachedService = null;
      return null;
    }
    cachedService = data;
    return data;
  }

  function sessionPart(sessionID) {
    return encodeURIComponent(String(sessionID));
  }

  async function apiRequest(method, apiPath, { query, body, signal, timeoutMs } = {}) {
    const info = await getServiceInfo();
    if (!info || !info.url) {
      throw new OpenCodeBridgeError(
        'OpenCode service state is unavailable (service.json not found or invalid)',
        { status: 503 },
      );
    }
    const base = String(info.url).replace(/\/+$/, '');
    const rawPath = String(apiPath ?? '');
    const suffix = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    let url;
    try {
      url = new URL(base + suffix);
    } catch (err) {
      throw new OpenCodeBridgeError(`Invalid OpenCode service URL: ${err?.message ?? err}`, {
        status: 502,
      });
    }
    if (query && typeof query === 'object') {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item !== undefined && item !== null) {
              url.searchParams.append(key, String(item));
            }
          }
        } else {
          url.searchParams.append(key, String(value));
        }
      }
    }

    const headers = {
      Authorization: `Basic ${Buffer.from(`opencode:${info.password ?? ''}`, 'utf8').toString('base64')}`,
      Accept: 'application/json',
    };
    let serializedBody;
    if (body !== undefined) {
      serializedBody = JSON.stringify(body);
      if (serializedBody !== undefined) headers['Content-Type'] = 'application/json';
    }

    const methodUpper = String(method ?? 'GET').toUpperCase();
    const isEventStream = suffix.startsWith('/api/event');
    const effectiveTimeoutMs =
      timeoutMs !== undefined
        ? timeoutMs
        : isEventStream
          ? 0
          : defaultBridgeTimeoutMs;
    const requestSignal = combineAbortSignals(effectiveTimeoutMs, signal);
    let res;
    let timeoutTimer = null;
    const requestPromise = doFetch(url.toString(), {
      method: methodUpper,
      headers,
      body: serializedBody,
      signal: requestSignal,
    });
    if (typeof effectiveTimeoutMs === 'number' && effectiveTimeoutMs > 0) {
      const timeoutError = Object.assign(
        new Error(
          `OpenCode API ${methodUpper} ${suffix} request timed out after ${effectiveTimeoutMs}ms`,
        ),
        { isTimeout: true },
      );
      const timeoutPromise = new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => reject(timeoutError), effectiveTimeoutMs);
        if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
      });
      try {
        res = await Promise.race([requestPromise, timeoutPromise]);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err?.isTimeout || requestSignal?.aborted) {
          throw new OpenCodeBridgeError(
            `OpenCode API ${methodUpper} ${suffix} request timed out after ${effectiveTimeoutMs}ms`,
            { status: 504, cause: err },
          );
        }
        if (err?.name === 'AbortError') throw err;
        throw new OpenCodeBridgeError(
          `OpenCode API ${methodUpper} ${suffix} request failed: ${err?.message ?? err}`,
          { cause: err },
        );
      } finally {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
      }
    } else {
      try {
        res = await requestPromise;
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err?.name === 'AbortError') throw err;
        throw new OpenCodeBridgeError(
          `OpenCode API ${methodUpper} ${suffix} request failed: ${err?.message ?? err}`,
          { cause: err },
        );
      }
    }

    let text = '';
    try {
      text = await res.text();
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err?.name === 'AbortError') throw err;
      if (
        typeof effectiveTimeoutMs === 'number' &&
        effectiveTimeoutMs > 0 &&
        requestSignal?.aborted
      ) {
        throw new OpenCodeBridgeError(
          `OpenCode API ${methodUpper} ${suffix} request timed out after ${effectiveTimeoutMs}ms`,
          { status: 504, cause: err },
        );
      }
      text = '';
    }

    if (!res.ok) {
      let parsedBody = text;
      if (text) {
        try {
          parsedBody = JSON.parse(text);
        } catch {
          // keep raw text
        }
      }
      throw new OpenCodeBridgeError(
        `OpenCode API ${methodUpper} ${suffix} failed with HTTP ${res.status}`,
        { status: res.status, body: parsedBody },
      );
    }

    if (res.status === 204 || text === '') return null;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.prototype.hasOwnProperty.call(parsed, 'data')
    ) {
      return parsed.data;
    }
    return parsed;
  }

  async function getCatalog({ dir, section = 'all', provider, query } = {}) {
    const requestedSection = typeof section === 'string' ? section.trim().toLowerCase() : 'all';
    const activeSection = CATALOG_SECTIONS.includes(requestedSection) ? requestedSection : 'all';
    const wanted = activeSection === 'all' ? CATALOG_SECTIONS : [activeSection];
    const info = await getServiceInfo();
    const canUseCtx = !info && ctx && typeof ctx === 'object';
    const queryParams = dir ? { 'location[directory]': dir } : undefined;

    const rawResults = {};
    await Promise.all(
      wanted.map(async (key) => {
        const [domain, listMethod] = CATALOG_CTX_METHODS[key];
        if (
          canUseCtx &&
          ctx?.[domain] &&
          typeof ctx[domain][listMethod] === 'function'
        ) {
          rawResults[key] = await ctx[domain][listMethod]();
        } else {
          rawResults[key] = await apiRequest('GET', CATALOG_ENDPOINTS[key], {
            query: queryParams,
          });
        }
      }),
    );

    const needle = typeof query === 'string' && query.trim()
      ? query.trim().toLowerCase()
      : '';
    const providerFilter = typeof provider === 'string' && provider.trim()
      ? provider.trim()
      : '';

    let models = wanted.includes('models')
      ? asArray(rawResults.models).map(normalizeModel).filter(Boolean)
      : [];
    let agents = wanted.includes('agents')
      ? asArray(rawResults.agents).map(normalizeAgent).filter(Boolean)
      : [];
    let commands = wanted.includes('commands')
      ? asArray(rawResults.commands).map(normalizeCommand).filter(Boolean)
      : [];
    let skills = wanted.includes('skills')
      ? asArray(rawResults.skills).map(normalizeSkill).filter(Boolean)
      : [];
    let mcp = wanted.includes('mcp') ? normalizeMcpList(rawResults.mcp) : [];

    if (providerFilter) {
      models = models.filter((m) => m.providerID === providerFilter);
    }
    if (needle) {
      models = models.filter((m) => matchesQuery([m.ref, m.name, m.id, m.providerID], needle));
      agents = agents.filter((a) => matchesQuery([a.id, a.name, a.mode, a.description], needle));
      commands = commands.filter((c) => matchesQuery([c.name, c.description], needle));
      skills = skills.filter((s) => matchesQuery([s.id, s.name, s.description], needle));
      mcp = mcp.filter((m) => matchesQuery([m.name, m.status], needle));
    }

    return {
      directory: dir ?? null,
      models,
      agents,
      commands,
      skills,
      mcp,
    };
  }

  async function createSession(payload) {
    return apiRequest('POST', '/api/session', { body: payload });
  }

  async function promptSession(sessionID, payload) {
    return apiRequest('POST', `/api/session/${sessionPart(sessionID)}/prompt`, { body: payload });
  }

  async function commandSession(sessionID, payload) {
    return apiRequest('POST', `/api/session/${sessionPart(sessionID)}/command`, { body: payload });
  }

  async function switchModel(sessionID, model) {
    return apiRequest('POST', `/api/session/${sessionPart(sessionID)}/model`, {
      body: { model },
    });
  }

  async function getSession(sessionID) {
    return apiRequest('GET', `/api/session/${sessionPart(sessionID)}`);
  }

  async function listSessions(query = {}) {
    const params = { ...(query && typeof query === 'object' ? query : {}) };
    if (params.dir !== undefined && params.dir !== null) {
      if (params['location[directory]'] === undefined) {
        params['location[directory]'] = params.dir;
      }
      delete params.dir;
    }
    return apiRequest('GET', '/api/session', { query: params });
  }

  async function getActiveSessions() {
    const res = await apiRequest('GET', '/api/session/active');
    if (res instanceof Map) return res;
    if (Array.isArray(res)) return res;
    if (res && typeof res === 'object') return res;
    return {};
  }

  async function getInbox(sessionID) {
    const res = await apiRequest('GET', `/api/session/${sessionPart(sessionID)}/inbox`);
    if (Array.isArray(res)) return res;
    if (res && typeof res === 'object') {
      if (
        Object.prototype.hasOwnProperty.call(res, 'items') ||
        Object.prototype.hasOwnProperty.call(res, 'data') ||
        Object.prototype.hasOwnProperty.call(res, 'count')
      ) {
        return res;
      }
    }
    return [];
  }

  async function getMessages(sessionID, query = {}) {
    const source = query && typeof query === 'object' ? query : {};
    const params = {};
    for (const key of ['order', 'limit', 'cursor', 'type']) {
      if (source[key] !== undefined && source[key] !== null) params[key] = source[key];
    }
    const res = await apiRequest('GET', `/api/session/${sessionPart(sessionID)}/message`, {
      query: params,
    });
    if (Array.isArray(res)) return res;
    if (Array.isArray(res?.messages)) return res.messages;
    return [];
  }

  async function interruptSession(sessionID, { resume } = {}) {
    let query;
    if (resume !== undefined) {
      const flag = resume === true || resume === 'true' || resume === 1;
      query = { resume: flag ? 'true' : 'false' };
    }
    return apiRequest('POST', `/api/session/${sessionPart(sessionID)}/interrupt`, { query });
  }

  async function listPermissions(sessionID) {
    const path = sessionID
      ? `/api/session/${sessionPart(sessionID)}/permission`
      : '/api/permission/request';
    const res = await apiRequest('GET', path);
    return Array.isArray(res) ? res : [];
  }

  async function replyPermission(sessionID, requestID, decision) {
    return apiRequest(
      'POST',
      `/api/session/${sessionPart(sessionID)}/permission/${sessionPart(requestID)}/reply`,
      { body: { decision } },
    );
  }

  async function* subscribeEvents({ types, signal } = {}) {
    const eventTypes = normalizeEventTypes(types);

    if (ctx && ctx.event && typeof ctx.event.subscribe === 'function') {
      let iterable;
      try {
        iterable = ctx.event.subscribe({ types: eventTypes, signal });
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') return;
        throw err;
      }
      try {
        for await (const event of iterable) yield event;
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') return;
        throw err;
      }
      return;
    }

    const info = await getServiceInfo();
    if (!info || !info.url) {
      throw new OpenCodeBridgeError(
        'OpenCode service state is unavailable (service.json not found or invalid)',
        { status: 503 },
      );
    }

    let url;
    try {
      url = new URL(String(info.url).replace(/\/+$/, '') + '/api/event');
    } catch (err) {
      throw new OpenCodeBridgeError(`Invalid OpenCode service URL: ${err?.message ?? err}`, {
        status: 502,
      });
    }
    for (const type of eventTypes) url.searchParams.append('types', type);

    const ac = new AbortController();
    const abortFromCaller = () => {
      try {
        ac.abort(signal?.reason);
      } catch {
        ac.abort();
      }
    };
    if (signal) {
      if (signal.aborted) abortFromCaller();
      else signal.addEventListener('abort', abortFromCaller, { once: true });
    }

    let reader = null;
    try {
      if (ac.signal.aborted) return;
      let res;
      try {
        res = await doFetch(url.toString(), {
          method: 'GET',
          headers: {
            Authorization: `Basic ${Buffer.from(`opencode:${info.password ?? ''}`, 'utf8').toString('base64')}`,
            Accept: 'text/event-stream',
          },
          signal: ac.signal,
        });
      } catch (err) {
        if (ac.signal.aborted || err?.name === 'AbortError') return;
        throw new OpenCodeBridgeError(
          `Failed to subscribe to OpenCode events: ${err?.message ?? err}`,
          { cause: err },
        );
      }

      if (!res.ok) {
        let body = '';
        try {
          body = await res.text();
        } catch {
          // ignore body read failure
        }
        throw new OpenCodeBridgeError(
          `OpenCode event stream failed with HTTP ${res.status}`,
          { status: res.status, body },
        );
      }
      if (!res.body || typeof res.body.getReader !== 'function') return;

      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let dataLines = [];

      const flushEvent = (payload) => {
        if (!payload || payload === '[DONE]') return null;
        try {
          return JSON.parse(payload);
        } catch {
          return null;
        }
      };

      while (true) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          if (ac.signal.aborted || err?.name === 'AbortError') return;
          throw new OpenCodeBridgeError(
            `OpenCode event stream failed: ${err?.message ?? err}`,
            { cause: err },
          );
        }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newlineIndex;
        while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
          let line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line === '') {
            if (dataLines.length > 0) {
              const parsed = flushEvent(dataLines.join('\n'));
              dataLines = [];
              if (parsed !== null) yield parsed;
            }
            continue;
          }
          if (line.startsWith(':')) continue;
          if (line.startsWith('data:')) {
            let data = line.slice(5);
            if (data.startsWith(' ')) data = data.slice(1);
            dataLines.push(data);
          }
          // Ignore event:, id:, retry: fields.
        }
      }
      buffer += decoder.decode();
      if (buffer) {
        // Process a trailing line without a final newline.
        let line = buffer;
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line.startsWith(':') && line.startsWith('data:')) {
          let data = line.slice(5);
          if (data.startsWith(' ')) data = data.slice(1);
          dataLines.push(data);
        }
      }
      if (dataLines.length > 0) {
        const parsed = flushEvent(dataLines.join('\n'));
        if (parsed !== null) yield parsed;
      }
    } finally {
      if (signal) signal.removeEventListener?.('abort', abortFromCaller);
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      }
      try {
        if (!ac.signal.aborted) ac.abort();
      } catch {
        // ignore
      }
    }
  }

  return {
    getServiceInfo,
    apiRequest,
    getCatalog,
    createSession,
    promptSession,
    commandSession,
    switchModel,
    getSession,
    listSessions,
    getActiveSessions,
    getInbox,
    getMessages,
    interruptSession,
    listPermissions,
    replyPermission,
    subscribeEvents,
  };
}
