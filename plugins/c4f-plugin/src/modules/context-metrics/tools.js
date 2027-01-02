import {
  CONTEXT_METRIC_DESCRIPTION,
  CONTEXT_METRIC_INPUT,
  CONTEXT_METRIC_TOOL,
  CONTEXT_STATUS_DESCRIPTION,
  CONTEXT_STATUS_INPUT,
  CONTEXT_STATUS_TOOL,
} from './schema.js';
import { deriveContextStatus } from './context.js';
import { normalizeMessage } from './messages.js';
import { latencyData, throughputData, tokenDeltaData } from './metrics.js';
import { createModelCatalog } from './model-catalog.js';
import { renderContextStatus, renderMetricsReport } from './render.js';

const DEFAULT_CONCURRENCY = 4;

function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' ? error.message : String(error);
}

function plainObject(input) {
  if (input === undefined) return {};
  const prototype = input && typeof input === 'object' ? Object.getPrototypeOf(input) : undefined;
  if (
    !input
    || typeof input !== 'object'
    || Array.isArray(input)
    || (prototype !== Object.prototype && prototype !== null)
  ) {
    throw new Error('input must be a plain object');
  }
  return input;
}

function rejectUnknownKeys(input, allowed, toolName) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new Error(`unknown input ${JSON.stringify(key)} for ${toolName}; allowed: ${allowed.join(' | ')}`);
    }
  }
}

function normalizeStatusArgs(input) {
  const raw = plainObject(input);
  rejectUnknownKeys(raw, ['session'], CONTEXT_STATUS_TOOL);
  if (raw.session !== undefined && (typeof raw.session !== 'string' || !raw.session.trim())) {
    throw new Error('session must be a non-empty string');
  }
  return { session: raw.session?.trim() };
}

function normalizeMetricArgs(input, { currentSessionID, maxSessions }) {
  const raw = plainObject(input);
  rejectUnknownKeys(raw, ['sessions', 'format'], CONTEXT_METRIC_TOOL);

  const format = raw.format === undefined ? 'text' : raw.format;
  if (format !== 'text' && format !== 'json') {
    throw new Error('format must be one of: text | json');
  }

  let sessions;
  if (raw.sessions === undefined) {
    if (!currentSessionID) throw new Error('current session is unavailable; pass sessions explicitly');
    sessions = [currentSessionID];
  } else {
    if (!Array.isArray(raw.sessions)) throw new Error('sessions must be an array of session IDs');
    const seen = new Set();
    sessions = [];
    for (const value of raw.sessions) {
      if (typeof value !== 'string' || !value.trim()) {
        throw new Error('sessions must contain non-empty strings');
      }
      const trimmed = value.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        sessions.push(trimmed);
      }
    }
    if (sessions.length === 0) throw new Error('sessions must contain at least one session id');
    if (sessions.length > maxSessions) {
      throw new Error(`sessions may contain at most ${maxSessions} session ids`);
    }
  }
  return { sessions, format };
}

async function resolveSessionInfo({ ctx, api, sessionID }) {
  let lastError;
  if (typeof ctx?.session?.get === 'function') {
    try {
      const raw = await ctx.session.get({ sessionID });
      const info = raw?.data ?? raw;
      if (info && typeof info === 'object') return info;
    } catch (error) {
      lastError = error;
    }
  }
  try {
    return await api.getSession(sessionID);
  } catch (error) {
    throw lastError ?? error;
  }
}

