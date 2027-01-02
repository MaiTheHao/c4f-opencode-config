import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../src/config.js';
import { startHttpServer } from '../src/http-server.js';
import { activatePlugin, getSingleton, resetSingletonForTests } from '../src/singleton.js';
import {
  buildCatalogFixture,
  createMockBridge,
  httpRaw,
  idleMessages,
  makeMockCtx,
  makeTempEnv,
  parseSseFrames,
  waitFor,
} from './helpers.js';

function mcpHeaders(port, extra = {}) {
  return {
    host: `127.0.0.1:${port}`,
    authorization: 'Bearer protocol-token',
    'content-type': 'application/json',
    accept: 'application/json',
    ...extra,
  };
}

async function startTestServer(t, { env = {}, bridgeOpts = {}, methods = {} } = {}) {
  const tmp = await makeTempEnv();
  const mock = createMockBridge({ ...bridgeOpts, methods });
  const config = loadConfig(null, {
    ...tmp.env,
    OPENCODE_MCP_TOKEN: 'protocol-token',
    ...env,
  });
  const server = await startHttpServer({ config, bridge: mock.bridge, getContext: () => null });
  t.after(async () => {
    try {
      await server.close();
    } catch {
      // ignore close errors during cleanup
    }
    await tmp.cleanup();
  });
  return { server, config, mock, tmp, port: server.port };
}

async function initSession(port, { id = 1, protocolVersion = '2025-06-18', clientInfo = { name: 'test-harness', version: '1.0' }, token = 'protocol-token' } = {}) {
  const res = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, { authorization: `Bearer ${token}` }),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: { protocolVersion, capabilities: {}, clientInfo },
    }),
  });
  let body = null;
  try {
    body = JSON.parse(res.body);
  } catch {
    body = null;
  }
  return { res, body, sessionId: res.headers['mcp-session-id'] };
}

test('POST /mcp initialize negotiates protocol versions and returns session id + capabilities', async (t) => {
  const { port, server } = await startTestServer(t);

  const cases = [
    ['2025-06-18', '2025-06-18'],
    ['2025-03-26', '2025-03-26'],
    ['2024-11-05', '2024-11-05'],
    ['1999-01-01', '2025-06-18'],
    [undefined, '2025-06-18'],
  ];
  let id = 1;
  for (const [requested, expected] of cases) {
    const res = await httpRaw({
      port,
      method: 'POST',
      path: '/mcp',
      headers: mcpHeaders(port),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: id++,
        method: 'initialize',
        params: {
          ...(requested ? { protocolVersion: requested } : {}),
          capabilities: {},
          clientInfo: { name: 'claude-code', version: '1.0.0' },
        },
      }),
    });
    assert.equal(res.status, 200);
    const sessionId = res.headers['mcp-session-id'];
    assert.ok(sessionId && /^[0-9a-f-]{36}$/i.test(sessionId), 'expected UUIDv4 Mcp-Session-Id');
    const body = JSON.parse(res.body);
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, id - 1);
    assert.equal(body.result.protocolVersion, expected);
    assert.equal(body.result.capabilities.tools.listChanged, false);
    assert.equal(body.result.capabilities.resources.subscribe, false);
    assert.equal(body.result.capabilities.resources.listChanged, false);
    assert.equal(body.result.serverInfo.name, 'opencode-mcp');
    assert.equal(body.result.serverInfo.version, '1.0.0');
  }
  assert.equal(server.sessions.size, cases.length, 'one MCP session per successful initialize');
});

test('initialize with clientInfo.name "opencode" is blocked with -32600 and creates no session', async (t) => {
  const { port, server } = await startTestServer(t);
  for (const name of ['opencode', 'OpenCode', ' OPENCODE ', 'OpEnCoDe']) {
    const { res, body, sessionId } = await initSession(port, {
      id: 1,
      clientInfo: { name, version: '2.6.5' },
    });
    assert.equal(res.status, 200, `self-recursion response for ${JSON.stringify(name)}`);
    assert.equal(sessionId, undefined, 'no Mcp-Session-Id for self-recursion rejection');
    assert.equal(body.error?.code, -32600);
    assert.equal(
      body.error?.message,
      'Self-recursion blocked: OpenCode cannot connect to its own MCP server',
    );
  }
  assert.equal(server.sessions.size, 0, 'no session allocated on self-recursion');

  // A similarly-named client is not blocked.
  const ok = await initSession(port, { id: 2, clientInfo: { name: 'opencode-cli', version: '1' } });
  assert.ok(ok.sessionId);
  assert.equal(server.sessions.size, 1);
});

