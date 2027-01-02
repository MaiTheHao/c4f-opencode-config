#!/usr/bin/env node
/**
 * Thin stdio <-> Streamable HTTP proxy for the OpenCode-hosted MCP server.
 *
 * Reads newline-delimited JSON-RPC 2.0 from stdin, writes newline-delimited
 * JSON-RPC 2.0 messages to stdout, and logs diagnostics only to stderr.
 * Zero external dependencies (Node v24 built-ins only).
 */
import process from 'node:process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const DEFAULT_STATE_DIR = path.join(os.homedir(), '.local', 'state');
const PROXY_TAG = '[opencode-mcp-stdio]';
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_PROXY_TIMEOUT_MS = 360000;
const DEFAULT_SHUTDOWN_DEADLINE_MS = 5000;

function envPositiveInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function getProxyTimeoutMs() {
  return envPositiveInt('OPENCODE_MCP_PROXY_TIMEOUT_MS', DEFAULT_PROXY_TIMEOUT_MS);
}

function getShutdownDeadlineMs() {
  return envPositiveInt('OPENCODE_MCP_SHUTDOWN_DEADLINE_MS', DEFAULT_SHUTDOWN_DEADLINE_MS);
}

function isSafeToRetry(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const method = message.method;
  if (
    method === 'ping' ||
    method === 'tools/list' ||
    method === 'resources/list' ||
    method === 'resources/read'
  ) {
    return true;
  }
  if (method === 'tools/call') {
    const name = message.params?.name;
    if (name === 'opencode_catalog') return true;
    if (name === 'opencode_session') {
      const action = message.params?.arguments?.action;
      return action === 'status' || action === 'messages' || action === 'list';
    }
    return false;
  }
  return false;
}

class ProxyUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProxyUnavailableError';
  }
}

let cachedState = null; // not used as a cache across reconnects; kept for clarity
let sessionId = null;
let protocolVersion = null;
let initParams = null;
let reconnectPromise = null;
let pendingClientInit = null;
let shuttingDown = false;
let writeChain = Promise.resolve();
const inflight = new Set();
const inflightControllers = new Map();

function log(...args) {
  try {
    process.stderr.write(`${PROXY_TAG} ${args.join(' ')}\n`);
  } catch {
    // never let logging break the protocol
  }
}

function emit(obj) {
  const line = `${JSON.stringify(obj)}\n`;
  writeChain = writeChain.then(() => writeStdout(line));
  return writeChain;
}

function writeStdout(line) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    try {
      process.stdout.write(line, finish);
    } catch {
      finish();
    }
  });
}

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error };
}

function unavailableError(id, detail) {
  const suffix = detail ? ` (${detail})` : '';
  return rpcError(
    id,
    -32001,
    `OpenCode MCP daemon unavailable${suffix}. Start it with \`opencode service start\` or \`opencode serve\`, then retry.`,
  );
}

function connectionDroppedError(id, detail) {
  const suffix = detail ? ` (${detail})` : '';
  return rpcError(
    id,
    -32001,
    `Connection to the OpenCode MCP daemon dropped during this request${suffix}. The request may already have been executed; inspect with opencode_session(action="list") or opencode_session(action="status") before retrying to avoid duplicate side effects.`,
  );
}

function defaultStateFile(env = process.env) {
  if (env.OPENCODE_MCP_STATE_FILE) return env.OPENCODE_MCP_STATE_FILE;
  const base = env.XDG_STATE_HOME || DEFAULT_STATE_DIR;
  return path.join(base, 'opencode', 'mcp-server.json');
}

async function loadState() {
  const env = process.env;
  if (env.OPENCODE_MCP_URL && env.OPENCODE_MCP_TOKEN) {
    return { url: env.OPENCODE_MCP_URL, token: env.OPENCODE_MCP_TOKEN };
  }
  const file = defaultStateFile(env);
  try {
    const raw = await fs.readFile(file, 'utf8');
    const data = JSON.parse(raw);
    if (
      data &&
      typeof data.url === 'string' &&
      data.url &&
      typeof data.token === 'string' &&
      data.token
    ) {
      return { url: data.url, token: data.token };
    }
    log(`state file ${file} is missing url/token`);
  } catch (err) {
    log(`state file unavailable (${file}): ${err?.code || err?.message || err}`);
  }
  return null;
}

