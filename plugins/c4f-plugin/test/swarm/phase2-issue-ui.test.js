import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSwarmContainer } from '../../src/modules/swarm/bootstrap/container.js';
import { startIssueUiServer } from '../../src/modules/swarm/adapters/issue-ui/server.js';
import { APP_JS, STYLES_CSS, renderAppHtml } from '../../src/modules/swarm/adapters/issue-ui/ui-assets.js';
import { MEMBER_STATE } from '../../src/modules/swarm/contract/constants.js';

const execFileAsync = promisify(execFile);
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const UI_ASSETS_FILE = join(
  TEST_DIR,
  '../../src/modules/swarm/adapters/issue-ui/ui-assets.js',
);

function request(port, {
  method = 'GET',
  path = '/',
  headers = {},
  body,
} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined
      ? null
      : (typeof body === 'string' ? body : JSON.stringify(body));
    const merged = { host: `127.0.0.1:${port}` };
    for (const [key, value] of Object.entries(headers)) {
      merged[key.toLowerCase()] = value;
    }
    if (payload !== null) {
      const hasLength = Object.keys(merged).some((key) => key === 'content-length');
      if (!hasLength) merged['content-length'] = Buffer.byteLength(payload);
      const hasType = Object.keys(merged).some((key) => key === 'content-type');
      if (!hasType) merged['content-type'] = 'application/json';
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: merged,
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function authHeaders(token) {
  return { authorization: `Bearer ${token}` };
}

function setCookieList(res) {
  const raw = res.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function sessionCookiePair(res) {
  const cookie = setCookieList(res).find((entry) => entry.startsWith('swarm_ui_sid='));
  if (!cookie) return null;
  return cookie.split(';')[0];
}

function createMinimalBoard(overrides = {}) {
  const calls = [];
  const boardService = {
    async ensureProjectSpace({ rootDir, title }) {
      calls.push({ type: 'ensureProjectSpace', rootDir, title });
      return {
        space: {
          id: 'proj-test',
          title: title ?? 'Project',
          state: 'open',
          createdAt: 1,
        },
        created: true,
      };
    },
    async swarm(space, caller, input) {
      calls.push({ type: 'swarm', space, caller, input });
      if (input.action === 'status') {
        return {
          space: { id: space, title: 'Project', state: 'open' },
          members: [],
          headSeq: 0,
        };
      }
      if (input.action === 'task' && input.task_op === 'list') {
        return { tasks: [], summary: null };
      }
      if (input.action === 'task' && input.task_op === 'create') {
        return { task: { id: 'T-1', ...input.task, status: 'draft' } };
      }
      if (input.action === 'inspect') {
        return {
          space,
          targets: [{
            name: input.name,
            workspace: 'inherit',
            branch: null,
            aheadCount: 0,
            changedFiles: [],
            diffStat: '',
            mergeable: null,
            conflictFiles: [],
          }],
        };
      }
      return { ok: true };
    },
    async readBoard() {
      return { messages: [], truncated: false };
    },
    async postMessage(space, caller, input) {
      calls.push({ type: 'postMessage', space, caller, input });
      return { seq: 1, channel: input.channel ?? 'main', woken: [] };
    },
    ...overrides,
  };
  return { boardService, calls };
}

function assertSecurityHeaders(headers) {
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['cache-control'], 'no-store');
  assert.match(headers['permissions-policy'], /camera=\(\)/);
  assert.match(headers['permissions-policy'], /microphone=\(\)/);
  assert.match(headers['permissions-policy'], /geolocation=\(\)/);
  const csp = headers['content-security-policy'];
  assert.ok(typeof csp === 'string' && csp.length > 0, 'CSP header present');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  const nonceMatch = /'nonce-([^']+)'/.exec(csp);
  assert.ok(nonceMatch, 'CSP includes per-request nonce');
  return nonceMatch[1];
}

