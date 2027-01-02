import http from 'node:http';
import crypto from 'node:crypto';
import { createMcpProtocol, SUPPORTED_PROTOCOL_VERSIONS } from './mcp-protocol.js';
import { validateHost, validateOrigin, validateAuth, authChallenge } from './security.js';

const SERVER_VERSION = '1.0.0';
const DEFAULT_PORT = 4097;
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const BODY_LIMIT_BYTES = 4 * 1024 * 1024;
const KEEPALIVE_INTERVAL_MS = 15000;
const MAX_SESSIONS = 256;

function readBody(req, limit = BODY_LIMIT_BYTES) {
  return new Promise((resolve, reject) => {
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
        const err = new Error('Request body too large');
        err.code = 'E_TOO_LARGE';
        fail(err);
        try {
          req.resume();
        } catch {
          // ignore
        }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => fail(err));
    req.on('aborted', () => {
      const err = new Error('Request aborted');
      err.code = 'E_ABORTED';
      fail(err);
    });
  });
}

function isInitializeMessage(message) {
  return (
    message !== null &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    message.method === 'initialize'
  );
}

function hasRequestId(message) {
  return (
    message !== null &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    Object.prototype.hasOwnProperty.call(message, 'id') &&
    message.id !== undefined
  );
}

function headerValue(req, name) {
  const raw = req.headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : undefined;
}

function firstMessageId(messages) {
  for (const message of messages) {
    if (
      message !== null &&
      typeof message === 'object' &&
      !Array.isArray(message) &&
      Object.prototype.hasOwnProperty.call(message, 'id') &&
      message.id !== undefined
    ) {
      return message.id;
    }
  }
  return null;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, '127.0.0.1');
    } catch (err) {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
      reject(err);
    }
  });
}

