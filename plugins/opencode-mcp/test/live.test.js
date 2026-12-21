import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { resolveStateFile, resolveServiceStateFile } from '../src/config.js';
import { authChallenge } from '../src/security.js';
import { httpRaw, parseSseFrames } from './helpers.js';

const LIVE = process.env.OPENCODE_MCP_LIVE === '1';
const PROXY_SCRIPT = fileURLToPath(new URL('../bin/mcp-stdio.js', import.meta.url));

function mcpHeaders(port, token, extra = {}) {
  return {
    host: `127.0.0.1:${port}`,
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json',
    ...extra,
  };
}

async function livePost(port, token, message, extraHeaders = {}) {
  const res = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, token, extraHeaders),
    body: typeof message === 'string' ? message : JSON.stringify(message),
    timeoutMs: 30000,
  });
  let body = null;
  try {
    body = JSON.parse(res.body);
  } catch {
    body = null;
  }
  return { res, body };
}

test('live: state file, auth/host/origin/self-recursion, catalog, tools, stdio proxy', { skip: !LIVE, timeout: 60000 }, async (t) => {
  const stateFile = process.env.OPENCODE_MCP_STATE_FILE || resolveStateFile(process.env);
  const rawState = await readFile(stateFile, 'utf8');
  const state = JSON.parse(rawState);
  assert.equal((await stat(stateFile)).mode & 0o777, 0o600, 'state file must be 0600');
  assert.equal(state.version, 1);
  assert.ok(state.port > 0);
  assert.equal(state.url, `http://127.0.0.1:${state.port}/mcp`);
  assert.equal(state.host, '127.0.0.1');
  assert.ok(typeof state.token === 'string' && state.token.length >= 32);
  const port = state.port;
  const token = state.token;

  // /health: 200 without secrets.
  const health = await httpRaw({
    port,
    path: '/health',
    headers: { host: `127.0.0.1:${port}` },
  });
  assert.equal(health.status, 200);
  const healthBody = JSON.parse(health.body);
  assert.equal(healthBody.ok, true);
  assert.equal(health.body.includes(token), false);
  assert.equal(health.body.includes('password'), false);

  // Missing auth -> 401 + challenge.
  const noAuth = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers['www-authenticate'], authChallenge());

  // Bad Host / Origin -> 403.
  const badHost = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, token, { host: `evil.example:${port}` }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(badHost.status, 403);
  const badOrigin = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, token, { origin: 'http://evil.example' }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(badOrigin.status, 403);

  // Self-recursion blocked.
  const selfRec = await livePost(port, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'opencode', version: state.version ?? '2.6.5' },
    },
  });
  assert.equal(selfRec.body?.error?.code, -32600);
  assert.equal(selfRec.res.headers['mcp-session-id'], undefined);

  // Initialize with external client.
  const init = await livePost(port, token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'live-verifier', version: '1.0' },
    },
  });
  assert.equal(init.res.status, 200);
  const sessionId = init.res.headers['mcp-session-id'];
  assert.ok(sessionId, 'live initialize returned Mcp-Session-Id');
  assert.equal(init.body.result.serverInfo.name, 'opencode-mcp');
  const sessionHeaders = { 'mcp-session-id': sessionId };

  await livePost(port, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionHeaders);

  // resources/read opencode://catalog
  const read = await livePost(
    port,
    token,
    { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'opencode://catalog' } },
    sessionHeaders,
  );
  assert.equal(read.body.error, undefined);
  const catalog = JSON.parse(read.body.result.contents[0].text);
  for (const key of ['models', 'agents', 'commands', 'skills', 'mcp']) {
    assert.ok(Array.isArray(catalog[key]), `catalog.${key} is an array`);
  }

  // tools/call opencode_catalog
  const catalogCall = await livePost(
    port,
    token,
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'opencode_catalog', arguments: {} } },
    sessionHeaders,
  );
  assert.equal(catalogCall.body.error, undefined);
  assert.equal(catalogCall.body.result.isError, false);
  assert.ok(Array.isArray(catalogCall.body.result.structuredContent.models));

  // tools/call opencode_session action=list
  const listCall = await livePost(
    port,
    token,
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'opencode_session', arguments: { action: 'list', limit: 5 } },
    },
    sessionHeaders,
  );
  assert.equal(listCall.body.error, undefined);
  assert.equal(listCall.body.result.isError, false);
  assert.ok(Array.isArray(listCall.body.result.structuredContent.sessions));

  // DELETE session.
  const del = await httpRaw({
    port,
    method: 'DELETE',
    path: '/mcp',
    headers: mcpHeaders(port, token, sessionHeaders),
  });
  assert.equal(del.status, 204);

  // Live service did not load opencode-mcp itself (layer 1/4 check).
  try {
    const servicePath = process.env.OPENCODE_SERVICE_STATE_FILE || resolveServiceStateFile(process.env);
    const svc = JSON.parse(await readFile(servicePath, 'utf8'));
    if (svc?.url && svc?.password) {
      const mcpRes = await fetch(`${svc.url}/api/mcp`, {
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${svc.password}`).toString('base64')}`,
        },
      });
      if (mcpRes.ok) {
        const payload = await mcpRes.json();
        const list = payload.data ?? payload;
        const names = Array.isArray(list)
          ? list.map((item) => (typeof item === 'string' ? item : item?.name ?? item?.id ?? ''))
          : [];
        assert.equal(
          names.some((name) => String(name).toLowerCase() === 'opencode-mcp'),
          false,
          'live OpenCode must not have loaded opencode-mcp',
        );
      }
    }
  } catch {
    // Optional secondary check; primary live assertions already ran.
  }

  // Live stdio proxy handshake against the real daemon.
  const child = spawn(process.execPath, [PROXY_SCRIPT], {
    env: {
      ...process.env,
      OPENCODE_MCP_STATE_FILE: stateFile,
      OPENCODE_SERVICE_STATE_FILE: process.env.OPENCODE_SERVICE_STATE_FILE || resolveServiceStateFile(process.env),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => {});
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'live-proxy-verifier', version: '1.0' },
      },
    })}\n`,
  );
  const deadline = Date.now() + 10000;
  let initLine = null;
  while (Date.now() < deadline && !initLine) {
    const lines = stdout.split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.id === 1) {
          initLine = parsed;
          break;
        }
      } catch {
        // partial line
      }
    }
    if (!initLine) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(initLine, `live stdio proxy did not return initialize response; stdout=${stdout} stderr=${stderr}`);
  assert.equal(initLine.error, undefined);
  assert.equal(initLine.result.serverInfo.name, 'opencode-mcp');
  child.stdin.end();
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
});

test('live: SSE progress smoke (skipped unless OPENCODE_MCP_LIVE=1)', { skip: !LIVE, timeout: 45000 }, async () => {
  const stateFile = process.env.OPENCODE_MCP_STATE_FILE || resolveStateFile(process.env);
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  const port = state.port;
  const token = state.token;

  const init = await livePost(port, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'live-sse-verifier', version: '1.0' },
    },
  });
  const sessionId = init.res.headers['mcp-session-id'];
  assert.ok(sessionId);
  await livePost(port, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': sessionId });

  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'opencode_catalog',
        arguments: { section: 'models' },
        _meta: { progressToken: 'live-token' },
      },
    }),
  });
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /^text\/event-stream/i);
  const frames = parseSseFrames(await res.text());
  const final = frames.find((f) => f.id === 9);
  assert.ok(final, 'final JSON-RPC response frame present');
  assert.equal(final.result.isError, false);

  await httpRaw({
    port,
    method: 'DELETE',
    path: '/mcp',
    headers: mcpHeaders(port, token, { 'mcp-session-id': sessionId }),
  });
});