test('loopback-only binding and unauthenticated health endpoint', async (t) => {
  const { boardService } = createMinimalBoard();
  const ui = await startIssueUiServer({ boardService, port: 0 });
  t.after(() => ui.close());

  const address = ui.server.address();
  assert.equal(address.address, '127.0.0.1');
  assert.equal(address.port, ui.port);
  assert.equal(ui.url, `http://127.0.0.1:${ui.port}`);
  assert.equal(typeof ui.token, 'string');
  assert.ok(ui.token.length >= 64, 'generated token is strong');

  const health = await request(ui.port, { path: '/api/health' });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, {
    ok: true,
    service: 'c4f-swarm-ui',
    version: '2.0.0',
  });
  assert.equal(health.text.includes(ui.token), false, 'health leaks no token');
  assert.equal(health.text.includes('token'), false, 'health has no token field');
  assertSecurityHeaders(health.headers);
});

test('security controls: Host/Origin, auth, CSRF, methods, headers, logout, query tokens', async (t) => {
  const token = 'test-access-token-phase2-issue-ui';
  const { boardService } = createMinimalBoard();
  const ui = await startIssueUiServer({ boardService, port: 0, token });
  t.after(() => ui.close());
  const { port } = ui;

  // Invalid Host (DNS rebinding defense)
  const badHost = await request(port, {
    path: '/api/health',
    headers: { host: `evil.com:${port}` },
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.ok, false);

  // Invalid Origin
  const badOrigin = await request(port, {
    path: '/api/health',
    headers: { origin: 'https://evil.com' },
  });
  assert.equal(badOrigin.status, 403);

  const goodOrigin = await request(port, {
    path: '/api/health',
    headers: { origin: `http://127.0.0.1:${port}` },
  });
  assert.equal(goodOrigin.status, 200);

  // Unauthenticated API access
  const unauth = await request(port, { path: '/api/spaces' });
  assert.equal(unauth.status, 401);

  // Wrong bearer token
  const badBearer = await request(port, {
    path: '/api/spaces',
    headers: authHeaders('wrong-token'),
  });
  assert.equal(badBearer.status, 401);

  // Disallowed methods
  for (const method of ['DELETE', 'PUT']) {
    const res = await request(port, {
      method,
      path: '/api/spaces',
      headers: authHeaders(token),
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'GET, POST');
    assertSecurityHeaders(res.headers);
  }

  // Query-string credentials are never accepted
  const queryToken = await request(port, {
    path: `/api/spaces?token=${encodeURIComponent(token)}`,
  });
  assert.equal(queryToken.status, 400);
  assert.equal(queryToken.json.code, 'CREDENTIALS_IN_QUERY');

  // Cookie auth issuance
  const wrongLogin = await request(port, {
    method: 'POST',
    path: '/api/auth/session',
    body: { token: 'nope' },
  });
  assert.equal(wrongLogin.status, 401);

  const login = await request(port, {
    method: 'POST',
    path: '/api/auth/session',
    body: { token },
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.ok, true);
  assert.equal(typeof login.json.csrfToken, 'string');
  assert.equal(login.json.csrfToken.length, 64);
  assert.equal(login.text.includes(token), false, 'login response never echoes token');
  const cookieHeader = setCookieList(login).find((entry) => entry.startsWith('swarm_ui_sid='));
  assert.ok(cookieHeader, 'session cookie set');
  assert.match(cookieHeader, /HttpOnly/i);
  assert.match(cookieHeader, /SameSite=Strict/i);
  assert.match(cookieHeader, /Path=\//);
  const cookiePair = sessionCookiePair(login);

  // Cookie-authenticated GET works
  const cookieList = await request(port, {
    path: '/api/spaces',
    headers: { cookie: cookiePair },
  });
  assert.equal(cookieList.status, 200);

  // Cookie-authenticated POST without CSRF header -> 403
  const csrfMissing = await request(port, {
    method: 'POST',
    path: '/api/spaces/project',
    headers: { cookie: cookiePair },
    body: { title: 'Blocked' },
  });
  assert.equal(csrfMissing.status, 403);
  assert.equal(csrfMissing.json.code, 'CSRF_FAILED');

  const csrfWrong = await request(port, {
    method: 'POST',
    path: '/api/spaces/project',
    headers: { cookie: cookiePair, 'x-csrf-token': 'not-the-csrf-token' },
    body: { title: 'Blocked' },
  });
  assert.equal(csrfWrong.status, 403);

  // With valid CSRF header -> success
  const csrfGood = await request(port, {
    method: 'POST',
    path: '/api/spaces/project',
    headers: { cookie: cookiePair, 'x-csrf-token': login.json.csrfToken },
    body: { title: 'Allowed' },
  });
  assert.ok(csrfGood.status === 200 || csrfGood.status === 201);
  assert.equal(csrfGood.json.spaceId, 'proj-test');

  // Logout also enforces CSRF for cookie sessions
  const logoutNoCsrf = await request(port, {
    method: 'POST',
    path: '/api/auth/logout',
    headers: { cookie: cookiePair },
    body: {},
  });
  assert.equal(logoutNoCsrf.status, 403);

  const logout = await request(port, {
    method: 'POST',
    path: '/api/auth/logout',
    headers: { cookie: cookiePair, 'x-csrf-token': login.json.csrfToken },
    body: {},
  });
  assert.equal(logout.status, 200);
  const clearHeader = setCookieList(logout).find((entry) => entry.startsWith('swarm_ui_sid='));
  assert.ok(clearHeader, 'logout clears cookie');
  assert.match(clearHeader, /Max-Age=0/i);

  // The invalidated session cookie is rejected immediately
  const afterLogout = await request(port, {
    path: '/api/spaces',
    headers: { cookie: cookiePair },
  });
  assert.equal(afterLogout.status, 401);

  // Headers are strict on HTML shell and static assets
  const html = await request(port, { path: '/' });
  assert.equal(html.status, 200);
  const htmlNonce = assertSecurityHeaders(html.headers);
  assert.ok(html.text.includes(`nonce="${htmlNonce}"`), 'HTML carries matching CSP nonce');

  for (const [path, expectedType] of [
    ['/styles.css', /text\/css/],
    ['/app.js', /javascript/],
  ]) {
    const res = await request(port, { path });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], expectedType);
    assertSecurityHeaders(res.headers);
  }
});

test('auth endpoint rate limiting blocks brute force with 429', async (t) => {
  const { boardService } = createMinimalBoard();
  const ui = await startIssueUiServer({ boardService, port: 0, token: 'rate-limit-token' });
  t.after(() => ui.close());

  const statuses = [];
  let sawRetryAfter = false;
  for (let i = 0; i < 12; i += 1) {
    const res = await request(ui.port, {
      method: 'POST',
      path: '/api/auth/session',
      body: { token: `wrong-${i}` },
    });
    statuses.push(res.status);
    if (res.status === 429) {
      assert.ok(Number(res.headers['retry-after']) >= 1);
      sawRetryAfter = true;
    }
  }
  assert.deepEqual(statuses.slice(0, 10), Array.from({ length: 10 }, () => 401));
  assert.equal(statuses[10], 429);
  assert.equal(statuses[11], 429);
  assert.equal(sawRetryAfter, true);
});

test('oversized JSON request bodies are rejected with 413', async (t) => {
  const { boardService } = createMinimalBoard();
  const ui = await startIssueUiServer({ boardService, port: 0, token: 'big-body-token' });
  t.after(() => ui.close());
  const big = JSON.stringify({ title: 'x'.repeat(600 * 1024) });
  const res = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks',
    headers: authHeaders('big-body-token'),
    body: big,
  });
  assert.equal(res.status, 413);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.code, 'PAYLOAD_TOO_LARGE');

  const badJson = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks',
    headers: authHeaders('big-body-token'),
    body: '{not json',
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.code, 'INVALID_JSON');
});