export async function startHttpServer({
  config = {},
  bridge = null,
  getContext = () => null,
  tools = null,
  protocol = null,
} = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const preferredPort = Number.isInteger(cfg.port) && cfg.port >= 0 && cfg.port <= 65535
    ? cfg.port
    : DEFAULT_PORT;
  const strictPort = cfg.strictPort === true;
  const token = typeof cfg.token === 'string' ? cfg.token : '';
  const allowedOrigins = Array.isArray(cfg.allowedOrigins) ? cfg.allowedOrigins : [];

  let resolvedTools = tools && typeof tools === 'object' ? tools : null;

  const proto = protocol || createMcpProtocol({
    bridge,
    config: cfg,
    getContext,
    tools: resolvedTools,
  });

  async function getToolsModule() {
    if (proto && typeof proto.getTools === 'function') {
      try {
        return await proto.getTools();
      } catch {
        // fall through to direct resolution
      }
    }
    if (!resolvedTools) resolvedTools = await import('./tools/index.js');
    return resolvedTools;
  }

  const sessions = new Map();
  const activeConnections = new Map();
  const inflightControllers = new Map();
  let boundPort = null;
  let closing = false;
  let closePromise = null;

  function sendJson(res, status, payload, extraHeaders = {}) {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders,
    };
    res.writeHead(status, headers);
    res.end(body);
  }

  function cancelKey(sessionId, requestId) {
    return `${sessionId || ''}:${String(requestId)}`;
  }

  function closeSession(sessionId) {
    if (!sessionId) return;
    sessions.delete(sessionId);
    const prefix = `${sessionId}:`;
    for (const [key, ac] of Array.from(inflightControllers.entries())) {
      if (!key.startsWith(prefix)) continue;
      inflightControllers.delete(key);
      try {
        ac.abort('session closed');
      } catch {
        // ignore
      }
    }
    for (const [res, conn] of Array.from(activeConnections.entries())) {
      if (!conn || conn.sessionId !== sessionId) continue;
      activeConnections.delete(res);
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
  }

  function sweepSessions() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      const last = typeof session.lastSeen === 'number' ? session.lastSeen : session.createdAt ?? 0;
      if (now - last > SESSION_IDLE_TTL_MS) closeSession(id);
    }
  }

  function handleCancelNotification(message, sessionId) {
    if (
      !message ||
      typeof message !== 'object' ||
      Array.isArray(message) ||
      message.method !== 'notifications/cancelled'
    ) {
      return false;
    }
    const params =
      message.params && typeof message.params === 'object' && !Array.isArray(message.params)
        ? message.params
        : {};
    const requestId = params.requestId;
    if (requestId === undefined || requestId === null) return true;
    const reason = params.reason ?? 'cancelled';
    // Never scan keys from other sessions. When no session is supplied, only
    // the sessionless key (`:<requestId>`) may be aborted.
    let ac = inflightControllers.get(cancelKey(sessionId, requestId));
    if (!ac && sessionId) {
      ac = inflightControllers.get(cancelKey(null, requestId));
    }
    if (ac) {
      try {
        ac.abort(reason);
      } catch {
        // ignore
      }
    }
    return true;
  }

  function registerRequestController(sessionId, message, ac) {
    if (!hasRequestId(message)) return null;
    const key = cancelKey(sessionId, message.id);
    inflightControllers.set(key, ac);
    return key;
  }

  function unregisterRequestController(key, ac) {
    if (!key) return;
    if (inflightControllers.get(key) === ac) inflightControllers.delete(key);
  }

  const PROTOCOL_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

  function isFutureProtocolVersion(value) {
    if (!PROTOCOL_VERSION_PATTERN.test(value)) return false;
    if (!(value > SUPPORTED_PROTOCOL_VERSIONS[0])) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) return false;
    return parsed.toISOString().slice(0, 10) === value;
  }

  function checkProtocolHeader(req, mcpSession = null) {
    const value = headerValue(req, 'mcp-protocol-version');
    if (value === undefined) return null;
    if (SUPPORTED_PROTOCOL_VERSIONS.includes(value)) return null;
    const sessionVersion =
      mcpSession && typeof mcpSession === 'object' ? mcpSession.protocolVersion : null;
    if (typeof sessionVersion === 'string' && value === sessionVersion) return null;
    // Accept valid future protocol dates so newer MCP clients keep working;
    // malformed values and unsupported older dates are still rejected.
    if (isFutureProtocolVersion(value)) return null;
    return value;
  }

  async function getServicePassword() {
    try {
      if (!bridge || typeof bridge.getServiceInfo !== 'function') return '';
      const info = await bridge.getServiceInfo();
      return info && typeof info.password === 'string' ? info.password : '';
    } catch {
      return '';
    }
  }

  function createSessionEntry(protocolVersion, clientInfo) {
    if (sessions.size >= MAX_SESSIONS) {
      let oldestId = null;
      let oldestSeen = Infinity;
      for (const [id, session] of sessions) {
        const seen =
          typeof session.lastSeen === 'number' ? session.lastSeen : session.createdAt ?? 0;
        if (seen < oldestSeen) {
          oldestSeen = seen;
          oldestId = id;
        }
      }
      if (oldestId) closeSession(oldestId);
    }
    const now = Date.now();
    const id = crypto.randomUUID();
    sessions.set(id, {
      createdAt: now,
      lastSeen: now,
      protocolVersion: protocolVersion ?? null,
      clientInfo: clientInfo ?? null,
    });
    return id;
  }

  async function handlePost(req, res) {
    let bodyText;
    try {
      bodyText = await readBody(req, BODY_LIMIT_BYTES);
    } catch (err) {
      if (err?.code === 'E_TOO_LARGE') {
        try {
          req.resume?.();
        } catch {
          // ignore
        }
        sendJson(
          res,
          413,
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Request body too large' },
          },
          { Connection: 'close' },
        );
        return;
      }
      if (err?.code === 'E_ABORTED') {
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
        return;
      }
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const isBatch = Array.isArray(parsed);
    if (isBatch && parsed.length === 0) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }
    const messages = isBatch ? parsed : [parsed];

    const rawSessionHeader = req.headers?.['mcp-session-id'];
    const headerValue = Array.isArray(rawSessionHeader) ? rawSessionHeader[0] : rawSessionHeader;
    const headerSessionId = typeof headerValue === 'string' && headerValue.trim()
      ? headerValue.trim()
      : null;

    const containsInitialize = messages.some(isInitializeMessage);
    const existingSession = headerSessionId ? sessions.get(headerSessionId) ?? null : null;
    const unsupportedProtocolVersion = checkProtocolHeader(req, existingSession);
    if (unsupportedProtocolVersion !== null && !containsInitialize) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: firstMessageId(messages),
        error: { code: -32600, message: 'Unsupported MCP-Protocol-Version' },
      });
      return;
    }

    let mcpSession = null;
    if (headerSessionId) {
      if (existingSession) {
        existingSession.lastSeen = Date.now();
        mcpSession = containsInitialize ? null : existingSession;
      } else if (!containsInitialize) {
        sendJson(res, 404, {
          jsonrpc: '2.0',
          id: firstMessageId(messages),
          error: { code: -32001, message: 'Invalid or expired Mcp-Session-Id' },
        });
        return;
      }
    }

    if (!isBatch) {
      const message = parsed;
      handleCancelNotification(message, headerSessionId);
      const isInitialize = isInitializeMessage(message);
      const isToolsCall =
        message !== null &&
        typeof message === 'object' &&
        !Array.isArray(message) &&
        message.method === 'tools/call';

      let sse = false;
      let progressToken;
      if (isToolsCall) {
        const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params)
          ? message.params
          : {};
        const meta = params._meta && typeof params._meta === 'object' ? params._meta : {};
        progressToken = meta.progressToken;
        const accept = String(req.headers?.accept ?? '').toLowerCase();
        if (accept.includes('text/event-stream')) {
          if (progressToken !== undefined && progressToken !== null) {
            sse = true;
          } else {
            try {
              const toolsModule = await getToolsModule();
              if (toolsModule && typeof toolsModule.isWaitingTool === 'function') {
                sse = Boolean(
                  await toolsModule.isWaitingTool(params.name, params.arguments ?? {}),
                );
              }
            } catch {
              sse = false;
            }
          }
        }
      }

      if (sse) {
        const headers = {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        };
        if (headerSessionId && mcpSession) headers['Mcp-Session-Id'] = headerSessionId;
        res.writeHead(200, headers);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const ac = new AbortController();
        const cancelRegistration = registerRequestController(headerSessionId, message, ac);
        const refreshSessionSeen = () => {
          if (mcpSession && typeof mcpSession === 'object') mcpSession.lastSeen = Date.now();
        };
        let keepaliveTimer = null;
        const stopKeepalive = () => {
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
        };
        const writeKeepalive = () => {
          if (res.writableEnded || res.destroyed) return;
          refreshSessionSeen();
          try {
            res.write(': keepalive\n\n');
          } catch {
            // ignore
          }
        };
        const conn = {
          sessionId: headerSessionId,
          close: () => {
            stopKeepalive();
            try {
              ac.abort();
            } catch {
              // ignore
            }
            try {
              if (!res.writableEnded) res.end();
            } catch {
              // ignore
            }
          },
        };
        activeConnections.set(res, conn);
        const onClose = () => {
          stopKeepalive();
          activeConnections.delete(res);
          if (!res.writableEnded) {
            try {
              ac.abort();
            } catch {
              // ignore
            }
          }
        };
        res.on('close', onClose);
        res.on('error', onClose);

        const writeFrame = (payload) => {
          if (res.writableEnded || res.destroyed) return;
          refreshSessionSeen();
          try {
            res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch {
            // ignore write errors after disconnect
          }
        };
        const onProgress = (progress) => {
          if (res.writableEnded || res.destroyed) return;
          if (progressToken === undefined || progressToken === null) return;
          const p = progress && typeof progress === 'object' ? progress : {};
          writeFrame({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: {
              progressToken,
              progress: p.progress,
              total: p.total,
              message: p.message ?? '',
            },
          });
        };

        writeKeepalive();
        keepaliveTimer = setInterval(writeKeepalive, KEEPALIVE_INTERVAL_MS);
        if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();

        const ABORTED = Symbol('aborted');
        const abortPromise = new Promise((resolve) => {
          if (ac.signal.aborted) resolve(ABORTED);
          else ac.signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
        });

        let response;
        try {
          response = await Promise.race([
            proto.handleRequest(message, {
              mcpSession,
              onProgress,
              signal: ac.signal,
            }),
            abortPromise,
          ]);
        } catch (err) {
          response = {
            jsonrpc: '2.0',
            id: message && typeof message === 'object' && message.id !== undefined ? message.id : null,
            error: {
              code: -32603,
              message: err?.message ? String(err.message) : 'Internal error',
            },
          };
        } finally {
          stopKeepalive();
          unregisterRequestController(cancelRegistration, ac);
        }

        activeConnections.delete(res);
        if (response !== ABORTED && response !== null && response !== undefined) {
          writeFrame(response);
        }
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
        return;
      }

      const ac = new AbortController();
      const cancelRegistration = registerRequestController(headerSessionId, message, ac);
      const onClose = () => {
        if (!res.writableEnded) {
          try {
            ac.abort();
          } catch {
            // ignore
          }
        }
      };
      res.on('close', onClose);

      let response;
      try {
        response = await proto.handleRequest(message, {
          mcpSession,
          signal: ac.signal,
        });
      } catch (err) {
        response = {
          jsonrpc: '2.0',
          id: message && typeof message === 'object' && message.id !== undefined ? message.id : null,
          error: {
            code: -32603,
            message: err?.message ? String(err.message) : 'Internal error',
          },
        };
      } finally {
        unregisterRequestController(cancelRegistration, ac);
        if (typeof res.off === 'function') res.off('close', onClose);
      }

      if (response === null || response === undefined) {
        if (!res.writableEnded) {
          res.writeHead(202);
          res.end();
        }
        return;
      }

      if (isInitialize && response.result && !response.error) {
        const sessionId = createSessionEntry(
          response.result.protocolVersion,
          message?.params?.clientInfo ?? null,
        );
        res.setHeader('Mcp-Session-Id', sessionId);
      }
      sendJson(res, 200, response);
      return;
    }

    // Batch: process sequentially; notifications produce no entries.
    const results = [];
    let newSessionId = null;
    let batchAborted = false;
    let currentController = null;
    const onBatchClose = () => {
      batchAborted = true;
      if (currentController) {
        try {
          currentController.abort('client disconnected');
        } catch {
          // ignore
        }
      }
    };
    res.on('close', onBatchClose);
    try {
      for (const message of parsed) {
        if (batchAborted) break;
        handleCancelNotification(message, headerSessionId);
        const ac = new AbortController();
        currentController = ac;
        const cancelRegistration = registerRequestController(headerSessionId, message, ac);
        const BATCH_ABORTED = Symbol('batch-aborted');
        const abortPromise = new Promise((resolve) => {
          if (ac.signal.aborted) resolve(BATCH_ABORTED);
          else ac.signal.addEventListener('abort', () => resolve(BATCH_ABORTED), { once: true });
        });
        let response;
        try {
          response = await Promise.race([
            proto.handleRequest(message, {
              mcpSession,
              signal: ac.signal,
            }),
            abortPromise,
          ]);
        } catch (err) {
          response = {
            jsonrpc: '2.0',
            id: message && typeof message === 'object' && message.id !== undefined ? message.id : null,
            error: {
              code: -32603,
              message: err?.message ? String(err.message) : 'Internal error',
            },
          };
        } finally {
          unregisterRequestController(cancelRegistration, ac);
          if (currentController === ac) currentController = null;
        }
        if (batchAborted || response === BATCH_ABORTED) {
          batchAborted = true;
          break;
        }
        if (isInitializeMessage(message) && response && response.result && !response.error && !newSessionId) {
          newSessionId = createSessionEntry(
            response.result.protocolVersion,
            message?.params?.clientInfo ?? null,
          );
        }
        if (response !== null && response !== undefined) results.push(response);
      }
    } finally {
      if (typeof res.off === 'function') res.off('close', onBatchClose);
    }
    if (batchAborted) return;
    if (newSessionId) res.setHeader('Mcp-Session-Id', newSessionId);
    if (results.length === 0) {
      if (!res.writableEnded) {
        res.writeHead(202);
        res.end();
      }
      return;
    }
    sendJson(res, 200, results);
  }

  function handleGet(req, res) {
    const rawSessionHeader = req.headers?.['mcp-session-id'];
    const headerValue = Array.isArray(rawSessionHeader) ? rawSessionHeader[0] : rawSessionHeader;
    const sessionId = typeof headerValue === 'string' ? headerValue.trim() : '';
    const session = sessionId ? sessions.get(sessionId) ?? null : null;
    const unsupportedProtocolVersion = checkProtocolHeader(req, session);
    if (unsupportedProtocolVersion !== null) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Unsupported MCP-Protocol-Version' },
      });
      return;
    }
    if (!sessionId) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Missing Mcp-Session-Id header' },
      });
      return;
    }
    if (!session) {
      sendJson(res, 404, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Invalid or expired Mcp-Session-Id' },
      });
      return;
    }
    session.lastSeen = Date.now();

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Mcp-Session-Id': sessionId,
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const writeKeepalive = () => {
      if (res.writableEnded || res.destroyed) return;
      const current = sessions.get(sessionId);
      if (current) current.lastSeen = Date.now();
      try {
        res.write(': keepalive\n\n');
      } catch {
        // ignore
      }
    };
    writeKeepalive();
    const interval = setInterval(writeKeepalive, KEEPALIVE_INTERVAL_MS);
    if (typeof interval.unref === 'function') interval.unref();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(interval);
      activeConnections.delete(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    activeConnections.set(res, {
      sessionId,
      close: () => {
        cleanup();
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      },
    });
  }

  function handleDelete(req, res) {
    const rawSessionHeader = req.headers?.['mcp-session-id'];
    const headerValue = Array.isArray(rawSessionHeader) ? rawSessionHeader[0] : rawSessionHeader;
    const sessionId = typeof headerValue === 'string' ? headerValue.trim() : '';
    const session = sessionId ? sessions.get(sessionId) ?? null : null;
    const unsupportedProtocolVersion = checkProtocolHeader(req, session);
    if (unsupportedProtocolVersion !== null) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Unsupported MCP-Protocol-Version' },
      });
      return;
    }
    if (!sessionId || !session) {
      sendJson(res, 404, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Invalid or expired Mcp-Session-Id' },
      });
      return;
    }
    closeSession(sessionId);
    if (!res.writableEnded) {
      res.writeHead(204);
      res.end();
    }
  }

  async function handle(req, res) {
    if (closing) {
      sendJson(res, 503, { error: 'Server shutting down' });
      return;
    }

    const portForValidation = boundPort ?? preferredPort;
    if (!validateHost(req.headers?.host, portForValidation)) {
      try {
        req.resume?.();
      } catch {
        // ignore
      }
      sendJson(res, 403, { error: 'Forbidden', message: 'Invalid Host header' });
      return;
    }
    if (!validateOrigin(req.headers?.origin, allowedOrigins)) {
      try {
        req.resume?.();
      } catch {
        // ignore
      }
      sendJson(res, 403, { error: 'Forbidden', message: 'Invalid Origin header' });
      return;
    }

    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = req.url || '/';
    }

    const method = String(req.method || 'GET').toUpperCase();

    if (pathname === '/health') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      sendJson(res, 200, { ok: true, pid: process.pid, version: SERVER_VERSION });
      return;
    }

    if (pathname !== '/mcp') {
      try {
        req.resume?.();
      } catch {
        // ignore
      }
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      res.setHeader('Allow', 'GET, POST, DELETE');
      try {
        req.resume?.();
      } catch {
        // ignore
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const servicePassword = await getServicePassword();
    if (!validateAuth(req.headers?.authorization, { token, servicePassword })) {
      try {
        req.resume?.();
      } catch {
        // ignore
      }
      sendJson(
        res,
        401,
        { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } },
        { 'WWW-Authenticate': authChallenge() },
      );
      return;
    }

    sweepSessions();

    if (method === 'POST') {
      await handlePost(req, res);
      return;
    }
    if (method === 'DELETE') {
      handleDelete(req, res);
      return;
    }
    handleGet(req, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) {
        try {
          sendJson(res, 500, { error: 'Internal server error' });
        } catch {
          // ignore
        }
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });

  try {
    await listen(server, preferredPort);
  } catch (err) {
    if (err?.code === 'EADDRINUSE' && !strictPort) {
      await listen(server, 0);
    } else {
      throw err;
    }
  }

  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : preferredPort;
  boundPort = port;
  server.on('error', () => {
    // Avoid crashing the host daemon on late socket errors.
  });

  const url = `http://127.0.0.1:${port}/mcp`;
  const healthUrl = `http://127.0.0.1:${port}/health`;

  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      for (const conn of Array.from(activeConnections.values())) {
        try {
          conn.close();
        } catch {
          // ignore
        }
      }
      activeConnections.clear();
      for (const ac of Array.from(inflightControllers.values())) {
        try {
          ac.abort('server closing');
        } catch {
          // ignore
        }
      }
      inflightControllers.clear();
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        try {
          if (typeof server.close === 'function') server.close(done);
          else done();
        } catch {
          done();
        }
        try {
          server.closeAllConnections?.();
        } catch {
          // ignore
        }
      });
    })();
    return closePromise;
  };

  return { server, port, url, healthUrl, close, sessions, protocol: proto };
}
