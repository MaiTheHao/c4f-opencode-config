import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { waitFor } from './helpers.js';

const PROXY_SCRIPT = fileURLToPath(new URL('../bin/mcp-stdio.js', import.meta.url));

function createMockMcpServer({ token = 'tok-a', sessionId = 'sess-a', label = 'A' } = {}) {
  const records = {
    requests: [],
    initialize: [],
    toolsList: [],
    toolsCall: [],
    delete: [],
    notifications: [],
    authFailures: [],
  };
  let currentSession = sessionId;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    records.requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: raw,
    });

    if (req.method === 'DELETE' && req.url === '/mcp') {
      records.delete.push({ sessionId: req.headers['mcp-session-id'] });
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      records.authFailures.push(req.headers.authorization);
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="mock"' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad json' }));
      return;
    }
    const sendJson = (obj, status = 200, extra = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...extra });
      res.end(JSON.stringify(obj));
    };

    if (msg.method === 'initialize') {
      records.initialize.push({ params: msg.params, headers: req.headers });
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
            serverInfo: { name: `${label}-mock`, version: '1.0.0' },
          },
        },
        200,
        { 'Mcp-Session-Id': currentSession },
      );
      return;
    }
    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
      records.notifications.push({ method: msg.method, headers: req.headers });
      res.writeHead(202);
      res.end();
      return;
    }
    if (req.headers['mcp-session-id'] !== currentSession) {
      sendJson(
        {
          jsonrpc: '2.0',
          id: msg.id ?? null,
          error: { code: -32001, message: 'Invalid or expired Mcp-Session-Id' },
        },
        404,
      );
      return;
    }
    if (msg.method === 'tools/list') {
      records.toolsList.push({ id: msg.id, headers: req.headers });
      sendJson({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [{ name: 'echo', description: 'Echo tool', inputSchema: { type: 'object' } }] },
      });
      return;
    }
    if (msg.method === 'tools/call') {
      records.toolsCall.push({ id: msg.id, params: msg.params, headers: req.headers });
      const progressToken = msg.params?._meta?.progressToken;
      if (progressToken !== undefined) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress: 1, total: 2, message: 'working' },
          })}\n\n`,
        );
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress: 2, total: 2, message: 'done' },
          })}\n\n`,
        );
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ status: 'succeeded' }) }],
              structuredContent: { status: 'succeeded' },
              isError: false,
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      sendJson({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: '{}' }],
          structuredContent: {},
          isError: false,
        },
      });
      return;
    }
    sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  });

  return {
    server,
    records,
    label,
    port: null,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      this.port = server.address().port;
      return this.port;
    },
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
    setSessionId(id) {
      currentSession = id;
    },
  };
}

async function stopServer(srv) {
  if (!srv) return;
  try {
    await srv.close();
  } catch {
    // ignore
  }
}

async function writeProxyState(stateFile, { port, token }) {
  await writeFile(
    stateFile,
    JSON.stringify({
      version: 1,
      pid: process.pid,
      url: `http://127.0.0.1:${port}/mcp`,
      host: '127.0.0.1',
      port,
      token,
      opencodeUrl: 'http://127.0.0.1:1',
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
}

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.OPENCODE_MCP_URL;
  delete env.OPENCODE_MCP_TOKEN;
  return env;
}

function startProxy(t, env) {
  const child = spawn(process.execPath, [PROXY_SCRIPT], {
    env: cleanEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  const waiters = [];
  let buf = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        parsed = { __raw: line, __parseError: String(err) };
      }
      lines.push(parsed);
      for (const w of waiters.slice()) w();
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => {});

  const proxy = {
    child,
    lines,
    get stderr() {
      return stderr;
    },
    send(obj) {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    },
    waitForLine(predicate, timeoutMs = 6000, label = 'line') {
      return new Promise((resolve, reject) => {
        const check = () => {
          const found = lines.find(predicate);
          if (found) {
            cleanup();
            resolve(found);
          }
        };
        const cleanup = () => {
          clearTimeout(timer);
          const i = waiters.indexOf(check);
          if (i >= 0) waiters.splice(i, 1);
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `Timed out waiting for ${label}; lines=${JSON.stringify(lines)} stderr=${stderr}`,
            ),
          );
        }, timeoutMs);
        waiters.push(check);
        check();
      });
    },
    async waitExit(timeoutMs = 3000) {
      if (child.exitCode !== null) return child.exitCode;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`proxy did not exit: ${stderr}`)), timeoutMs);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    },
    async kill() {
      if (child.exitCode !== null) return;
      child.kill('SIGKILL');
      try {
        await proxy.waitExit(1500);
      } catch {
        // ignore
      }
    },
  };

  t.after(async () => {
    await proxy.kill();
  });
  return proxy;
}