async function mapLimit(items, limit, fn) {
  const results = Array.from({ length: items.length });
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  async function worker() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function withoutIdentity(item) {
  if (!item || typeof item !== 'object') return item;
  const { session_id: _sessionId, label: _label, ...rest } = item;
  return rest;
}

async function computeSessionMetric({ ctx, api, modelCatalog, sessionID }) {
  const info = await resolveSessionInfo({ ctx, api, sessionID });
  const rawMessages = await api.listMessages(sessionID, { type: 'assistant' });
  const messages = rawMessages.map((raw) => normalizeMessage(sessionID, raw));
  const modelLimit = await modelCatalog.limitFor(info?.model);
  const parent = info?.parentID ?? info?.parent_id ?? null;
  return {
    sessionID,
    info,
    messages,
    context: deriveContextStatus(messages, modelLimit),
    role: parent ? 'subagent' : 'primary',
    parent,
  };
}

function buildMetricPayload(results) {
  const successful = results.filter((result) => result.ok);
  const entries = successful.map((result) => ({
    sessionId: result.sessionID,
    label: result.sessionID,
  }));
  const allMessages = successful.flatMap((result) => result.messages);

  const tokenDelta = tokenDeltaData(entries, allMessages);
  const throughput = throughputData(entries, allMessages);
  const latency = latencyData(entries, allMessages);

  const tokensById = new Map(tokenDelta.sessions.map((item) => [item.session_id, item]));
  const throughputById = new Map(throughput.sessions.map((item) => [item.session_id, item]));
  const latencyById = new Map(latency.sessions.map((item) => [item.session_id, item]));

  const sessions = results.map((result) => {
    if (!result.ok) {
      return { session: result.sessionID, error: result.error };
    }
    return {
      session: result.sessionID,
      role: result.role,
      parent: result.parent,
      context: result.context,
      tokens: withoutIdentity(tokensById.get(result.sessionID)),
      throughput: withoutIdentity(throughputById.get(result.sessionID)),
      latency: withoutIdentity(latencyById.get(result.sessionID)),
    };
  });

  return {
    sessions,
    total: {
      sessions: successful.length,
      requested_sessions: results.length,
      tokens: { ...tokenDelta.total },
      throughput: { ...throughput.total },
      latency: { ...latency.total },
    },
  };
}

export async function registerContextMetricsTools({
  ctx,
  options = {},
  api,
  diagnostics,
  modelCatalog,
} = {}) {
  if (typeof ctx?.tool?.transform !== 'function') return undefined;
  if (!api) throw new TypeError('registerContextMetricsTools requires an api adapter');
  const maxSessions = Number.isInteger(options.maxSessions) && options.maxSessions > 0
    ? options.maxSessions
    : 32;
  const catalog = modelCatalog ?? createModelCatalog({ ctx, api });

  const transformResult = await ctx.tool.transform((editor) => {
    editor.add({
      name: CONTEXT_STATUS_TOOL,
      options: { codemode: false },
      description: CONTEXT_STATUS_DESCRIPTION,
      input: CONTEXT_STATUS_INPUT,
      execute: async (input, context) => {
        try {
          const args = normalizeStatusArgs(input);
          const sessionID = args.session ?? context?.sessionID;
          if (!sessionID) throw new Error('no session selected and current session is unavailable');
          const info = await resolveSessionInfo({ ctx, api, sessionID });
          const rawMessages = await api.listRecentAssistantMessages(sessionID, 2);
          const messages = rawMessages.map((raw) => normalizeMessage(sessionID, raw));
          const modelLimit = await catalog.limitFor(info?.model);
          const contextInfo = deriveContextStatus(messages, modelLimit);
          return {
            content: renderContextStatus({ sessionID, context: contextInfo }),
            metadata: {
              session: sessionID,
              available: contextInfo.available,
              pct: contextInfo.pct,
            },
          };
        } catch (error) {
          return { content: `ERROR ${CONTEXT_STATUS_TOOL}: ${errorMessage(error)}` };
        }
      },
    });

    editor.add({
      name: CONTEXT_METRIC_TOOL,
      options: { codemode: false },
      description: CONTEXT_METRIC_DESCRIPTION,
      input: CONTEXT_METRIC_INPUT,
      execute: async (input, context) => {
        try {
          const args = normalizeMetricArgs(input, {
            currentSessionID: context?.sessionID,
            maxSessions,
          });
          const results = await mapLimit(args.sessions, DEFAULT_CONCURRENCY, async (sessionID) => {
            try {
              const computed = await computeSessionMetric({ ctx, api, modelCatalog: catalog, sessionID });
              return { ok: true, ...computed };
            } catch (error) {
              return { ok: false, sessionID, error: errorMessage(error) };
            }
          });
          const payload = buildMetricPayload(results);
          return {
            content: args.format === 'json'
              ? JSON.stringify(payload)
              : renderMetricsReport(payload),
            metadata: {
              sessions: results.length,
              ok: payload.total.sessions,
            },
          };
        } catch (error) {
          return { content: `ERROR ${CONTEXT_METRIC_TOOL}: ${errorMessage(error)}` };
        }
      },
    });
  });

  let disposed = false;
  return {
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (typeof transformResult === 'function') await transformResult();
        else await transformResult?.dispose?.();
      } catch (error) {
        diagnostics?.record?.({
          module: 'context-metrics',
          phase: 'cleanup',
          code: 'tool-dispose-failed',
          message: errorMessage(error),
        });
      }
    },
  };
}