function requestHeaders(
  token,
  session,
  accept = 'application/json, text/event-stream',
  includeProtocolVersion = true,
) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: accept,
    Authorization: `Bearer ${token}`,
  };
  if (session) headers['Mcp-Session-Id'] = session;
  if (includeProtocolVersion && protocolVersion) {
    headers['MCP-Protocol-Version'] = protocolVersion;
  }
  return headers;
}

function extractProtocolVersion(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed.result?.protocolVersion;
  return typeof value === 'string' && value ? value : null;
}

/**
 * Incrementally parse an SSE response body, invoking onEvent for every JSON
 * payload carried in `data:` frames. Ignores comments/keepalives and non-data
 * fields. Supports both \n\n and \r\n\r\n frame separators.
 */
async function consumeSse(response, onEvent) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines = [];

  const dispatch = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    if (!payload.trim()) return;
    try {
      const parsed = JSON.parse(payload);
      onEvent(parsed);
    } catch (err) {
      log(`ignoring non-JSON SSE data frame: ${err?.message || err}`);
    }
  };

  const processLine = (line) => {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return; // comment / keepalive
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
    // event:, id:, retry: are ignored
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        processLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.length) {
      for (const rawLine of buffer.split('\n')) {
        let line = rawLine;
        if (line.endsWith('\r')) line = line.slice(0, -1);
        processLine(line);
      }
    }
    dispatch();
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
}

/**
 * POST a single JSON-RPC message to the Streamable HTTP endpoint.
 * For successful responses, JSON payloads are fed to onJson; error responses
 * are returned parsed but never emitted (callers decide whether to recover).
 */
async function postOnce(state, message, session, { onJson, signal } = {}) {
  let localController = null;
  let localTimer = null;
  let fetchSignal = signal;
  if (!fetchSignal) {
    localController = new AbortController();
    localTimer = setTimeout(() => {
      try {
        localController.abort(new Error('OpenCode MCP proxy request timed out'));
      } catch {
        // ignore
      }
    }, getProxyTimeoutMs());
    localTimer.unref?.();
    fetchSignal = localController.signal;
  }

  try {
    const response = await fetch(state.url, {
      method: 'POST',
      headers: requestHeaders(
        state.token,
        session,
        undefined,
        message?.method !== 'initialize',
      ),
      body: JSON.stringify(message),
      signal: fetchSignal,
    });

    const newSession = response.headers.get('mcp-session-id') || null;
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const ok = response.ok;
    let parsed = null;
    let emitted = false;

    const emitJson = (obj) => {
      if (!onJson) return;
      const items = Array.isArray(obj) ? obj : [obj];
      for (const item of items) {
        emitted = true;
        onJson(item);
      }
    };

    if (ok && contentType.includes('text/event-stream')) {
      await consumeSse(response, (obj) => {
        const isFinal =
          obj !== null && typeof obj === 'object' && !Array.isArray(obj) && obj.id !== undefined;
        if (isFinal) {
          if (
            parsed === null ||
            typeof parsed !== 'object' ||
            Array.isArray(parsed) ||
            parsed.id === undefined ||
            String(obj.id) === String(message?.id)
          ) {
            parsed = obj;
          }
        } else if (parsed === null) {
          parsed = obj;
        }
        emitJson(obj);
      });
    } else if (response.status === 202 || response.status === 204) {
      try {
        await response.arrayBuffer();
      } catch {
        // ignore
      }
    } else {
      let text = '';
      try {
        text = await response.text();
      } catch {
        text = '';
      }
      if (text.trim()) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      if (ok && parsed !== null) emitJson(parsed);
    }

    return {
      response,
      ok,
      status: response.status,
      newSession,
      parsed,
      emitted,
      contentType,
    };
  } finally {
    if (localTimer) clearTimeout(localTimer);
  }
}

/**
 * Internal transparent re-initialize using cached client initialize params.
 * The server's initialize response is consumed and never written to stdout.
 */