test('tools/list, resources/list, resources/read (fresh catalog), notifications, ping', async (t) => {
  let catalogCalls = 0;
  const { port } = await startTestServer(t, {
    methods: {
      getCatalog: async () => {
        catalogCalls += 1;
        const fixture = buildCatalogFixture();
        fixture.models = [
          { ...fixture.models[0], name: `Fresh Model ${catalogCalls}` },
          ...fixture.models.slice(1),
        ];
        return fixture;
      },
    },
  });
  const { sessionId } = await initSession(port);
  assert.ok(sessionId);
  const withSession = (extra = {}) => mcpHeaders(port, { 'mcp-session-id': sessionId, ...extra });

  const toolsRes = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession(),
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  assert.equal(toolsRes.status, 200);
  const toolsBody = JSON.parse(toolsRes.body);
  const tools = toolsBody.result.tools;
  assert.equal(tools.length, 6);
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [
      'opencode_batch',
      'opencode_catalog',
      'opencode_command',
      'opencode_run',
      'opencode_send',
      'opencode_session',
    ],
  );
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0, `${tool.name} has description`);
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} inputSchema is object`);
    assert.equal(typeof tool.inputSchema?.properties, 'object');
  }

  const resourcesRes = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession(),
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list' }),
  });
  assert.equal(resourcesRes.status, 200);
  const resourcesBody = JSON.parse(resourcesRes.body);
  assert.equal(resourcesBody.result.resources.length, 1);
  const resource = resourcesBody.result.resources[0];
  assert.equal(resource.uri, 'opencode://catalog');
  assert.equal(resource.mimeType, 'application/json');
  assert.equal(resource.name, 'OpenCode Catalog');
  assert.equal(typeof resource.description, 'string');

  for (const expectedName of ['Fresh Model 1', 'Fresh Model 2']) {
    const readRes = await httpRaw({
      port,
      method: 'POST',
      path: '/mcp',
      headers: withSession(),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'opencode://catalog' },
      }),
    });
    assert.equal(readRes.status, 200);
    const body = JSON.parse(readRes.body);
    const contents = body.result.contents;
    assert.equal(contents.length, 1);
    assert.equal(contents[0].uri, 'opencode://catalog');
    assert.equal(contents[0].mimeType, 'application/json');
    const parsed = JSON.parse(contents[0].text);
    assert.equal(parsed.models[0].name, expectedName, 'resources/read serves fresh catalog each call');
    assert.ok(Array.isArray(parsed.models));
    assert.ok(Array.isArray(parsed.agents));
    assert.ok(Array.isArray(parsed.commands));
    assert.ok(Array.isArray(parsed.skills));
    assert.ok(Array.isArray(parsed.mcp));
  }

  // Unsupported resource URI -> -32602.
  const badResource = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession(),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'opencode://nope' },
    }),
  });
  assert.equal(badResource.status, 200);
  assert.equal(JSON.parse(badResource.body).error?.code, -32602);

  // notifications/initialized -> 202.
  const notif = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession(),
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notif.status, 202);
  assert.equal(notif.body, '');

  // ping -> {}.
  const ping = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession(),
    body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
  });
  assert.equal(ping.status, 200);
  assert.deepEqual(JSON.parse(ping.body), { jsonrpc: '2.0', id: 6, result: {} });
});

test('tools/call SSE streams notifications/progress with matching token then final response', async (t) => {
  const { port, mock } = await startTestServer(t, {
    bridgeOpts: { state: { active: { ses_1: { type: 'running' } } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  const { sessionId } = await initSession(port);
  const url = `http://127.0.0.1:${port}/mcp`;
  const request = {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'opencode_run',
      arguments: { prompt: 'hello sse', dir: '/tmp/proto-sse', waitSeconds: 5 },
      _meta: { progressToken: 'prog-1' },
    },
  };

  const fetchPromise = fetch(url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer protocol-token',
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify(request),
  });

  await waitFor(() => mock.channel.subscriptions.length > 0, 3000, 'wait-engine event subscription');
  mock.channel.push({ id: 'evt_step', type: 'session.step.started', data: { sessionID: 'ses_1' } });
  await new Promise((resolve) => setTimeout(resolve, 25));
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'SSE result', time: 9000 });
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });

  const res = await fetchPromise;
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /^text\/event-stream/i);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  const text = await res.text();
  const frames = parseSseFrames(text);

  const progressFrames = frames.filter((f) => f.method === 'notifications/progress');
  assert.ok(progressFrames.length >= 1, `expected progress frames, got ${text}`);
  for (const frame of progressFrames) {
    assert.equal(frame.jsonrpc, '2.0');
    assert.equal(frame.params.progressToken, 'prog-1');
    assert.equal(typeof frame.params.progress, 'number');
    assert.equal(typeof frame.params.total, 'number');
  }

  const responses = frames.filter((f) => f.id === 10);
  assert.equal(responses.length, 1, 'exactly one final JSON-RPC response frame');
  assert.ok(frames[frames.length - 1].id === 10, 'final frame is the JSON-RPC response');
  const final = responses[0];
  assert.equal(final.error, undefined);
  assert.equal(final.result.isError, false);
  assert.equal(final.result.structuredContent.status, 'succeeded');
  assert.equal(final.result.structuredContent.sessionID, 'ses_1');
  assert.equal(final.result.structuredContent.text, 'SSE result');
  assert.equal(final.result.content[0].type, 'text');
  assert.equal(JSON.parse(final.result.content[0].text).status, 'succeeded');
});

