import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, resolveStateFile, resolveServiceStateFile } from '../src/config.js';
import {
  validateHost,
  validateOrigin,
  validateAuth,
  authChallenge,
} from '../src/security.js';
import {
  writeStateFile,
  readStateFile,
  removeStateFileIfOwned,
  readServiceState,
} from '../src/state-file.js';
import { startHttpServer } from '../src/http-server.js';
import { createMockBridge, httpRaw, makeTempEnv } from './helpers.js';

test('validateHost allows loopback hosts with the bound port only', () => {
  const port = 4097;
  for (const ok of [
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `LOCALHOST:${port}`,
    `LocalHost:${port}`,
    `[::1]:${port}`,
  ]) {
    assert.equal(validateHost(ok, port), true, `expected allow: ${ok}`);
  }
  for (const bad of [
    undefined,
    null,
    '',
    '127.0.0.1',
    `127.0.0.1:${port + 1}`,
    `localhost:${port + 1}`,
    `[::1]:${port + 1}`,
    `evil.example:${port}`,
    `127.0.0.1:${port}.evil.example`,
    `127.0.0.1:${port}@evil.example`,
    `192.168.1.10:${port}`,
    `[::1]`,
    'evil.example',
  ]) {
    assert.equal(validateHost(bad, port), false, `expected reject: ${String(bad)}`);
  }
});

test('validateOrigin allows absent Origin, rejects browser origins unless exactly allowlisted', () => {
  assert.equal(validateOrigin(undefined, []), true);
  assert.equal(validateOrigin('', []), true);
  assert.equal(validateOrigin(null, []), true);
  assert.equal(validateOrigin('http://evil.example', []), false);
  assert.equal(validateOrigin('http://localhost:3000', ['http://localhost:3000']), true);
  assert.equal(validateOrigin('http://localhost:3000', ['http://localhost:3000', 'https://ok.example']), true);
  assert.equal(validateOrigin('http://localhost:3000/', ['http://localhost:3000']), false);
  assert.equal(validateOrigin('http://localhost:3001', ['http://localhost:3000']), false);
  assert.equal(validateOrigin('https://localhost:3000', ['http://localhost:3000']), false);
});

test('validateAuth accepts Bearer token, Bearer servicePassword, and Basic opencode:<password>', () => {
  const token = 'a'.repeat(64);
  const servicePassword = 'service-password-123';
  const opts = { token, servicePassword };
  const basic = `Basic ${Buffer.from(`opencode:${servicePassword}`).toString('base64')}`;

  assert.equal(validateAuth(`Bearer ${token}`, opts), true);
  assert.equal(validateAuth(`Bearer ${servicePassword}`, opts), true);
  assert.equal(validateAuth(basic, opts), true);
  assert.equal(validateAuth(`Bearer ${token}`, { token }), true);
  assert.equal(validateAuth(`bearer ${token}`, opts), true, 'auth scheme is case-insensitive');

  for (const bad of [
    undefined,
    null,
    '',
    'Bearer',
    'Bearer ',
    `Bearer ${'b'.repeat(64)}`,
    `Bearer ${token.slice(0, -1)}`,
    `Bearer ${token}x`,
    `Basic ${Buffer.from('opencode:wrong').toString('base64')}`,
    `Basic ${Buffer.from('wrong:' + servicePassword).toString('base64')}`,
    `Basic ${Buffer.from('opencode:' + servicePassword + 'x').toString('base64')}`,
    `Basic ${Buffer.from('opencode:').toString('base64')}`,
    'Basic !!!!not-base64!!!!',
    'Token abc',
  ]) {
    assert.equal(validateAuth(bad, opts), false, `expected reject: ${String(bad)}`);
  }

  // Never accept Basic auth without a service password configured.
  assert.equal(validateAuth(basic, { token }), false);
  assert.equal(authChallenge(), 'Bearer realm="opencode-mcp", Basic realm="Secure Area"');
});