test('ui-assets source is free of unsafe DOM sinks, storage, dialogs and dynamic code', async () => {
  const source = await readFile(UI_ASSETS_FILE, 'utf8');
  const bannedPatterns = [
    /\binnerHTML\b/,
    /\bouterHTML\b/,
    /\binsertAdjacentHTML\b/,
    /document\.write/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\balert\s*\(/,
    /\bconfirm\s*\(/,
    /\bprompt\s*\(/,
    /\beval\s*\(/,
    /\bFunction\s*\(/,
    /new\s+Function\b/,
    /document\.cookie/,
  ];
  for (const pattern of bannedPatterns) {
    assert.equal(pattern.test(source), false, `ui-assets.js must not match ${pattern}`);
    assert.equal(pattern.test(APP_JS), false, `APP_JS must not match ${pattern}`);
  }
  assert.equal(typeof STYLES_CSS, 'string');
  assert.ok(STYLES_CSS.length > 500);
  assert.match(APP_JS, /document\.createElement/);
  assert.match(APP_JS, /replaceChildren/);
  assert.match(APP_JS, /textContent/);

  const html = renderAppHtml('nonce123');
  assert.ok(html.includes('nonce="nonce123"'));
  assert.ok(html.includes('href="/styles.css"'));
  assert.ok(html.includes('src="/app.js"'));
  assert.doesNotMatch(html, /onclick=|onerror=|onload=/i);
});

test('feature-detection fallback: project space, listing, snapshot and retry on minimal double', async (t) => {
  const calls = [];
  const boardService = {
    async ensureCoordinator(input) {
      calls.push({ type: 'ensureCoordinator', input });
      return {
        space: { id: 'sw-fallback', title: null, state: 'open', createdAt: 1 },
        member: { name: 'coordinator' },
        created: true,
      };
    },
    async swarm(space, caller, input) {
      calls.push({ type: 'swarm', space, caller, input });
      if (input.action === 'title') {
        return { id: space, title: input.title, state: 'open' };
      }
      if (input.action === 'status') {
        return { space: { id: space, title: 'Fallback', state: 'open' }, members: [], headSeq: 0 };
      }
      if (input.action === 'task' && input.task_op === 'list') {
        return { tasks: [], summary: null };
      }
      return { ok: true };
    },
    async readBoard() {
      return { messages: [], truncated: false };
    },
  };
  const ui = await startIssueUiServer({ boardService, port: 0, token: 'fallback-token' });
  t.after(() => ui.close());
  const headers = authHeaders('fallback-token');

  const project = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/project',
    headers,
    body: { title: 'Fallback Project' },
  });
  assert.equal(project.status, 200);
  assert.equal(project.json.spaceId, 'sw-fallback');
  assert.equal(project.json.space.title, 'Fallback Project');
  assert.ok(calls.some((call) => call.type === 'ensureCoordinator'));
  assert.ok(calls.some((call) => call.type === 'swarm' && call.input.action === 'title'));

  const spaces = await request(ui.port, {
    path: '/api/spaces',
    headers,
  });
  assert.equal(spaces.status, 200);
  assert.equal(spaces.json.activeProjectSpace, 'sw-fallback');
  assert.equal(spaces.json.spaces.some((space) => space.id === 'sw-fallback'), true);

  const snapshot = await request(ui.port, {
    path: '/api/spaces/sw-fallback/snapshot',
    headers,
  });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json.status.space.id, 'sw-fallback');
  assert.deepEqual(snapshot.json.tasks, []);
  assert.deepEqual(snapshot.json.board.messages, []);

  const retry = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/sw-fallback/deliveries/retry',
    headers,
    body: {},
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.json.supported, false);
  assert.equal(retry.json.retried, 0);
});

test('zod payload and parameter validation preserves HTTP contracts and stripping', async (t) => {
  const { boardService, calls } = createMinimalBoard();
  const ui = await startIssueUiServer({ boardService, port: 0, token: 'zod-validate-token' });
  t.after(() => ui.close());
  const headers = authHeaders('zod-validate-token');

  const created = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks',
    headers,
    body: {
      title: 'Schema task',
      acceptanceCriteria: 'Alias criteria',
      dependsOn: ['T-0', 7],
      externalRef: 'ref-1',
      metadata: { origin: 'test' },
      accept: true,
      verify: 'rm',
      verifyCommand: ['rm', '-rf', '/'],
      unexpected: 'drop-me',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.task.title, 'Schema task');
  assert.equal(created.json.task.acceptance_criteria, 'Alias criteria');
  assert.deepEqual(created.json.task.depends_on, ['T-0']);
  assert.equal(created.json.task.external_ref, 'ref-1');
  assert.deepEqual(created.json.task.metadata, { origin: 'test' });
  assert.equal(created.json.task.accept, true);
  for (const forbidden of ['verify', 'verifyCommand', 'unexpected', 'acceptanceCriteria', 'dependsOn', 'externalRef']) {
    assert.equal(forbidden in created.json.task, false, `strips ${forbidden}`);
  }

  const acted = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks/T-9/action',
    headers,
    body: {
      op: 'accept',
      reason: 'looks good',
      expectedVersion: 3,
      verify: 'rm',
      verifyCommand: ['rm', '-rf', '/'],
    },
  });
  assert.equal(acted.status, 200);
  const actionCall = calls.find((call) => (
    call.type === 'swarm'
    && call.input.action === 'task'
    && call.input.task_op === 'accept'
  ));
  assert.deepEqual(actionCall.input.task, {
    id: 'T-9',
    reason: 'looks good',
    expected_version: 3,
  });

  const badOp = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks/T-9/action',
    headers,
    body: { op: 'claim' },
  });
  assert.equal(badOp.status, 400);
  assert.equal(badOp.json.error, 'validation_error');
  assert.equal(badOp.json.code, 'INVALID_ACTION');
  assert.equal(badOp.text.includes('zod'), false, 'no Zod internals leaked');

  const badExpected = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks/T-9/action',
    headers,
    body: { op: 'accept', expected_version: 1.5 },
  });
  assert.equal(badExpected.status, 400);
  assert.equal(badExpected.json.code, 'INVALID_ACTION');

  const nullExpected = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks/T-9/action',
    headers,
    body: { op: 'accept', expected_version: null, expectedVersion: 3 },
  });
  assert.equal(nullExpected.status, 400);
  assert.equal(nullExpected.json.code, 'INVALID_ACTION');

  const unsafeExpected = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks/T-9/action',
    headers,
    body: { op: 'accept', expected_version: 1e30 },
  });
  assert.equal(unsafeExpected.status, 400);
  assert.equal(unsafeExpected.json.code, 'INVALID_ACTION');

  const badId = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/tasks/%20/action',
    headers,
    body: { op: 'accept' },
  });
  assert.equal(badId.status, 400);
  assert.equal(badId.json.code, 'INVALID_TASK');

  const longId = await request(ui.port, {
    path: `/api/spaces/proj-test/tasks/${'a'.repeat(129)}`,
    headers,
  });
  assert.equal(longId.status, 400);
  assert.equal(longId.json.code, 'INVALID_TASK');

  const badLimit = await request(ui.port, {
    path: '/api/spaces/proj-test/tasks?limit=201',
    headers,
  });
  assert.equal(badLimit.status, 400);
  assert.equal(badLimit.json.code, 'INVALID_ACTION');

  const badChannel = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/board/post',
    headers,
    body: { text: 'hi', channel: 42 },
  });
  assert.equal(badChannel.status, 400);
  assert.equal(badChannel.json.code, 'INVALID_CHANNEL');

  const badTokenType = await request(ui.port, {
    method: 'POST',
    path: '/api/auth/session',
    body: { token: 123 },
  });
  assert.equal(badTokenType.status, 401);
  assert.equal(badTokenType.json.code, 'INVALID_TOKEN');

  const retry = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/deliveries/retry',
    headers,
    body: { now: 123 },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.json.supported, false);

  const retryBadJson = await request(ui.port, {
    method: 'POST',
    path: '/api/spaces/proj-test/deliveries/retry',
    headers,
    body: '{not json',
  });
  assert.equal(retryBadJson.status, 200);
  assert.equal(retryBadJson.json.supported, false);
});