test('POST SSE omits notifications/progress when no progressToken is provided', async (t) => {
  const { port, mock } = await startTestServer(t, {
    bridgeOpts: { state: { active: { ses_1: { type: 'running' } } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  const { sessionId } = await initSession(port);
  const url = `http://127.0.0.1:${port}/mcp`;
  const request = {
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: {
      name: 'opencode_run',
      arguments: { prompt: 'hello no token', dir: '/tmp/proto-sse-no-token', waitSeconds: 5 },
    },
  };

  const fetchPromise = fetch(url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer protocol-token',
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify(request),
  });

  await waitFor(() => mock.channel.subscriptions.length > 0, 3000, 'wait-engine subscription');
  mock.channel.push({ id: 'evt_step', type: 'session.step.started', data: { sessionID: 'ses_1' } });
  await new Promise((resolve) => setTimeout(resolve, 25));
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'No token result', time: 9000 });
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });

  const res = await fetchPromise;
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /^text\/event-stream/i);
  const text = await res.text();
  const frames = parseSseFrames(text);
  const progressFrames = frames.filter((f) => f.method === 'notifications/progress');
  assert.equal(progressFrames.length, 0, `unexpected progress without progressToken: ${text}`);
  const responses = frames.filter((f) => f.id === 20);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].error, undefined);
});