test('loadConfig resolves env and ctx options per contract', () => {
  const homeState = resolveStateFile({});
  assert.match(homeState, /opencode[/\\]mcp-server\.json$/);
  assert.match(resolveServiceStateFile({}), /opencode[/\\]service\.json$/);
  assert.equal(resolveStateFile({ XDG_STATE_HOME: '/x/state' }), '/x/state/opencode/mcp-server.json');
  assert.equal(
    resolveServiceStateFile({ XDG_STATE_HOME: '/x/state' }),
    '/x/state/opencode/service.json',
  );
  assert.equal(resolveStateFile({ OPENCODE_MCP_STATE_FILE: '/tmp/s.json' }), '/tmp/s.json');
  assert.equal(
    resolveServiceStateFile({ OPENCODE_SERVICE_STATE_FILE: '/tmp/svc.json' }),
    '/tmp/svc.json',
  );

  const defaults = loadConfig(null, {});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.port, 4097);
  assert.equal(defaults.strictPort, false);
  assert.equal(defaults.token.length, 64);
  assert.match(defaults.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(defaults.allowedOrigins, []);
  assert.equal(defaults.defaultWaitSeconds, 45);

  const custom = loadConfig(
    { options: { port: 5555, token: 'ctx-token', allowedOrigins: ['http://ctx'] } },
    {
      OPENCODE_MCP: '0',
      OPENCODE_MCP_PORT: '1234',
      OPENCODE_MCP_STRICT_PORT: '1',
      OPENCODE_MCP_TOKEN: 'env-token',
      OPENCODE_MCP_ALLOWED_ORIGINS: ' http://a.example , ,http://b.example ',
      OPENCODE_MCP_STATE_FILE: '/tmp/state.json',
      OPENCODE_SERVICE_STATE_FILE: '/tmp/service.json',
      OPENCODE_MCP_DEFAULT_WAIT_SECONDS: '999',
    },
  );
  assert.equal(custom.enabled, false);
  assert.equal(custom.strictPort, true);
  assert.equal(custom.port, 5555, 'ctx options override env port');
  assert.equal(custom.token, 'ctx-token', 'ctx options override env token');
  assert.deepEqual(custom.allowedOrigins, ['http://ctx']);
  assert.equal(custom.stateFile, '/tmp/state.json');
  assert.equal(custom.serviceStateFile, '/tmp/service.json');
  assert.equal(custom.defaultWaitSeconds, 300, 'clamped to max 300');

  const envOnly = loadConfig(null, {
    OPENCODE_MCP_PORT: '4321',
    OPENCODE_MCP_TOKEN: 'env-token',
    OPENCODE_MCP_ALLOWED_ORIGINS: ' http://a.example , ,http://b.example ',
    OPENCODE_MCP_DEFAULT_WAIT_SECONDS: '-5',
  });
  assert.equal(envOnly.port, 4321);
  assert.equal(envOnly.token, 'env-token');
  assert.deepEqual(envOnly.allowedOrigins, ['http://a.example', 'http://b.example']);
  assert.equal(envOnly.defaultWaitSeconds, 0, 'clamped to min 0');

  assert.equal(loadConfig(null, { OPENCODE_MCP_PORT: 'not-a-port' }).port, 4097);
  assert.equal(loadConfig(null, { OPENCODE_MCP_PORT: '-1' }).port, 4097);
  assert.equal(loadConfig(null, { OPENCODE_MCP_PORT: '0' }).port, 0);
  assert.equal(loadConfig({ options: { enabled: false } }, {}).enabled, false);
});

test('state file is written atomically with 0600 permissions and removed only by owning pid', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'nested', 'mcp-server.json');
  const data = { version: 1, pid: process.pid, url: 'http://127.0.0.1:4097/mcp', token: 't' };

  await writeStateFile(filePath, data);
  const st = await stat(filePath);
  assert.equal(st.mode & 0o777, 0o600, 'state file must be mode 0600');
  assert.deepEqual(await readStateFile(filePath), data);

  const parentStat = await stat(join(dir, 'nested'));
  assert.equal(parentStat.mode & 0o777, 0o700, 'state dir created 0700');

  // Overwrite atomically and keep 0600, no temp files left behind.
  const updated = { ...data, token: 't2' };
  await writeStateFile(filePath, updated);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  assert.deepEqual(await readStateFile(filePath), updated);
  const files = await readdir(join(dir, 'nested'));
  assert.deepEqual(files, ['mcp-server.json']);

  assert.equal(await removeStateFileIfOwned(filePath, process.pid + 1), false);
  assert.deepEqual(await readStateFile(filePath), updated);
  assert.equal(await removeStateFileIfOwned(filePath, process.pid), true);
  assert.equal(await readStateFile(filePath), null);
  assert.equal(await removeStateFileIfOwned(filePath, process.pid), false, 'missing file is safe');

  // Corrupt / missing reads never throw.
  await writeFile(join(dir, 'bad.json'), '{not json');
  assert.equal(await readStateFile(join(dir, 'bad.json')), null);
  assert.equal(await readStateFile(join(dir, 'missing.json')), null);

  await mkdir(join(dir, 'svc'), { recursive: true });
  const servicePath = join(dir, 'svc', 'service.json');
  await writeFile(servicePath, JSON.stringify({ url: 'http://127.0.0.1:1', password: 'p' }));
  assert.deepEqual(await readServiceState(servicePath), { url: 'http://127.0.0.1:1', password: 'p' });
  assert.equal(await readServiceState(join(dir, 'svc', 'missing.json')), null);
  await writeFile(servicePath, 'oops');
  assert.equal(await readServiceState(servicePath), null);
});