test('stdio proxy: initialize, tools/list, SSE tools/call progress forwarding, EOF DELETE', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-proxy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'mcp-server.json');
  const srv = createMockMcpServer({ token: 'tok-a', sessionId: 'sess-a' });
  await srv.listen();
  t.after(() => stopServer(srv));
  await writeProxyState(stateFile, { port: srv.port, token: 'tok-a' });

  const proxy = startProxy(t, {
    OPENCODE_MCP_STATE_FILE: stateFile,
    OPENCODE_SERVICE_STATE_FILE: join(dir, 'service.json'),
    XDG_STATE_HOME: join(dir, 'xdg'),
  });

  proxy.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-harness', version: '1.0' },
    },
  });
  const init = await proxy.waitForLine((m) => m.id === 1, 5000, 'initialize response');
  assert.equal(init.error, undefined);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'A-mock');
  assert.ok(srv.records.initialize.length >= 1);
  assert.equal(srv.records.initialize[0].params.clientInfo.name, 'test-harness');
  assert.equal(srv.records.initialize[0].headers.authorization, 'Bearer tok-a');

  proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await waitFor(
    () => srv.records.notifications.some((n) => n.method === 'notifications/initialized'),
    2000,
    'initialized notification forwarded',
  );

  proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const list = await proxy.waitForLine((m) => m.id === 2, 5000, 'tools/list response');
  assert.equal(list.error, undefined);
  assert.equal(list.result.tools[0].name, 'echo');
  const listRecord = srv.records.toolsList.find((r) => r.id === 2);
  assert.ok(listRecord);
  assert.equal(listRecord.headers['mcp-session-id'], 'sess-a');

  proxy.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'echo', arguments: { x: 1 }, _meta: { progressToken: 'p1' } },
  });
  const progress1 = await proxy.waitForLine(
    (m) => m.method === 'notifications/progress' && m.params?.progressToken === 'p1' && m.params?.progress === 1,
    5000,
    'first progress notification',
  );
  assert.equal(progress1.params.total, 2);
  const progress2 = await proxy.waitForLine(
    (m) => m.method === 'notifications/progress' && m.params?.progressToken === 'p1' && m.params?.progress === 2,
    5000,
    'second progress notification',
  );
  assert.equal(progress2.params.message, 'done');
  const callRes = await proxy.waitForLine((m) => m.id === 3, 5000, 'tools/call response');
  assert.equal(callRes.error, undefined);
  assert.equal(callRes.result.isError, false);
  assert.equal(callRes.result.structuredContent.status, 'succeeded');
  const callRecord = srv.records.toolsCall.find((r) => r.id === 3);
  assert.ok(callRecord);
  assert.equal(callRecord.headers['mcp-session-id'], 'sess-a');
  assert.equal(callRecord.params.name, 'echo');

  // No unexpected parse errors or spurious ids.
  assert.equal(proxy.lines.some((m) => m.__parseError), false);
  assert.deepEqual(
    proxy.lines.filter((m) => m.id !== undefined).map((m) => m.id).sort((a, b) => a - b),
    [1, 2, 3],
  );

  // EOF closes the remote session with DELETE.
  proxy.child.stdin.end();
  await waitFor(
    () => srv.records.delete.some((d) => d.sessionId === 'sess-a'),
    3000,
    'DELETE on stdin EOF',
  );
  await proxy.waitExit(3000);
});