test('MCP-Protocol-Version header is validated on non-initialize requests', async (t) => {
  const { port } = await startTestServer(t);
  const { sessionId } = await initSession(port);
  const withSession = (extra = {}) => mcpHeaders(port, { 'mcp-session-id': sessionId, ...extra });

  const ok = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession({ 'mcp-protocol-version': '2025-06-18' }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'ping' }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body).result, {});

  const absent = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession(),
    body: JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' }),
  });
  assert.equal(absent.status, 200);

  const bad = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession({ 'mcp-protocol-version': '1999-01-01' }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' }),
  });
  assert.equal(bad.status, 400);
  const badBody = JSON.parse(bad.body);
  assert.equal(badBody.id, 23);
  assert.equal(badBody.error?.code, -32600);
  assert.equal(badBody.error?.message, 'Unsupported MCP-Protocol-Version');

  // Valid future protocol dates are tolerated for forward compatibility.
  const future = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession({ 'mcp-protocol-version': '2099-01-01' }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 25, method: 'ping' }),
  });
  assert.equal(future.status, 200);
  assert.deepEqual(JSON.parse(future.body).result, {});

  // Malformed and unsupported older dates remain rejected.
  for (const [idx, version] of ['latest', '2025-6-1'].entries()) {
    const malformed = await httpRaw({
      port,
      method: 'POST',
      path: '/mcp',
      headers: withSession({ 'mcp-protocol-version': version }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 26 + idx, method: 'ping' }),
    });
    assert.equal(malformed.status, 400, `malformed version ${version} must be rejected`);
    assert.equal(JSON.parse(malformed.body).error?.code, -32600);
  }

  const older = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: withSession({ 'mcp-protocol-version': '2025-01-01' }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 28, method: 'ping' }),
  });
  assert.equal(older.status, 400);
  assert.equal(JSON.parse(older.body).error?.code, -32600);
  assert.equal(JSON.parse(older.body).error?.message, 'Unsupported MCP-Protocol-Version');

  // Initialize is exempt from the header check (new session negotiation).
  const init = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-protocol-version': '1999-01-01' }),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 24,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } },
    }),
  });
  assert.equal(init.status, 200);
  assert.equal(JSON.parse(init.body).result.protocolVersion, '2025-06-18');

  const badGet = await httpRaw({
    port,
    method: 'GET',
    path: '/mcp',
    headers: {
      host: `127.0.0.1:${port}`,
      authorization: 'Bearer protocol-token',
      accept: 'text/event-stream',
      'mcp-session-id': sessionId,
      'mcp-protocol-version': '1999-01-01',
    },
  });
  assert.equal(badGet.status, 400);
  assert.equal(JSON.parse(badGet.body).error?.code, -32600);
});

test('notifications/cancelled aborts an active POST SSE tools/call', async (t) => {
  const { port, mock } = await startTestServer(t, {
    bridgeOpts: { state: { active: { ses_1: { type: 'running' } } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  const { sessionId } = await initSession(port);
  const url = `http://127.0.0.1:${port}/mcp`;
  const request = {
    jsonrpc: '2.0',
    id: 40,
    method: 'tools/call',
    params: {
      name: 'opencode_run',
      arguments: { prompt: 'cancel me', dir: '/tmp/proto-sse-cancel', waitSeconds: 30 },
      _meta: { progressToken: 'prog-cancel' },
    },
  };

  const fetchPromise = fetch(url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer protocol-token',
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify(request),
  });

  await waitFor(() => mock.channel.subscriptions.length > 0, 3000, 'wait-engine subscription');

  const cancel = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionId }),
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 40, reason: 'user cancelled' },
    }),
  });
  assert.equal(cancel.status, 202);

  const res = await Promise.race([
    fetchPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE did not start')), 2000)),
  ]);
  assert.equal(res.status, 200);
  const text = await Promise.race([
    res.text(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE did not close')), 3000)),
  ]);
  const frames = parseSseFrames(text);
  assert.equal(
    frames.some((f) => f.id === 40),
    false,
    'aborted SSE request should close without a final response',
  );
  await waitFor(
    () => mock.channel.subscriptions.some((s) => s.aborted || s.ended),
    2000,
    'wait subscription aborted',
  );
});