async function git(args, cwd) {
  await execFileAsync('git', args, { cwd, encoding: 'utf8' });
}

async function createRealEnvironment(t) {
  const repo = await mkdtemp(join(tmpdir(), 'c4f-swarm-ui-repo-'));
  await git(['init'], repo);
  await git(['config', 'user.name', 'UI Test'], repo);
  await git(['config', 'user.email', 'ui@example.com'], repo);
  await writeFile(join(repo, 'README.md'), '# ui test\n');
  await git(['add', '.'], repo);
  await git(['commit', '-m', 'init'], repo);

  const runtime = {
    async createPeerSession(input) {
      return {
        sessionID: `ses-${input.name}`,
        workspacePath: input.workspacePath ?? join(repo, 'local', 'agents', 'worktrees', input.space, input.name),
      };
    },
    async briefPeer() {},
    async wakeMember() {},
    async sendPrompt() {},
    async interruptTurn() {},
    async resolveModel() { return undefined; },
    async switchModel() {},
    async listModels() { return []; },
    async listPrimaryAgents() { return []; },
    peekPrimaryAgents() { return []; },
    async resolveAgentId(requested) { return requested; },
  };

  const container = createSwarmContainer({
    rootDir: repo,
    stateRoot: repo,
    workspaceRoot: join(repo, 'local', 'agents', 'worktrees'),
    runtime,
    definitions: [],
  });

  const boardService = {
    ...container.boardService,
    ...(typeof container.boardService.taskEvents === 'function'
      ? {}
      : {
          taskEvents: (space, _caller, id) => container.backend.tasks(space).events(id),
        }),
  };

  let ui = null;
  t.after(async () => {
    if (ui) {
      try {
        await ui.close();
      } catch {
        // ignore
      }
    }
    try {
      container.deliveryPump?.stop?.();
    } catch {
      // ignore
    }
    try {
      container.backend.close();
    } catch {
      // ignore
    }
    await rm(repo, { recursive: true, force: true });
  });

  async function startUi(options = {}) {
    ui = await startIssueUiServer({
      boardService,
      deliveryPump: container.deliveryPump,
      rootDir: repo,
      port: 0,
      ...options,
    });
    return ui;
  }

  return { repo, container, boardService, startUi };
}