async function internalInitialize(state, signal) {
  if (!initParams) {
    throw new ProxyUnavailableError('no cached initialize params for reconnect');
  }
  const initMessage = {
    jsonrpc: '2.0',
    id: `__opencode_mcp_proxy_reinit_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    method: 'initialize',
    params: initParams,
  };

  let initResult;
  let negotiatedVersion = null;
  try {
    initResult = await postOnce(state, initMessage, null, {
      onJson: (obj) => {
        if (!negotiatedVersion) negotiatedVersion = extractProtocolVersion(obj);
      },
      signal,
    });
  } catch (err) {
    throw new ProxyUnavailableError(err?.message || 'fetch failed during re-initialize');
  }
  if (!initResult.ok) {
    throw new ProxyUnavailableError(`re-initialize failed with HTTP ${initResult.status}`);
  }
  if (initResult.parsed && initResult.parsed.error) {
    throw new ProxyUnavailableError(
      `re-initialize rejected: ${initResult.parsed.error.message || initResult.parsed.error.code}`,
    );
  }
  if (!initResult.newSession) {
    throw new ProxyUnavailableError('re-initialize did not return Mcp-Session-Id');
  }
  sessionId = initResult.newSession;
  const newProtocolVersion =
    negotiatedVersion || extractProtocolVersion(initResult.parsed);
  if (newProtocolVersion) protocolVersion = newProtocolVersion;

  try {
    const initialized = await postOnce(
      state,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      sessionId,
      { onJson: () => {}, signal },
    );
    if (!initialized.ok) {
      log(`notifications/initialized returned HTTP ${initialized.status} after reconnect`);
    }
  } catch (err) {
    log(`notifications/initialized failed after reconnect: ${err?.message || err}`);
  }
  return sessionId;
}

async function recover(failedSession, signal) {
  if (sessionId && sessionId !== failedSession) {
    const state = await loadState();
    if (!state) {
      throw new ProxyUnavailableError('state file not found; is the OpenCode service running?');
    }
    return { state, sessionId };
  }
  if (reconnectPromise) return reconnectPromise;
  reconnectPromise = (async () => {
    const state = await loadState();
    if (!state) {
      throw new ProxyUnavailableError('state file not found; is the OpenCode service running?');
    }
    log(`reconnecting to ${state.url} after session ${failedSession || '(none)'} failed`);
    sessionId = null;
    const newSessionId = await internalInitialize(state, signal);
    return { state, sessionId: newSessionId };
  })();
  try {
    return await reconnectPromise;
  } finally {
    reconnectPromise = null;
  }
}

function createOutboundController(id) {
  const ac = new AbortController();
  const key = String(id);
  inflightControllers.set(key, ac);
  const timer = setTimeout(() => {
    ac.__timedOut = true;
    try {
      ac.abort(new Error('OpenCode MCP proxy request timed out'));
    } catch {
      // ignore
    }
  }, getProxyTimeoutMs());
  timer.unref?.();
  return {
    ac,
    cleanup() {
      clearTimeout(timer);
      if (inflightControllers.get(key) === ac) inflightControllers.delete(key);
    },
  };
}

function timeoutDetail(ac) {
  return ac.__timedOut ? 'request timed out' : 'request aborted';
}

async function attemptRequest(state, message, signal) {
  let emitted = false;
  let result;
  try {
    result = await postOnce(state, message, sessionId, {
      signal,
      onJson: (obj) => {
        emitted = true;
        emit(obj);
      },
    });
  } catch (err) {
    return { kind: 'network', error: err, emitted };
  }

  if (result.emitted) emitted = true;
  if (result.newSession) sessionId = result.newSession;

  if (result.status === 401 || result.status === 404) {
    return { kind: 'recoverable', status: result.status, parsed: result.parsed, emitted };
  }
  if (!result.ok) {
    return { kind: 'http-error', status: result.status, parsed: result.parsed, emitted };
  }
  return { kind: 'ok', status: result.status, emitted };
}

async function handleInitialize(message) {
  const id = message.id;
  initParams =
    message.params && typeof message.params === 'object'
      ? structuredClone(message.params)
      : message.params ?? {};

  const { ac, cleanup } = createOutboundController(id);
  try {
    const state = await loadState();
    if (!state) {
      await emit(unavailableError(id, 'state file not found'));
      return;
    }

    let result;
    let negotiatedVersion = null;
    try {
      // initialize must never carry a stale Mcp-Session-Id
      result = await postOnce(state, message, null, {
        signal: ac.signal,
        onJson: (obj) => {
          if (!negotiatedVersion) negotiatedVersion = extractProtocolVersion(obj);
          emit(obj);
        },
      });
    } catch (err) {
      if (ac.__cancelledByClient || ac.__shuttingDown) return;
      await emit(unavailableError(id, err?.message || 'fetch failed'));
      return;
    }

    if (result.newSession) sessionId = result.newSession;
    const newProtocolVersion =
      negotiatedVersion || extractProtocolVersion(result.parsed);
    if (newProtocolVersion) protocolVersion = newProtocolVersion;

    if (!result.ok && !result.emitted) {
      if (result.parsed && typeof result.parsed === 'object') {
        await emit(result.parsed);
      } else {
        await emit(unavailableError(id, `HTTP ${result.status}`));
      }
    }
  } finally {
    cleanup();
  }
}

async function handleForwardRequest(message) {
  const id = message.id;
  const { ac, cleanup } = createOutboundController(id);
  const suppressed = () => ac.__cancelledByClient || ac.__shuttingDown;
  try {
    if (pendingClientInit) {
      try {
        await pendingClientInit;
      } catch {
        // handled by initialize flow
      }
    }
    if (ac.signal.aborted) {
      if (!suppressed()) await emit(connectionDroppedError(id, timeoutDetail(ac)));
      return;
    }

    const state = await loadState();
    if (!state) {
      await emit(unavailableError(id, 'state file not found'));
      return;
    }

    const failedSession = sessionId;
    let outcome;
    try {
      outcome = await attemptRequest(state, message, ac.signal);
    } catch (err) {
      outcome = { kind: 'network', error: err, emitted: false };
    }
    if (outcome.kind === 'ok') return;

    if (ac.signal.aborted) {
      if (!suppressed()) await emit(connectionDroppedError(id, timeoutDetail(ac)));
      return;
    }

    if (outcome.kind === 'network') {
      // Only retry after reconnect when the call is read-only/idempotent and
      // nothing has been emitted to the client yet. Side-effecting calls must
      // NOT be blindly retried to avoid duplicate execution.
      const safe = isSafeToRetry(message) && !outcome.emitted;
      if (!safe) {
        await emit(
          connectionDroppedError(
            id,
            outcome.error?.message ? String(outcome.error.message) : 'network error',
          ),
        );
        return;
      }
    } else if (outcome.kind === 'recoverable') {
      // 401/404 are rejected before proto.handleRequest executes the call.
      if (outcome.emitted) {
        await emit(connectionDroppedError(id, `HTTP ${outcome.status}`));
        return;
      }
    } else {
      // Non-recoverable HTTP error
      if (
        outcome.parsed &&
        typeof outcome.parsed === 'object' &&
        (outcome.parsed.error || outcome.parsed.jsonrpc)
      ) {
        await emit(outcome.parsed);
      } else {
        await emit(rpcError(id, -32001, `OpenCode MCP server returned HTTP ${outcome.status}`));
      }
      return;
    }

    // Safe retry path (safe network failure or recoverable 401/404).
    try {
      const recovered = await recover(failedSession, ac.signal);
      if (ac.signal.aborted) {
        if (!suppressed()) await emit(connectionDroppedError(id, timeoutDetail(ac)));
        return;
      }
      const retry = await attemptRequest(recovered.state, message, ac.signal);
      if (retry.kind === 'ok') return;
      if (ac.signal.aborted) {
        if (!suppressed()) await emit(connectionDroppedError(id, timeoutDetail(ac)));
        return;
      }
      if (retry.kind === 'http-error' || retry.kind === 'recoverable') {
        if (retry.parsed && typeof retry.parsed === 'object') {
          await emit(retry.parsed);
        } else {
          await emit(unavailableError(id, `HTTP ${retry.status}`));
        }
      } else if (retry.kind === 'network') {
        await emit(
          connectionDroppedError(
            id,
            retry.error?.message ? String(retry.error.message) : 'connection failed',
          ),
        );
      } else {
        await emit(unavailableError(id, retry.error?.message || 'connection failed'));
      }
    } catch (err) {
      if (suppressed()) return;
      await emit(unavailableError(id, err?.message || 'connection failed'));
    }
  } finally {
    cleanup();
  }
}

async function handleNotification(message) {
  if (pendingClientInit) {
    try {
      await pendingClientInit;
    } catch {
      // ignore
    }
  }
  const state = await loadState();
  if (!state) {
    log(`dropping notification ${message.method}: state file not found`);
    return;
  }
  try {
    const result = await postOnce(state, message, sessionId, { onJson: () => {} });
    if (result.newSession) sessionId = result.newSession;
    if (!result.ok) {
      log(`notification ${message.method} returned HTTP ${result.status}`);
    }
  } catch (err) {
    log(`notification ${message.method} failed: ${err?.message || err}`);
  }
}

const inflightSet = inflight;
function track(promise, done) {
  const wrapped = Promise.resolve(promise)
    .catch((err) => log(`handler error: ${err?.stack || err}`))
    .finally(() => {
      inflightSet.delete(wrapped);
      if (done) {
        try {
          done();
        } catch {
          // ignore
        }
      }
    });
  inflightSet.add(wrapped);
  return wrapped;
}

function dispatchMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    track(emit(rpcError(null, -32600, 'Invalid Request')));
    return;
  }
  const hasMethod = typeof message.method === 'string';
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;

  if (hasMethod && message.method === 'initialize' && hasId) {
    const p = handleInitialize(message);
    pendingClientInit = p;
    track(p, () => {
      if (pendingClientInit === p) pendingClientInit = null;
    });
    return;
  }
  if (hasMethod && !hasId) {
    if (message.method === 'notifications/cancelled') {
      const requestId = message.params?.requestId;
      if (requestId !== undefined && requestId !== null) {
        const ac = inflightControllers.get(String(requestId));
        if (ac) {
          ac.__cancelledByClient = true;
          try {
            ac.abort(message.params?.reason || 'cancelled');
          } catch {
            // ignore
          }
        }
      }
    }
    // Notification from client: forward, never emit a response.
    track(handleNotification(message));
    return;
  }
  if (hasMethod) {
    track(handleForwardRequest(message));
    return;
  }
  if (hasId) {
    track(emit(rpcError(message.id, -32600, 'Invalid Request')));
    return;
  }
  // Unknown object without method/id: ignore.
}

function dispatchLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    track(emit(rpcError(null, -32700, 'Parse error')));
    return;
  }
  if (Array.isArray(parsed)) {
    if (!parsed.length) {
      track(emit(rpcError(null, -32600, 'Invalid Request')));
      return;
    }
    for (const item of parsed) dispatchMessage(item);
  } else {
    dispatchMessage(parsed);
  }
}

async function cleanupRemote() {
  let state = null;
  try {
    state = await loadState();
  } catch {
    state = null;
  }
  if (!state) return;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    timer.unref?.();
    try {
      await fetch(state.url, {
        method: 'DELETE',
        headers: requestHeaders(state.token, sessionId, 'application/json'),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    log(`DELETE /mcp during shutdown failed: ${err?.message || err}`);
  }
}

async function shutdown(code = 0, { waitInflight = false } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    process.stdin.pause();
  } catch {
    // ignore
  }
  if (waitInflight && inflightSet.size > 0) {
    await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, getShutdownDeadlineMs());
      timer.unref?.();
      Promise.allSettled([...inflightSet]).then(finish, finish);
    });
  }
  for (const ac of Array.from(inflightControllers.values())) {
    ac.__shuttingDown = true;
    try {
      ac.abort('shutdown');
    } catch {
      // ignore
    }
  }
  inflightControllers.clear();
  await cleanupRemote();
  try {
    await writeChain;
  } catch {
    // ignore
  }
  process.exit(code);
}

let stdinBuffer = '';
let discardingOversizedLine = false;

process.stdin.setEncoding('utf8');
process.stdout.on('error', () => {});
process.stdin.on('data', (chunk) => {
  if (discardingOversizedLine) {
    const nl = chunk.indexOf('\n');
    if (nl === -1) return;
    discardingOversizedLine = false;
    chunk = chunk.slice(nl + 1);
  }
  stdinBuffer += chunk;
  let idx;
  while ((idx = stdinBuffer.indexOf('\n')) !== -1) {
    let line = stdinBuffer.slice(0, idx);
    stdinBuffer = stdinBuffer.slice(idx + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      track(emit(rpcError(null, -32600, 'Request too large')));
      continue;
    }
    dispatchLine(line);
  }
  if (Buffer.byteLength(stdinBuffer, 'utf8') > MAX_LINE_BYTES) {
    stdinBuffer = '';
    discardingOversizedLine = true;
    track(emit(rpcError(null, -32600, 'Request too large')));
  }
});
process.stdin.on('end', () => {
  if (discardingOversizedLine) {
    discardingOversizedLine = false;
    stdinBuffer = '';
    shutdown(0, { waitInflight: true });
    return;
  }
  if (stdinBuffer.trim()) {
    if (Buffer.byteLength(stdinBuffer, 'utf8') > MAX_LINE_BYTES) {
      track(emit(rpcError(null, -32600, 'Request too large')));
    } else {
      dispatchLine(stdinBuffer);
    }
  }
  stdinBuffer = '';
  shutdown(0, { waitInflight: true });
});
process.stdin.on('error', () => {
  shutdown(0, { waitInflight: true });
});

let signalSeen = false;
function onSignal() {
  if (signalSeen) {
    process.exit(0);
  }
  signalSeen = true;
  shutdown(0, { waitInflight: false });
}
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