test('sessionless notifications/cancelled does not abort another session inflight request', async (t) => {
  const { port, mock } = await startTestServer(t, {
    bridgeOpts: { state: { active: { ses_1: { type: 'running' } } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  await initSession(port, { id: 1 });
  const { sessionId: sessionB } = await initSession(port, { id: 2 });
  const url = `http://127.0.0.1:${port}/mcp`;
  const request = {
    jsonrpc: '2.0',
    id: 41,
    method: 'tools/call',
    params: {
      name: 'opencode_run',
      arguments: { prompt: 'do not cross-cancel', dir: '/tmp/proto-sse-cross-cancel', waitSeconds: 30 },
      _meta: { progressToken: 'prog-cross' },
    },
  };

  const fetchPromise = fetch(url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer protocol-token',
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'mcp-session-id': sessionB,
    },
    body: JSON.stringify(request),
  });

  await waitFor(() => mock.channel.subscriptions.length > 0, 3000, 'wait-engine event subscription');

  // Sessionless cancel must only target the sessionless key, never sessionB's inflight call.
  const crossCancel = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port),
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 41, reason: 'no session header' },
    }),
  });
  assert.equal(crossCancel.status, 202);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    mock.channel.subscriptions.some((s) => s.aborted || s.ended),
    false,
    'sessionless cancel must not abort another session inflight request',
  );

  // Proper session-scoped cancel still works and ends the SSE request.
  const properCancel = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionB }),
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 41, reason: 'real cancel' },
    }),
  });
  assert.equal(properCancel.status, 202);
  const res = await Promise.race([
    fetchPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE did not start')), 2000)),
  ]);
  assert.equal(res.status, 200);
  const text = await Promise.race([
    res.text(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE did not close')), 3000)),
  ]);
  const frames = parseSseFrames(text);
  assert.equal(frames.some((f) => f.id === 41), false);
  await waitFor(
    () => mock.channel.subscriptions.some((s) => s.aborted || s.ended),
    2000,
    'wait subscription aborted after session-scoped cancel',
  );
});

test('batch POST client disconnect aborts current item and stops processing remaining items', async (t) => {
  let catalogCalls = 0;
  const { port, mock } = await startTestServer(t, {
    bridgeOpts: { state: { active: { ses_1: { type: 'running' } } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
      getCatalog: async () => {
        catalogCalls += 1;
        return buildCatalogFixture();
      },
    },
  });
  const { sessionId } = await initSession(port);
  const batch = [
    {
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: {
        name: 'opencode_run',
        arguments: { prompt: 'hang batch', dir: '/tmp/proto-batch-disconnect', waitSeconds: 30 },
        _meta: { progressToken: 'prog-batch' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 51,
      method: 'tools/call',
      params: { name: 'opencode_catalog', arguments: {} },
    },
  ];

  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionId }),
  });
  req.on('error', () => {});
  req.write(JSON.stringify(batch));
  req.end();

  await waitFor(() => mock.channel.subscriptions.length > 0, 3000, 'wait-engine event subscription');
  req.destroy();

  await waitFor(
    () => mock.channel.subscriptions.some((s) => s.aborted || s.ended),
    2000,
    'subscription aborted after batch client disconnect',
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(catalogCalls, 0, 'remaining batch item must not be processed after disconnect');
});

test('DELETE /mcp closes active GET SSE stream for that session', async (t) => {
  const { port } = await startTestServer(t);
  const { sessionId } = await initSession(port);
  const url = `http://127.0.0.1:${port}/mcp`;
  const controller = new AbortController();
  const sseRes = await fetch(url, {
    method: 'GET',
    headers: {
      authorization: 'Bearer protocol-token',
      accept: 'text/event-stream',
      'mcp-session-id': sessionId,
    },
    signal: controller.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const first = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('no keepalive received')), 2000)),
  ]);
  assert.match(new TextDecoder().decode(first.value ?? new Uint8Array()), /keepalive|^:/m);

  const del = await httpRaw({
    port,
    method: 'DELETE',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionId }),
  });
  assert.equal(del.status, 204);

  const next = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE stream stayed open')), 2000)),
  ]);
  assert.equal(next.done, true, 'GET SSE stream should be closed on session DELETE');
  controller.abort();
  try {
    await reader.cancel();
  } catch {
    // ignore
  }
});