test('stdio proxy: transparent reconnect on daemon restart (new port/token, re-init not emitted)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-proxy-reconnect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'mcp-server.json');
  const srvA = createMockMcpServer({ token: 'tok-a', sessionId: 'sess-a', label: 'A' });
  await srvA.listen();
  t.after(() => stopServer(srvA));
  await writeProxyState(stateFile, { port: srvA.port, token: 'tok-a' });

  const proxy = startProxy(t, {
    OPENCODE_MCP_STATE_FILE: stateFile,
    OPENCODE_SERVICE_STATE_FILE: join(dir, 'service.json'),
    XDG_STATE_HOME: join(dir, 'xdg'),
  });

  const initParams = {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-harness', version: '1.0' },
  };
  proxy.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams });
  await proxy.waitForLine((m) => m.id === 1, 5000, 'initial initialize');

  proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await proxy.waitForLine((m) => m.id === 2, 5000, 'initial tools/list');

  // Simulate daemon restart: old server goes away, new server on new port + token.
  await srvA.close();
  const srvB = createMockMcpServer({ token: 'tok-b', sessionId: 'sess-b', label: 'B' });
  await srvB.listen();
  t.after(() => stopServer(srvB));
  await writeProxyState(stateFile, { port: srvB.port, token: 'tok-b' });

  proxy.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const res3 = await proxy.waitForLine((m) => m.id === 3, 8000, 'reconnected tools/list');
  assert.equal(res3.error, undefined);
  assert.equal(res3.result.tools[0].name, 'echo');

  // Proxy re-read state file, re-initialized with cached params, and did not emit internal re-init.
  assert.equal(srvB.records.initialize.length, 1);
  assert.equal(srvB.records.initialize[0].params.clientInfo.name, 'test-harness');
  assert.equal(srvB.records.initialize[0].params.protocolVersion, '2025-03-26');
  assert.equal(srvB.records.initialize[0].headers.authorization, 'Bearer tok-b');
  assert.ok(
    srvB.records.notifications.some((n) => n.method === 'notifications/initialized'),
    'proxy sent notifications/initialized after transparent re-init',
  );
  const retried = srvB.records.toolsList.find((r) => r.id === 3);
  assert.ok(retried, 'original request retried once on new server');
  assert.equal(retried.headers['mcp-session-id'], 'sess-b');

  assert.deepEqual(
    proxy.lines.filter((m) => m.id !== undefined).map((m) => m.id).sort((a, b) => a - b),
    [1, 2, 3],
    'no internal re-initialize response leaked to stdout',
  );
  assert.equal(proxy.lines.filter((m) => m.id === 3).length, 1, 'only one response for retried id');
});

test('stdio proxy: daemon stopped after handshake returns JSON-RPC error -32001', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-proxy-down-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'mcp-server.json');
  const srv = createMockMcpServer({ token: 'tok-a', sessionId: 'sess-a' });
  await srv.listen();
  const deadPort = srv.port;
  t.after(() => stopServer(srv));
  await writeProxyState(stateFile, { port: deadPort, token: 'tok-a' });

  const proxy = startProxy(t, {
    OPENCODE_MCP_STATE_FILE: stateFile,
    OPENCODE_SERVICE_STATE_FILE: join(dir, 'service.json'),
    XDG_STATE_HOME: join(dir, 'xdg'),
  });
  proxy.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'h', version: '1' } },
  });
  await proxy.waitForLine((m) => m.id === 1, 5000, 'initialize before stop');
  await srv.close();

  proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const err = await proxy.waitForLine((m) => m.id === 2, 6000, 'error response after daemon stop');
  assert.equal(err.error?.code, -32001);
  assert.equal(typeof err.error?.message, 'string');
  assert.ok(err.error.message.length > 0);
});

test('stdio proxy: missing state file returns JSON-RPC error -32001', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-proxy-nostate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const proxy = startProxy(t, {
    OPENCODE_MCP_STATE_FILE: join(dir, 'does-not-exist.json'),
    OPENCODE_SERVICE_STATE_FILE: join(dir, 'service.json'),
    XDG_STATE_HOME: join(dir, 'xdg'),
  });
  proxy.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'h', version: '1' } },
  });
  const err = await proxy.waitForLine((m) => m.id === 1, 5000, 'missing-state error');
  assert.equal(err.error?.code, -32001);
  assert.equal(typeof err.error?.message, 'string');
  assert.ok(err.error.message.length > 0);
});

test('stdio proxy: SIGINT closes remote session with DELETE', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-proxy-sigint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'mcp-server.json');
  const srv = createMockMcpServer({ token: 'tok-a', sessionId: 'sess-a' });
  await srv.listen();
  t.after(() => stopServer(srv));
  await writeProxyState(stateFile, { port: srv.port, token: 'tok-a' });

  const proxy = startProxy(t, {
    OPENCODE_MCP_STATE_FILE: stateFile,
    OPENCODE_SERVICE_STATE_FILE: join(dir, 'service.json'),
    XDG_STATE_HOME: join(dir, 'xdg'),
  });
  proxy.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'h', version: '1' } },
  });
  await proxy.waitForLine((m) => m.id === 1, 5000, 'initialize before SIGINT');

  proxy.child.kill('SIGINT');
  await waitFor(
    () => srv.records.delete.some((d) => d.sessionId === 'sess-a'),
    3000,
    'DELETE on SIGINT',
  );
  await proxy.waitExit(3000);
});