test('HTTP server enforces Host/Origin 403 and auth 401, health leaks no secrets', async (t) => {
  const tmp = await makeTempEnv();
  const { bridge } = createMockBridge();
  const token = 'http-test-token';
  const config = loadConfig(null, {
    ...tmp.env,
    OPENCODE_MCP_TOKEN: token,
    OPENCODE_MCP_ALLOWED_ORIGINS: 'http://allowed.example',
  });
  const server = await startHttpServer({ config, bridge });
  t.after(async () => {
    await server.close();
    await tmp.cleanup();
  });
  const port = server.port;
  assert.ok(port > 0);

  // /health works after Host/Origin checks, without auth, and leaks no secrets.
  const health = await httpRaw({ port, path: '/health', headers: { host: `127.0.0.1:${port}` } });
  assert.equal(health.status, 200);
  const healthBody = JSON.parse(health.body);
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.pid, process.pid);
  assert.equal(healthBody.version, '1.0.0');
  assert.equal(health.body.includes(token), false);
  assert.equal(health.body.includes('svc-pass'), false);
  assert.equal(health.body.includes('password'), false);

  // Host allowlist variants.
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `LOCALHOST:${port}`]) {
    const r = await httpRaw({ port, path: '/health', headers: { host } });
    assert.equal(r.status, 200, `health should allow Host ${host}`);
  }

  // Bad Host -> 403 (even for /health).
  const badHost = await httpRaw({ port, path: '/health', headers: { host: `evil.example:${port}` } });
  assert.equal(badHost.status, 403);
  const missingPort = await httpRaw({ port, path: '/health', headers: { host: '127.0.0.1' } });
  assert.equal(missingPort.status, 403);

  // Origin: absent allowed, disallowed 403, exact allowlisted 200.
  const badOrigin = await httpRaw({
    port,
    path: '/health',
    headers: { host: `127.0.0.1:${port}`, origin: 'http://evil.example' },
  });
  assert.equal(badOrigin.status, 403);
  const goodOrigin = await httpRaw({
    port,
    path: '/health',
    headers: { host: `127.0.0.1:${port}`, origin: 'http://allowed.example' },
  });
  assert.equal(goodOrigin.status, 200);

  const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const mcpHeaders = (extra = {}) => ({
    host: `127.0.0.1:${port}`,
    'content-type': 'application/json',
    accept: 'application/json',
    ...extra,
  });

  // Missing auth -> 401 + WWW-Authenticate challenge.
  const noAuth = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders(),
    body: pingBody,
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers['www-authenticate'], authChallenge());

  // Bad auth -> 401.
  const badAuth = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders({ authorization: 'Bearer wrong-token' }),
    body: pingBody,
  });
  assert.equal(badAuth.status, 401);
  assert.equal(badAuth.headers['www-authenticate'], authChallenge());

  // Bad Host/Origin beat auth (403).
  const badHostMcp = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders({ host: `evil.example:${port}`, authorization: `Bearer ${token}` }),
    body: pingBody,
  });
  assert.equal(badHostMcp.status, 403);
  const badOriginMcp = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders({ origin: 'http://evil.example', authorization: `Bearer ${token}` }),
    body: pingBody,
  });
  assert.equal(badOriginMcp.status, 403);

  // Valid Bearer token -> 200 ping.
  const bearer = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders({ authorization: `Bearer ${token}` }),
    body: pingBody,
  });
  assert.equal(bearer.status, 200);
  assert.deepEqual(JSON.parse(bearer.body), { jsonrpc: '2.0', id: 1, result: {} });

  // Valid Bearer service password -> 200.
  const bearerSvc = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders({ authorization: 'Bearer svc-pass' }),
    body: pingBody,
  });
  assert.equal(bearerSvc.status, 200);

  // Valid Basic opencode:<servicePassword> -> 200.
  const basic = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders({
      authorization: `Basic ${Buffer.from('opencode:svc-pass').toString('base64')}`,
    }),
    body: pingBody,
  });
  assert.equal(basic.status, 200);

  // Bad Basic password -> 401.
  const badBasic = await httpRaw({
    port,
    method: 'POST',
    path: '/mcp',
    headers: mcpHeaders({
      authorization: `Basic ${Buffer.from('opencode:wrong').toString('base64')}`,
    }),
    body: pingBody,
  });
  assert.equal(badBasic.status, 401);

  // Other paths -> 404.
  const notFound = await httpRaw({ port, path: '/nope', headers: { host: `127.0.0.1:${port}` } });
  assert.equal(notFound.status, 404);
});