test('tools/call without SSE returns application/json CallToolResult', async (t) => {
  const { port } = await startTestServer(t);
  const { sessionId } = await initSession(port);
  const res = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionId }),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'opencode_catalog', arguments: {} },
    }),
  });
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type']), /^application\/json/i);
  const body = JSON.parse(res.body);
  assert.equal(body.id, 11);
  const result = body.result;
  assert.equal(result.isError, false);
  assert.equal(result.content[0].type, 'text');
  const parsed = JSON.parse(result.content[0].text);
  assert.deepEqual(parsed, result.structuredContent);
  assert.ok(Array.isArray(parsed.models));
  assert.ok(Array.isArray(parsed.agents));
  assert.ok(Array.isArray(parsed.commands));
  assert.ok(Array.isArray(parsed.skills));
  assert.ok(Array.isArray(parsed.mcp));

  // Unknown tool -> JSON-RPC -32602.
  const unknown = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionId }),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'no_such_tool', arguments: {} },
    }),
  });
  assert.equal(unknown.status, 200);
  assert.equal(JSON.parse(unknown.body).error?.code, -32602);
});

test('GET /mcp SSE keepalive with valid session, DELETE /mcp 204 and session invalidation', async (t) => {
  const { port } = await startTestServer(t);
  const { sessionId } = await initSession(port);
  assert.ok(sessionId);
  const url = `http://127.0.0.1:${port}/mcp`;

  // GET without session -> 400/404.
  const noSession = await fetch(url, {
    method: 'GET',
    headers: { authorization: 'Bearer protocol-token', accept: 'text/event-stream' },
  });
  assert.ok([400, 404].includes(noSession.status), `unexpected GET status ${noSession.status}`);
  await noSession.text();

  const badSession = await fetch(url, {
    method: 'GET',
    headers: {
      authorization: 'Bearer protocol-token',
      accept: 'text/event-stream',
      'mcp-session-id': '00000000-0000-4000-8000-000000000000',
    },
  });
  assert.ok([400, 404].includes(badSession.status), `unexpected GET status ${badSession.status}`);
  await badSession.text();

  // Valid session opens SSE stream and receives an immediate keepalive.
  const controller = new AbortController();
  const sseRes = await fetch(url, {
    method: 'GET',
    headers: {
      authorization: 'Bearer protocol-token',
      accept: 'text/event-stream',
      'mcp-session-id': sessionId,
    },
    signal: controller.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(String(sseRes.headers.get('content-type')), /^text\/event-stream/i);
  const reader = sseRes.body.getReader();
  const firstChunk = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('no keepalive received')), 2000)),
  ]);
  const decoded = new TextDecoder().decode(firstChunk.value ?? new Uint8Array());
  assert.match(decoded, /keepalive|^:/m, 'expected SSE keepalive comment');
  controller.abort();
  try {
    await reader.cancel();
  } catch {
    // aborted stream
  }

  // DELETE valid session -> 204; subsequent use of session header -> 404.
  const del = await httpRaw({
    port,
    method: 'DELETE',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionId }),
  });
  assert.equal(del.status, 204);

  const afterDelete = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionId }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'ping' }),
  });
  assert.equal(afterDelete.status, 404);
  const errBody = JSON.parse(afterDelete.body);
  assert.equal(errBody.error?.code, -32001);

  const delAgain = await httpRaw({
    port,
    method: 'DELETE',
    path: '/mcp',
    headers: mcpHeaders(port, { 'mcp-session-id': sessionId }),
  });
  assert.equal(delAgain.status, 404);
});

test('unknown method -32601, invalid request -32600, parse error -32700', async (t) => {
  const { port } = await startTestServer(t);
  const { sessionId } = await initSession(port);
  const headers = mcpHeaders(port, { 'mcp-session-id': sessionId });

  const unknown = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'does/not/exist' }),
  });
  assert.equal(unknown.status, 200);
  assert.equal(JSON.parse(unknown.body).error?.code, -32601);

  const invalid = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 31 }),
  });
  assert.equal(invalid.status, 200);
  assert.equal(JSON.parse(invalid.body).error?.code, -32600);

  const parseError = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers,
    body: '{not valid json',
  });
  assert.equal(parseError.status, 400);
  const parseBody = JSON.parse(parseError.body);
  assert.equal(parseBody.error?.code, -32700);
  assert.equal(parseBody.id, null);
});