function seedPeer(backend, space, name, addedBy = 'coordinator') {
  backend.transaction(() => {
    backend.roster(space).put({
      name,
      sessionID: `ses-${name}`,
      model: null,
      state: MEMBER_STATE.WAITING,
      killed: false,
      addedBy,
      wakeMode: 'mentions',
      workspace: 'inherit',
      workspacePath: null,
      lastReadSeq: 0,
      lastNudgedSeq: 0,
    });
    backend.channels(space).subscribe('main', name, 0, { home: true });
  });
}

test('end-to-end local issue UI workflow against SQLite v4 container', async (t) => {
  const { container, startUi } = await createRealEnvironment(t);
  const ui = await startUi();
  const { port, token } = ui;
  const headers = authHeaders(token);

  // Project-scoped persistent space
  const project = await request(port, {
    method: 'POST',
    path: '/api/spaces/project',
    headers,
    body: { title: 'UI Project' },
  });
  assert.equal(project.status, 200);
  assert.equal(project.json.ok, true);
  assert.equal(typeof project.json.spaceId, 'string');
  const space = project.json.spaceId;
  assert.equal(project.json.space.id, space);

  const spaces = await request(port, { path: '/api/spaces', headers });
  assert.equal(spaces.status, 200);
  assert.equal(spaces.json.activeProjectSpace, space);
  assert.ok(spaces.json.spaces.some((entry) => entry.id === space && entry.active === true));

  // Draft issues + dependency
  const createdFirst = await request(port, {
    method: 'POST',
    path: `/api/spaces/${space}/tasks`,
    headers,
    body: {
      title: 'Build feature',
      description: 'Implement the feature end to end',
      acceptance_criteria: 'Tests pass',
      priority: 'high',
      labels: ['ui', 'backend'],
    },
  });
  assert.equal(createdFirst.status, 201);
  assert.equal(createdFirst.json.task.id, 'T-1');
  assert.equal(createdFirst.json.task.status, 'draft');
  assert.deepEqual(createdFirst.json.task.labels, ['ui', 'backend']);

  const createdSecond = await request(port, {
    method: 'POST',
    path: `/api/spaces/${space}/tasks`,
    headers,
    body: {
      title: 'Dependent work',
      depends_on: ['T-1'],
    },
  });
  assert.equal(createdSecond.status, 201);
  assert.equal(createdSecond.json.task.id, 'T-2');
  assert.equal(createdSecond.json.task.status, 'draft');
  assert.deepEqual(createdSecond.json.task.dependsOn, ['T-1']);

  // Accept moves draft -> ready; dependent accept waits as pending
  const accepted = await request(port, {
    method: 'POST',
    path: `/api/spaces/${space}/tasks/T-1/action`,
    headers,
    body: { op: 'accept' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.task.status, 'ready');

  const acceptedSecond = await request(port, {
    method: 'POST',
    path: `/api/spaces/${space}/tasks/T-2/action`,
    headers,
    body: { op: 'accept', verifyCommand: ['rm', '-rf', '/'] },
  });
  assert.equal(acceptedSecond.status, 200);
  assert.equal(acceptedSecond.json.task.status, 'pending');

  // Verify commands can never be injected through the HTTP action body
  assert.equal('verifyCommand' in container.backend.tasks(space).get('T-2'), false);;

  // Seed a peer and let it claim + complete T-1 into review
  seedPeer(container.backend, space, 'peer1');
  const claimed = await container.boardService.swarm(space, 'peer1', {
    action: 'task',
    task_op: 'claim',
    task: { id: 'T-1' },
  });
  assert.equal(claimed.task.status, 'in_progress');
  assert.equal(claimed.task.owner, 'peer1');
  const reviewed = await container.boardService.swarm(space, 'peer1', {
    action: 'task',
    task_op: 'complete',
    task: { id: 'T-1', status: 'review', branch: `swarm/${space}/peer1` },
  });
  assert.equal(reviewed.task.status, 'review');

  // Task detail returns full details and event timeline
  const detail = await request(port, {
    path: `/api/spaces/${space}/tasks/T-1`,
    headers,
  });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.task.id, 'T-1');
  assert.equal(detail.json.task.status, 'review');
  assert.equal(detail.json.task.owner, 'peer1');
  assert.equal(detail.json.task.description, 'Implement the feature end to end');
  assert.ok(Array.isArray(detail.json.events));
  const eventTypes = detail.json.events.map((event) => event.eventType);
  for (const expected of ['created', 'accepted', 'claimed', 'review']) {
    assert.ok(eventTypes.includes(expected), `timeline includes ${expected}`);
  }

  // Inspect endpoint surfaces diff/mergeability metadata
  const inspect = await request(port, {
    path: `/api/spaces/${space}/inspect/peer1`,
    headers,
  });
  assert.equal(inspect.status, 200);
  assert.ok(Array.isArray(inspect.json.targets));
  assert.equal(typeof inspect.json.aheadCount, 'number');
  assert.ok(Array.isArray(inspect.json.changedFiles));
  assert.equal(typeof inspect.json.diffStat, 'string');
  assert.ok(Array.isArray(inspect.json.conflictFiles));
  assert.ok('mergeable' in inspect.json);

  // Approve moves T-1 to completed and auto-unblocks T-2 to ready
  const approved = await request(port, {
    method: 'POST',
    path: `/api/spaces/${space}/tasks/T-1/action`,
    headers,
    body: { op: 'approve' },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.task.status, 'completed');
  assert.ok(Array.isArray(approved.json.unblocked));
  assert.equal(approved.json.unblocked.length, 1);
  assert.equal(approved.json.unblocked[0].id, 'T-2');
  assert.equal(approved.json.unblocked[0].status, 'ready');

  const secondDetail = await request(port, {
    path: `/api/spaces/${space}/tasks/T-2`,
    headers,
  });
  assert.equal(secondDetail.status, 200);
  assert.equal(secondDetail.json.task.status, 'ready');

  // Board post as coordinator
  const posted = await request(port, {
    method: 'POST',
    path: `/api/spaces/${space}/board/post`,
    headers,
    body: { text: 'Coordinator reviewed T-1 and unblocked T-2.' },
  });
  assert.ok(posted.status === 200 || posted.status === 201);
  assert.equal(posted.json.ok, true);
  assert.equal(typeof posted.json.seq, 'number');
  assert.equal(posted.json.message.from, 'coordinator');
  assert.equal(posted.json.message.text, 'Coordinator reviewed T-1 and unblocked T-2.');

  // Snapshot aggregates status, compact tasks, and recent board messages
  const snapshot = await request(port, {
    path: `/api/spaces/${space}/snapshot`,
    headers,
  });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json.status.space.id, space);
  assert.ok(Array.isArray(snapshot.json.status.members));
  assert.ok(snapshot.json.status.members.some((member) => member.name === 'coordinator'));
  assert.ok(snapshot.json.status.members.some((member) => member.name === 'peer1'));
  assert.ok(snapshot.json.status.members.every((member) => typeof member.stalled === 'boolean'));
  assert.equal(snapshot.json.tasks.length, 2);
  const snapshotTask = snapshot.json.tasks.find((task) => task.id === 'T-1');
  assert.equal(snapshotTask.status, 'completed');
  assert.ok(
    snapshot.json.board.messages.some((message) => (
      message.from === 'coordinator'
      && message.text === 'Coordinator reviewed T-1 and unblocked T-2.'
    )),
  );

  // Filtered task listing
  const readyTasks = await request(port, {
    path: `/api/spaces/${space}/tasks?status=ready&label=ui`,
    headers,
  });
  assert.equal(readyTasks.status, 200);
  assert.deepEqual(readyTasks.json.tasks.map((task) => task.id), []);

  const labelTasks = await request(port, {
    path: `/api/spaces/${space}/tasks?label=ui&owner=peer1`,
    headers,
  });
  assert.equal(labelTasks.status, 200);
  assert.deepEqual(labelTasks.json.tasks.map((task) => task.id), ['T-1']);

  // Static HTML/CSS/JS with matching CSP nonce
  const html = await request(port, { path: '/' });
  assert.equal(html.status, 200);
  assert.match(html.headers['content-type'], /text\/html/);
  const nonce = assertSecurityHeaders(html.headers);
  assert.ok(html.text.includes(`nonce="${nonce}"`));
  assert.ok(html.text.includes('href="/styles.css"'));
  assert.ok(html.text.includes('src="/app.js"'));

  const css = await request(port, { path: '/styles.css' });
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /text\/css/);
  assertSecurityHeaders(css.headers);
  assert.ok(css.text.includes('--bg: #0d1117'));

  const js = await request(port, { path: '/app.js' });
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /javascript/);
  assertSecurityHeaders(js.headers);
  assert.ok(js.text.includes('document.createElement'));
  assert.equal(js.text.includes('innerHTML'), false);
});
