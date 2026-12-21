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

class ProxyUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProxyUnavailableError';
  }
}

let cachedState = null; // not used as a cache across reconnects; kept for clarity
let sessionId = null;
let initParams = null;
let reconnectPromise = null;
let pendingClientInit = null;
let shuttingDown = false;
let writeChain = Promise.resolve();
const inflight = new Set();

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

function requestHeaders(token, session, accept = 'application/json, text/event-stream') {
  const headers = {
    'Content-Type': 'application/json',
    Accept: accept,
    Authorization: `Bearer ${token}`,
  };
  if (session) headers['Mcp-Session-Id'] = session;
  return headers;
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
async function postOnce(state, message, session, { onJson } = {}) {
  const response = await fetch(state.url, {
    method: 'POST',
    headers: requestHeaders(state.token, session),
    body: JSON.stringify(message),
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
      parsed = obj;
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
}

/**
 * Internal transparent re-initialize using cached client initialize params.
 * The server's initialize response is consumed and never written to stdout.
 */
async function internalInitialize(state) {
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
  try {
    initResult = await postOnce(state, initMessage, null, { onJson: () => {} });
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

  try {
    const initialized = await postOnce(
      state,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      sessionId,
      { onJson: () => {} },
    );
    if (!initialized.ok) {
      log(`notifications/initialized returned HTTP ${initialized.status} after reconnect`);
    }
  } catch (err) {
    log(`notifications/initialized failed after reconnect: ${err?.message || err}`);
  }
  return sessionId;
}

async function recover(failedSession) {
  if (sessionId && sessionId !== failedSession) return sessionId;
  if (reconnectPromise) return reconnectPromise;
  reconnectPromise = (async () => {
    const state = await loadState();
    if (!state) {
      throw new ProxyUnavailableError('state file not found; is the OpenCode service running?');
    }
    log(`reconnecting to ${state.url} after session ${failedSession || '(none)'} failed`);
    sessionId = null;
    return internalInitialize(state);
  })();
  try {
    return await reconnectPromise;
  } finally {
    reconnectPromise = null;
  }
}

async function attemptRequest(state, message) {
  let result;
  try {
    result = await postOnce(state, message, sessionId, {
      onJson: (obj) => {
        emit(obj);
      },
    });
  } catch (err) {
    return { kind: 'network', error: err, emitted: false };
  }

  if (result.newSession) sessionId = result.newSession;

  if (result.status === 401 || result.status === 404) {
    return { kind: 'recoverable', status: result.status, parsed: result.parsed };
  }
  if (!result.ok) {
    return { kind: 'http-error', status: result.status, parsed: result.parsed };
  }
  return { kind: 'ok', status: result.status, emitted: result.emitted };
}

async function handleInitialize(message) {
  const id = message.id;
  initParams =
    message.params && typeof message.params === 'object'
      ? structuredClone(message.params)
      : message.params ?? {};

  const state = await loadState();
  if (!state) {
    await emit(unavailableError(id, 'state file not found'));
    return;
  }

  let result;
  try {
    // initialize must never carry a stale Mcp-Session-Id
    result = await postOnce(state, message, null, {
      onJson: (obj) => {
        emit(obj);
      },
    });
  } catch (err) {
    await emit(unavailableError(id, err?.message || 'fetch failed'));
    return;
  }

  if (result.newSession) sessionId = result.newSession;

  if (!result.ok && !result.emitted) {
    if (result.parsed && typeof result.parsed === 'object') {
      await emit(result.parsed);
    } else {
      await emit(unavailableError(id, `HTTP ${result.status}`));
    }
  }
}

async function handleForwardRequest(message) {
  if (pendingClientInit) {
    try {
      await pendingClientInit;
    } catch {
      // handled by initialize flow
    }
  }
  const id = message.id;
  const state = await loadState();
  if (!state) {
    await emit(unavailableError(id, 'state file not found'));
    return;
  }

  const failedSession = sessionId;
  let outcome;
  try {
    outcome = await attemptRequest(state, message);
  } catch (err) {
    outcome = { kind: 'network', error: err };
  }
  if (outcome.kind === 'ok') return;

  if (outcome.kind === 'network' || outcome.kind === 'recoverable') {
    try {
      const freshState = await loadState();
      if (!freshState) {
        throw new ProxyUnavailableError('state file not found; is the OpenCode service running?');
      }
      await recover(failedSession);
      const retry = await attemptRequest(freshState, message);
      if (retry.kind === 'ok') return;
      if (retry.kind === 'http-error' || retry.kind === 'recoverable') {
        if (retry.parsed && typeof retry.parsed === 'object') {
          await emit(retry.parsed);
        } else {
          await emit(unavailableError(id, `HTTP ${retry.status}`));
        }
      } else {
        await emit(unavailableError(id, retry.error?.message || 'connection failed'));
      }
    } catch (err) {
      await emit(unavailableError(id, err?.message || 'connection failed'));
    }
    return;
  }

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
  if (waitInflight) {
    await Promise.allSettled([...inflightSet]);
  }
  await cleanupRemote();
  try {
    await writeChain;
  } catch {
    // ignore
  }
  process.exit(code);
}

let stdinBuffer = '';

process.stdin.setEncoding('utf8');
process.stdout.on('error', () => {});
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  let idx;
  while ((idx = stdinBuffer.indexOf('\n')) !== -1) {
    let line = stdinBuffer.slice(0, idx);
    stdinBuffer = stdinBuffer.slice(idx + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    dispatchLine(line);
  }
});
process.stdin.on('end', () => {
  if (stdinBuffer.trim()) {
    dispatchLine(stdinBuffer);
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