function listenNet(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: () =>
          new Promise((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

test('singleton: two locations share one port; cleanup ref-counts and owns state file', async (t) => {
  await resetSingletonForTests();
  const tmp = await makeTempEnv();
  const env = { ...tmp.env, OPENCODE_MCP_TOKEN: 'singleton-token', OPENCODE_MCP_PORT: '0' };
  const a = makeMockCtx();
  const b = makeMockCtx();
  t.after(async () => {
    await resetSingletonForTests();
    await tmp.cleanup();
  });

  const cleanup1 = await activatePlugin(a.ctx, { env });
  const cleanup2 = await activatePlugin(b.ctx, { env });
  assert.equal(typeof cleanup1, 'function');
  assert.equal(typeof cleanup2, 'function');

  const state = JSON.parse(await readFile(tmp.stateFile, 'utf8'));
  assert.equal(state.version, 1);
  assert.equal(state.pid, process.pid);
  assert.equal(state.host, '127.0.0.1');
  assert.ok(state.port > 0);
  assert.equal(state.url, `http://127.0.0.1:${state.port}/mcp`);
  assert.equal(state.token, 'singleton-token');
  assert.equal(typeof state.startedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(state.startedAt)));
  assert.equal((await stat(tmp.stateFile)).mode & 0o777, 0o600);

  const health = await httpRaw({
    port: state.port,
    path: '/health',
    headers: { host: `127.0.0.1:${state.port}` },
  });
  assert.equal(health.status, 200);
  assert.equal(getSingleton()?.refCount, 2);

  // First cleanup: server stays alive, state file stays, transform disposed.
  await cleanup1();
  assert.equal(a.disposals.length, 1);
  assert.equal(getSingleton()?.refCount, 1);
  assert.equal((await stat(tmp.stateFile)).isFile(), true);
  const healthAfter1 = await httpRaw({
    port: state.port,
    path: '/health',
    headers: { host: `127.0.0.1:${state.port}` },
  });
  assert.equal(healthAfter1.status, 200);

  // Idempotent cleanup does not decrement twice.
  await cleanup1();
  assert.equal(getSingleton()?.refCount, 1);

  // Second cleanup: server closed and state file removed.
  await cleanup2();
  assert.equal(b.disposals.length, 1);
  assert.equal(getSingleton() ?? null, null);
  await assert.rejects(readFile(tmp.stateFile, 'utf8'));
  await assert.rejects(
    httpRaw({ port: state.port, path: '/health', headers: { host: `127.0.0.1:${state.port}` } }),
  );
});

test('singleton cleanup does not delete a state file owned by another pid', async (t) => {
  await resetSingletonForTests();
  const tmp = await makeTempEnv();
  const env = { ...tmp.env, OPENCODE_MCP_TOKEN: 'pid-token', OPENCODE_MCP_PORT: '0' };
  const a = makeMockCtx();
  t.after(async () => {
    await resetSingletonForTests();
    await tmp.cleanup();
  });
  const cleanup = await activatePlugin(a.ctx, { env });
  const state = JSON.parse(await readFile(tmp.stateFile, 'utf8'));
  await writeFile(tmp.stateFile, JSON.stringify({ ...state, pid: process.pid + 99999 }));
  await cleanup();
  const stillThere = JSON.parse(await readFile(tmp.stateFile, 'utf8'));
  assert.equal(stillThere.pid, process.pid + 99999, 'foreign pid state file must not be unlinked');
});

test('singleton: EADDRINUSE falls back to ephemeral port; strictPort rejects', async (t) => {
  await resetSingletonForTests();
  const held = await listenNet(0);
  const tmp = await makeTempEnv();
  const tmp2 = await makeTempEnv();
  t.after(async () => {
    await resetSingletonForTests();
    await held.close();
    await tmp.cleanup();
    await tmp2.cleanup();
  });

  const env = {
    ...tmp.env,
    OPENCODE_MCP_TOKEN: 'fallback-token',
    OPENCODE_MCP_PORT: String(held.port),
  };
  const a = makeMockCtx();
  const cleanup = await activatePlugin(a.ctx, { env });
  const state = JSON.parse(await readFile(tmp.stateFile, 'utf8'));
  assert.notEqual(state.port, held.port, 'fallback must bind a different port');
  assert.ok(state.port > 0);
  assert.equal(state.url, `http://127.0.0.1:${state.port}/mcp`);
  const health = await httpRaw({
    port: state.port,
    path: '/health',
    headers: { host: `127.0.0.1:${state.port}` },
  });
  assert.equal(health.status, 200);
  await cleanup();
  await resetSingletonForTests();

  const envStrict = {
    ...tmp2.env,
    OPENCODE_MCP_TOKEN: 'strict-token',
    OPENCODE_MCP_PORT: String(held.port),
    OPENCODE_MCP_STRICT_PORT: '1',
  };
  const b = makeMockCtx();
  await assert.rejects(() => activatePlugin(b.ctx, { env: envStrict }));
  await assert.rejects(readFile(tmp2.stateFile, 'utf8'));
});

test('ctx.mcp.transform removes opencode-mcp by name and self loopback URL, keeps others', async (t) => {
  await resetSingletonForTests();
  const tmp = await makeTempEnv();
  const env = { ...tmp.env, OPENCODE_MCP_TOKEN: 'transform-token', OPENCODE_MCP_PORT: '0' };
  const a = makeMockCtx();
  t.after(async () => {
    await resetSingletonForTests();
    await tmp.cleanup();
  });
  const cleanup = await activatePlugin(a.ctx, { env });
  const state = JSON.parse(await readFile(tmp.stateFile, 'utf8'));
  const port = state.port;
  assert.equal(a.transformCalls.length, 1, 'transform registered on activation');

  const entries = new Map([
    ['opencode-mcp', { type: 'local', command: ['node', 'x.js'] }],
    ['by-127', { type: 'remote', url: `http://127.0.0.1:${port}/mcp` }],
    ['by-localhost', { type: 'remote', url: `http://localhost:${port}/mcp` }],
    ['by-ipv6', { type: 'remote', url: `http://[::1]:${port}/mcp` }],
    ['unrelated', { type: 'remote', url: 'http://127.0.0.1:9999/mcp' }],
    ['named-other', { type: 'remote', url: `http://127.0.0.1:${port}/other` }],
    ['other', { type: 'local', command: ['foo'] }],
  ]);
  const editor = {
    list: () => [...entries.entries()],
    remove: (name) => {
      entries.delete(name);
      return true;
    },
    get: (name) => entries.get(name),
  };
  await a.transformCalls[0](editor);
  assert.deepEqual(
    [...entries.keys()].sort(),
    ['named-other', 'other', 'unrelated'],
    'self entries removed, unrelated kept',
  );

  await cleanup();
  assert.equal(a.disposals.length, 1, 'transform registration disposed on cleanup');
});

test('OPENCODE_MCP=0 disables activation cleanly', async (t) => {
  await resetSingletonForTests();
  const tmp = await makeTempEnv();
  const a = makeMockCtx();
  t.after(async () => {
    await resetSingletonForTests();
    await tmp.cleanup();
  });
  const cleanup = await activatePlugin(a.ctx, {
    env: { ...tmp.env, OPENCODE_MCP: '0', OPENCODE_MCP_TOKEN: 'disabled-token' },
  });
  assert.equal(typeof cleanup, 'function');
  assert.equal(getSingleton() ?? null, null);
  await assert.rejects(readFile(tmp.stateFile, 'utf8'));
  await cleanup();
});

test('repo opencode.jsonc does not register opencode-mcp', async () => {
  const jsoncPath = fileURLToPath(new URL('../../../opencode.jsonc', import.meta.url));
  let text;
  try {
    text = await readFile(jsoncPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  assert.equal(/opencode-mcp/i.test(text), false, 'opencode.jsonc must never register opencode-mcp');
});
