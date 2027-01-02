import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  waitForSessions,
  parseModel,
  buildFileAttachments,
  buildSkillAttachments,
  buildAgentAttachments,
  summarizeTurn,
} from '../src/wait-engine.js';
import {
  TOOLS,
  RESOURCES,
  isWaitingTool,
  callTool,
  readResource,
} from '../src/tools/index.js';
import { createOpenCodeBridge } from '../src/opencode-bridge.js';
import {
  buildCatalogFixture,
  createMockBridge,
  idleMessages,
  waitFor,
} from './helpers.js';

const CONFIG = { defaultWaitSeconds: 45 };

function toolCtx(bridge, extra = {}) {
  return { bridge, config: CONFIG, context: null, ...extra };
}

test('waitForSessions completes immediately on session.idle without polling delay', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
  });
  const progress = [];
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_1'],
    sinceBySession: { ses_1: 1000 },
    waitSeconds: 5,
    heartbeatMs: 5000,
    reconcileMs: 10000,
    onProgress: (p) => progress.push(p),
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'Immediate answer', time: 5000 });

  const started = Date.now();
  mock.channel.push({ id: 'evt_1', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 100, `completion took ${elapsed}ms, expected <100ms (no polling delay)`);
  assert.equal(result.sessionID, 'ses_1');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.text, 'Immediate answer');
  assert.equal(result.lastMessageID, 'm_idle_ses_1');
  assert.deepEqual(result.pendingPermissions, []);
  assert.equal(typeof result.elapsedMs, 'number');
});

test('waitForSessions timeout returns running + sessionID + hint and emits progress', async () => {
  const mock = createMockBridge({
    state: { active: { ses_run: { type: 'running' } } },
  });
  const progress = [];
  const started = Date.now();
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_run'],
    waitSeconds: 0.3,
    heartbeatMs: 60,
    reconcileMs: 10000,
    onProgress: (p) => progress.push(p),
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ id: 'evt_step', type: 'session.step.started', data: { sessionID: 'ses_run' } });
  const result = await promise;
  const elapsed = Date.now() - started;

  assert.equal(result.status, 'running');
  assert.equal(result.sessionID, 'ses_run');
  assert.equal(typeof result.hint, 'string');
  assert.ok(result.hint.length > 0);
  assert.match(result.hint, /opencode_session/);
  assert.deepEqual(result.pendingPermissions, []);
  assert.ok(result.elapsedMs >= 200);
  assert.ok(elapsed < 2000, `timeout test took too long: ${elapsed}ms`);
  assert.ok(progress.length >= 1, 'onProgress called along the way');
  for (const p of progress) {
    assert.equal(typeof p.progress, 'number');
    assert.equal(typeof p.total, 'number');
    assert.equal(typeof p.message, 'string');
  }
});

test('waitForSessions waitSeconds=0 returns running immediately without subscribing', async () => {
  const mock = createMockBridge({
    state: { active: { ses_zero: { type: 'running' } } },
  });
  const started = Date.now();
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_zero'],
    waitSeconds: 0,
  });
  assert.ok(Date.now() - started < 100);
  assert.equal(result.status, 'running');
  assert.equal(result.sessionID, 'ses_zero');
  assert.equal(typeof result.hint, 'string');
  assert.ok(result.hint.length > 0);
  assert.deepEqual(result.pendingPermissions, []);
  assert.equal(mock.channel.subscriptions.length, 0);
  assert.equal(mock.calls.some((c) => c.method === 'subscribeEvents'), false);
});

test('permission.asked with policy ask returns permission_required early', async () => {
  const perm = {
    id: 'perm_1',
    sessionID: 'ses_p',
    action: 'shell',
    resources: ['ls -la'],
    message: 'run ls?',
  };
  const mock = createMockBridge({
    state: { active: { ses_p: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_p'],
    waitSeconds: 5,
    permissionPolicy: 'ask',
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.permissions.ses_p = [perm];
  const started = Date.now();
  mock.channel.push({ id: 'evt_perm', type: 'permission.asked', data: { ...perm } });
  const result = await promise;
  assert.ok(Date.now() - started < 500, 'permission_required should return early');
  assert.equal(result.status, 'permission_required');
  assert.equal(result.sessionID, 'ses_p');
  assert.ok(Array.isArray(result.pendingPermissions));
  assert.equal(result.pendingPermissions.length, 1);
  const pending = result.pendingPermissions[0];
  assert.equal(pending.id, 'perm_1');
  assert.equal(pending.action, 'shell');
  assert.deepEqual(pending.resources, ['ls -la']);
  assert.equal(pending.message, 'run ls?');
  assert.equal(typeof result.hint, 'string');
  assert.match(result.hint, /approve|reject/i);
  assert.equal(mock.calls.some((c) => c.method === 'replyPermission'), false);
});

for (const policy of ['once', 'always']) {
  test(`permission.asked with policy ${policy} auto-replies and continues to succeeded`, async () => {
    const perm = {
      id: `perm_${policy}`,
      sessionID: 'ses_auto',
      action: 'edit',
      resources: ['file.js'],
      message: 'edit?',
    };
    const mock = createMockBridge({
      state: { active: { ses_auto: { type: 'running' } } },
    });
    const promise = waitForSessions({
      bridge: mock.bridge,
      sessionIDs: ['ses_auto'],
      waitSeconds: 3,
      permissionPolicy: policy,
    });
    await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
    mock.state.permissions.ses_auto = [perm];
    mock.channel.push({ id: 'evt_perm', type: 'permission.asked', data: { ...perm } });
    await waitFor(
      () => mock.calls.some((c) => c.method === 'replyPermission'),
      2000,
      'replyPermission call',
    );
    const reply = mock.calls.find((c) => c.method === 'replyPermission');
    assert.deepEqual(reply.args, ['ses_auto', `perm_${policy}`, policy]);

    mock.state.permissions.ses_auto = [];
    mock.state.active = {};
    mock.state.inbox = {};
    mock.state.messages.ses_auto = idleMessages('ses_auto', { text: `done-${policy}`, time: 9000 });
    mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_auto' } });
    const result = await promise;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.text, `done-${policy}`);
    assert.equal(
      mock.calls.filter((c) => c.method === 'replyPermission').length,
      1,
      'replies once per request id',
    );
  });
}

test('permission.asked with policy reject replies reject', async () => {
  const perm = {
    id: 'perm_r',
    sessionID: 'ses_rej',
    action: 'shell',
    resources: ['rm -rf'],
    message: 'danger',
  };
  const mock = createMockBridge({
    state: { active: { ses_rej: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_rej'],
    waitSeconds: 3,
    permissionPolicy: 'reject',
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.permissions.ses_rej = [perm];
  mock.channel.push({ id: 'evt_perm', type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () => mock.calls.some((c) => c.method === 'replyPermission'),
    2000,
    'replyPermission call',
  );
  const reply = mock.calls.find((c) => c.method === 'replyPermission');
  assert.deepEqual(reply.args, ['ses_rej', 'perm_r', 'reject']);

  mock.state.permissions.ses_rej = [];
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_rej = idleMessages('ses_rej', {
    outcome: 'failed',
    error: 'permission rejected',
    time: 9000,
  });
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_rej' } });
  const result = await promise;
  assert.equal(result.status, 'failed');
});

test('model, attachment and turn helpers mirror oc.py behavior', () => {
  assert.deepEqual(parseModel('provA/m1#high'), {
    providerID: 'provA',
    id: 'm1',
    variant: 'high',
  });
  const plain = parseModel('provA/m1');
  assert.equal(plain.providerID, 'provA');
  assert.equal(plain.id, 'm1');
  assert.ok(plain.variant === undefined || plain.variant === null);
  assert.equal(parseModel(null), null);
  assert.equal(parseModel(undefined), null);
  assert.throws(() => parseModel('invalid-no-slash'));

  const files = buildFileAttachments([
    '/tmp/a.txt',
    { uri: 'file:///tmp/b.txt', name: 'b.txt' },
  ]);
  assert.equal(files.length, 2);
  assert.equal(files[0].uri, 'file:///tmp/a.txt');
  if (files[0].name !== undefined) assert.equal(files[0].name, 'a.txt');
  assert.equal(files[1].uri, 'file:///tmp/b.txt');
  assert.equal(files[1].name, 'b.txt');

  assert.deepEqual(buildSkillAttachments(['s1', 's2']), [{ id: 's1' }, { id: 's2' }]);
  assert.deepEqual(buildAgentAttachments(['a1']), [{ name: 'a1' }]);

  const turn = summarizeTurn('ses_x', idleMessages('ses_x', { text: 'hello', time: 9000 }));
  assert.equal(turn.sessionID, 'ses_x');
  assert.equal(turn.outcome, 'succeeded');
  assert.equal(turn.text, 'hello');
  assert.equal(turn.lastMessageID, 'm_idle_ses_x');

  const failed = summarizeTurn(
    'ses_y',
    idleMessages('ses_y', { outcome: 'failed', error: 'boom', time: 9000 }),
  );
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.error, 'boom');
});

test('opencode_catalog forwards filters and returns compact fields via real bridge', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const serviceFile = join(dir, 'service.json');
  await writeFile(
    serviceFile,
    JSON.stringify({
      url: 'http://127.0.0.1:49999',
      password: 'bridge-pw',
      pid: 1,
      version: '2.6.5',
    }),
  );
  const fetched = [];
  const fetchImpl = async (url, opts = {}) => {
    fetched.push({ url: String(url), opts });
    const u = new URL(String(url));
    const dataByPath = {
      '/api/model': [
        { id: 'm1', providerID: 'provA', name: 'Model One', variants: [{ id: 'low' }, { id: 'high' }], enabled: true },
        { id: 'm2', providerID: 'provB', name: 'Model Two', variants: [], enabled: true },
        { id: 'off', providerID: 'provA', name: 'Disabled', variants: [], enabled: false },
      ],
      '/api/agent': [
        { id: 'general', name: 'General', mode: 'primary', description: 'General agent', hidden: false },
        { id: 'secret', name: 'Secret', mode: 'subagent', description: 'Hidden agent', hidden: true },
      ],
      '/api/command': [
        { name: 'swarm', description: 'Run swarm' },
        { name: 'review', description: 'Review changes' },
      ],
      '/api/skill': [{ id: 'opencode', name: 'OpenCode', description: 'Delegate' }],
      '/api/mcp': [{ name: 'foo', status: 'connected' }, 'bar'],
    };
    const data = dataByPath[u.pathname] ?? [];
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const bridge = createOpenCodeBridge({
    ctx: null,
    config: { serviceStateFile: serviceFile },
    env: {},
    fetchImpl,
  });
  const ctx = { bridge, config: CONFIG };

  const all = await callTool('opencode_catalog', {}, ctx);
  assert.equal(all.isError, false);
  const allPayload = all.structuredContent;
  assert.equal(allPayload.directory, null);
  assert.equal(allPayload.format, 'compact');
  assert.deepEqual(allPayload.models, [
    {
      id: 'm1',
      ref: 'provA/m1#low,high',
      speedTier: 'balanced',
      latencyHint: 'medium',
      recommendedFor: ['code', 'review'],
    },
    {
      id: 'm2',
      ref: 'provB/m2',
      speedTier: 'balanced',
      latencyHint: 'medium',
      recommendedFor: ['code', 'review'],
    },
  ]);
  assert.deepEqual(allPayload.agents, [
    { id: 'general', description: 'General agent' },
  ]);
  assert.deepEqual(allPayload.commands, [
    { name: 'swarm', description: 'Run swarm' },
    { name: 'review', description: 'Review changes' },
  ]);
  assert.deepEqual(allPayload.skills, [
    { id: 'opencode', description: 'Delegate' },
  ]);
  assert.deepEqual(allPayload.mcp, [
    { name: 'foo', status: 'connected' },
    { name: 'bar', status: 'unknown' },
  ]);
  assert.deepEqual(JSON.parse(all.content[0].text), allPayload);

  const verbose = await callTool('opencode_catalog', { verbose: true }, ctx);
  assert.equal(verbose.isError, false);
  const verbosePayload = verbose.structuredContent;
  assert.equal(verbosePayload.format, 'full');
  assert.deepEqual(verbosePayload.models, [
    {
      ref: 'provA/m1#low,high',
      providerID: 'provA',
      id: 'm1',
      name: 'Model One',
      variants: ['low', 'high'],
      reasoning: null,
      supportsPersistent: false,
      speedTier: 'balanced',
      latencyHint: 'medium',
      recommendedFor: ['code', 'review'],
    },
    {
      ref: 'provB/m2',
      providerID: 'provB',
      id: 'm2',
      name: 'Model Two',
      variants: [],
      reasoning: null,
      supportsPersistent: false,
      speedTier: 'balanced',
      latencyHint: 'medium',
      recommendedFor: ['code', 'review'],
    },
  ]);
  assert.deepEqual(verbosePayload.agents, [
    { id: 'general', name: 'General', mode: 'primary', description: 'General agent' },
  ]);
  assert.deepEqual(verbosePayload.skills, [
    { id: 'opencode', name: 'OpenCode', description: 'Delegate' },
  ]);

  const fullExplicit = await callTool('opencode_catalog', { format: 'full' }, ctx);
  assert.equal(fullExplicit.structuredContent.format, 'full');
  assert.equal(fullExplicit.structuredContent.models[0].providerID, 'provA');

  const expectedAuth = `Basic ${Buffer.from('opencode:bridge-pw').toString('base64')}`;
  for (const f of fetched) {
    const headers = f.opts.headers ?? {};
    assert.equal(headers.authorization ?? headers.Authorization, expectedAuth);
  }

  const modelsOnly = await callTool('opencode_catalog', { section: 'models' }, ctx);
  assert.equal(modelsOnly.isError, false);
  assert.equal(modelsOnly.structuredContent.models.length, 2);
  assert.deepEqual(modelsOnly.structuredContent.agents, []);
  assert.deepEqual(modelsOnly.structuredContent.commands, []);
  assert.deepEqual(modelsOnly.structuredContent.skills, []);
  assert.deepEqual(modelsOnly.structuredContent.mcp, []);

  const provA = await callTool('opencode_catalog', { provider: 'provA' }, ctx);
  assert.deepEqual(provA.structuredContent.models.map((m) => m.id), ['m1']);

  const byQuery = await callTool('opencode_catalog', { query: 'SWARM' }, ctx);
  assert.deepEqual(byQuery.structuredContent.commands.map((c) => c.name), ['swarm']);
  assert.deepEqual(byQuery.structuredContent.models, []);

  fetched.length = 0;
  const withDir = await callTool('opencode_catalog', { dir: '/tmp/project' }, ctx);
  assert.equal(withDir.structuredContent.directory, '/tmp/project');
  assert.ok(fetched.length > 0);
  for (const f of fetched) {
    const u = new URL(f.url);
    assert.equal(u.searchParams.get('location[directory]'), '/tmp/project');
  }
});

test('opencode_run validates arguments', async () => {
  const mock = createMockBridge();
  const ctx = toolCtx(mock.bridge);
  for (const args of [
    {},
    { dir: '/tmp/x' },
    { prompt: 'x' },
    { prompt: 'x', dir: 'relative/path' },
    { prompt: '', dir: '/tmp/x' },
    { prompt: 123, dir: '/tmp/x' },
  ]) {
    const result = await callTool('opencode_run', args, ctx);
    assert.equal(result.isError, true, `expected isError for ${JSON.stringify(args)}`);
    assert.equal(result.content[0].type, 'text');
    assert.ok(result.content[0].text.length > 0);
  }
  assert.equal(mock.calls.some((c) => c.method === 'createSession'), false);
});

test('opencode_run creates session, sends prompt payload, waits and returns full payload', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  const progress = [];
  const promise = callTool(
    'opencode_run',
    {
      prompt: 'Do the thing',
      dir: '/tmp/work-dir',
      model: 'provA/m1#high',
      title: 'My Title',
      skills: ['sk1'],
      files: ['/tmp/a.txt'],
      agents: ['helper'],
      allowAll: true,
      waitSeconds: 5,
      permissionPolicy: 'ask',
      metadata: { k: 'v' },
    },
    toolCtx(mock.bridge, { onProgress: (p) => progress.push(p) }),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'All done', time: 9000 });
  mock.channel.push({ id: 'evt_1', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;

  assert.equal(result.isError, false);
  const createCall = mock.calls.find((c) => c.method === 'createSession');
  assert.ok(createCall);
  const createPayload = createCall.args[0];
  assert.equal(createPayload.title, 'My Title');
  assert.equal(createPayload.agent, 'general');
  assert.deepEqual(createPayload.model, { providerID: 'provA', id: 'm1', variant: 'high' });
  assert.deepEqual(createPayload.location, { directory: '/tmp/work-dir' });
  assert.equal(createPayload.metadata.origin, 'opencode-mcp');
  assert.equal(createPayload.metadata.k, 'v');
  assert.deepEqual(createPayload.permissions, [{ action: '*', resource: '*', effect: 'allow' }]);

  const promptCall = mock.calls.find((c) => c.method === 'promptSession');
  assert.ok(promptCall);
  assert.equal(promptCall.args[0], 'ses_1');
  const promptPayload = promptCall.args[1];
  assert.equal(promptPayload.text, 'Do the thing');
  assert.equal(promptPayload.skills[0].id, 'sk1');
  assert.equal(promptPayload.agents[0].name, 'helper');
  assert.ok(promptPayload.files[0].uri.startsWith('file://'));
  assert.ok(promptPayload.files[0].uri.endsWith('/tmp/a.txt'));

  const payload = result.structuredContent;
  assert.equal(payload.sessionID, 'ses_1');
  assert.equal(payload.status, 'succeeded');
  assert.equal(payload.text, 'All done');
  assert.equal(payload.directory, '/tmp/work-dir');
  assert.equal(payload.agent, 'general');
  assert.equal(typeof payload.elapsedMs, 'number');
  assert.equal(payload.lastMessageID, 'm_idle_ses_1');
  assert.deepEqual(payload.pendingPermissions, []);
  assert.ok('error' in payload);
  assert.ok('hint' in payload);
  assert.equal(payload.model, 'provA/m1#high');
});

test('opencode_run defaults, omits permissions when allowAll false, waitSeconds=0 returns running isError false', async () => {
  const mock = createMockBridge();
  const result = await callTool(
    'opencode_run',
    { prompt: 'quick', dir: '/tmp/work', agent: 'unrestricted', waitSeconds: 0 },
    toolCtx(mock.bridge),
  );
  assert.equal(result.isError, false);
  const createPayload = mock.calls.find((c) => c.method === 'createSession').args[0];
  assert.equal(createPayload.agent, 'unrestricted');
  assert.equal(createPayload.permissions, undefined);
  assert.equal(mock.calls.some((c) => c.method === 'promptSession'), true);
  assert.equal(result.structuredContent.status, 'running');
  assert.equal(result.structuredContent.sessionID, 'ses_1');
  assert.ok(result.structuredContent.hint);
  assert.equal(mock.channel.subscriptions.length, 0, 'waitSeconds=0 does not subscribe');
});

test('opencode_run permission_required returns isError false with pendingPermissions', async () => {
  const perm = {
    id: 'perm_tool',
    sessionID: 'ses_1',
    action: 'shell',
    resources: ['ls'],
    message: 'run?',
  };
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  const promise = callTool(
    'opencode_run',
    { prompt: 'p', dir: '/tmp/w', waitSeconds: 3 },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.permissions.ses_1 = [perm];
  mock.channel.push({ id: 'evt_perm', type: 'permission.asked', data: { ...perm } });
  const result = await promise;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.status, 'permission_required');
  assert.equal(result.structuredContent.pendingPermissions.length, 1);
  assert.equal(result.structuredContent.pendingPermissions[0].id, 'perm_tool');
});

test('opencode_send validates, posts prompt payload, and uses item timestamp baseline', async () => {
  const mock = createMockBridge();
  const ctx = toolCtx(mock.bridge);
  for (const args of [{}, { sessionID: 'ses_x' }, { prompt: 'x' }]) {
    const res = await callTool('opencode_send', args, ctx);
    assert.equal(res.isError, true, `expected isError for ${JSON.stringify(args)}`);
  }

  const base = Date.now() + 60_000;
  const sendMock = createMockBridge({
    state: {
      active: { ses_send: { type: 'running' } },
      messages: {
        ses_send: [
          {
            id: 'old',
            type: 'assistant',
            content: [{ type: 'text', text: 'old' }],
            time: { created: base - 5000 },
          },
        ],
      },
    },
    methods: {
      promptSession: async () => ({ id: 'msg_new', time: { created: base } }),
    },
  });
  let settled = false;
  const promise = callTool(
    'opencode_send',
    {
      sessionID: 'ses_send',
      prompt: 'follow up',
      delivery: 'steer',
      skills: ['s1'],
      files: ['/tmp/f.txt'],
      agents: ['a1'],
      resume: true,
      waitSeconds: 2,
      permissionPolicy: 'ask',
    },
    toolCtx(sendMock.bridge),
  ).then((r) => {
    settled = true;
    return r;
  });
  await waitFor(() => sendMock.channel.subscriptions.length > 0, 2000, 'subscription');
  const promptCall = sendMock.calls.find((c) => c.method === 'promptSession');
  assert.ok(promptCall);
  assert.equal(promptCall.args[0], 'ses_send');
  const payload = promptCall.args[1];
  assert.equal(payload.text, 'follow up');
  assert.equal(payload.delivery, 'steer');
  assert.equal(payload.resume, true);
  assert.equal(payload.skills[0].id, 's1');
  assert.equal(payload.agents[0].name, 'a1');
  assert.ok(payload.files[0].uri.endsWith('/tmp/f.txt'));

  // Stale idle turn (older than prompt item time) must not complete the wait.
  sendMock.state.active = {};
  sendMock.state.inbox = {};
  sendMock.state.messages.ses_send = idleMessages('ses_send', { text: 'stale', time: base - 1000 });
  sendMock.channel.push({ id: 'evt_stale', type: 'session.idle', data: { sessionID: 'ses_send' } });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(settled, false, 'stale turn must not complete the wait');

  sendMock.state.messages.ses_send = idleMessages('ses_send', { text: 'fresh reply', time: base + 1000 });
  sendMock.channel.push({ id: 'evt_fresh', type: 'session.idle', data: { sessionID: 'ses_send' } });
  const result = await promise;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.sessionID, 'ses_send');
  assert.equal(result.structuredContent.status, 'succeeded');
  assert.equal(result.structuredContent.text, 'fresh reply');
  assert.equal(result.structuredContent.pendingPermissions.length, 0);
});

test('opencode_command strips leading slash and posts via commandSession (never promptSession)', async () => {
  const mock = createMockBridge();
  const ctx = toolCtx(mock.bridge);
  for (const args of [{}, { sessionID: 'ses_x' }, { name: 'swarm' }]) {
    const res = await callTool('opencode_command', args, ctx);
    assert.equal(res.isError, true, `expected isError for ${JSON.stringify(args)}`);
  }

  const base = Date.now() + 60_000;
  const cmdMock = createMockBridge({
    state: {
      active: { ses_cmd: { type: 'running' } },
      messages: {
        ses_cmd: [
          {
            id: 'old',
            type: 'assistant',
            content: [{ type: 'text', text: 'x' }],
            time: { created: base - 5000 },
          },
        ],
      },
    },
  });
  const promise = callTool(
    'opencode_command',
    {
      sessionID: 'ses_cmd',
      name: '/swarm',
      text: 'build it',
      files: ['/tmp/f.txt'],
      skills: ['s1'],
      agents: ['a1'],
      delivery: 'queue',
      waitSeconds: 2,
    },
    toolCtx(cmdMock.bridge),
  );
  await waitFor(() => cmdMock.channel.subscriptions.length > 0, 2000, 'subscription');
  const cmdCall = cmdMock.calls.find((c) => c.method === 'commandSession');
  assert.ok(cmdCall);
  assert.equal(cmdCall.args[0], 'ses_cmd');
  assert.equal(cmdCall.args[1].name, 'swarm');
  assert.equal(cmdCall.args[1].text, 'build it');
  assert.equal(cmdCall.args[1].delivery, 'queue');
  assert.equal(cmdCall.args[1].skills[0].id, 's1');
  assert.equal(cmdCall.args[1].agents[0].name, 'a1');
  assert.equal(
    cmdMock.calls.some((c) => c.method === 'promptSession'),
    false,
    'opencode_command must never call promptSession',
  );

  cmdMock.state.active = {};
  cmdMock.state.inbox = {};
  cmdMock.state.messages.ses_cmd = idleMessages('ses_cmd', { text: 'command done', time: base + 5000 });
  cmdMock.channel.push({ id: 'evt_cmd', type: 'session.idle', data: { sessionID: 'ses_cmd' } });
  const result = await promise;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.status, 'succeeded');
  assert.equal(result.structuredContent.sessionID, 'ses_cmd');
  assert.equal(result.structuredContent.text, 'command done');
  assert.equal(result.structuredContent.command, 'swarm');
});

test('opencode_session status covers running, idle, and permission_required', async () => {
  const mock = createMockBridge({
    state: {
      active: { ses_status: { type: 'running' }, ses_running: { type: 'running' } },
      inbox: { ses_status: [{ id: 'inbox_1' }] },
      messages: {
        ses_status: [
          { id: 'm_last', type: 'assistant', content: [{ type: 'text', text: 'last' }], time: { created: 100 } },
        ],
      },
      permissions: {
        ses_status: [
          { id: 'perm_s', sessionID: 'ses_status', action: 'shell', resources: ['ls'], message: 'ok?' },
        ],
      },
    },
    methods: {
      getSession: async (sid) => ({ id: sid, title: 'T' }),
    },
  });
  const ctx = toolCtx(mock.bridge);

  const permStatus = await callTool('opencode_session', { action: 'status', sessionID: 'ses_status' }, ctx);
  assert.equal(permStatus.isError, false);
  const p = permStatus.structuredContent;
  assert.equal(p.sessionID, 'ses_status');
  assert.equal(p.status, 'permission_required');
  assert.equal(p.active, true);
  assert.equal(p.pendingPermissions.length, 1);
  assert.equal(p.pendingPermissions[0].id, 'perm_s');
  assert.equal(p.inboxCount, 1);
  assert.equal(p.lastMessage.id, 'm_last');
  assert.equal(p.session.title, 'T');

  const running = await callTool('opencode_session', { action: 'status', sessionID: 'ses_running' }, ctx);
  assert.equal(running.isError, false);
  assert.equal(running.structuredContent.status, 'running');
  assert.equal(running.structuredContent.active, true);
  assert.deepEqual(running.structuredContent.pendingPermissions, []);
  assert.equal(running.structuredContent.inboxCount, 0);
  assert.equal(running.structuredContent.lastMessage, null);

  const idle = await callTool('opencode_session', { action: 'status', sessionID: 'ses_idle' }, ctx);
  assert.equal(idle.isError, false);
  assert.equal(idle.structuredContent.status, 'idle');
  assert.equal(idle.structuredContent.active, false);
});

test('opencode_session wait delegates to wait engine and completes', async () => {
  const mock = createMockBridge({
    state: { active: { ses_wait: { type: 'running' } } },
  });
  const promise = callTool(
    'opencode_session',
    { action: 'wait', sessionID: 'ses_wait', waitSeconds: 2 },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_wait = idleMessages('ses_wait', { text: 'waited', time: 9000 });
  mock.channel.push({ id: 'evt_w', type: 'session.idle', data: { sessionID: 'ses_wait' } });
  const result = await promise;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.sessionID, 'ses_wait');
  assert.equal(result.structuredContent.status, 'succeeded');
  assert.equal(result.structuredContent.text, 'waited');
});

test('opencode_session messages and interrupt forward args and return payloads', async () => {
  const mock = createMockBridge({
    state: {
      messages: {
        ses_msg: [
          { id: 'm1', type: 'assistant', content: [{ type: 'text', text: 'hello' }], time: { created: 1 } },
          { id: 'm2', type: 'user', content: [{ type: 'text', text: 'hi' }], time: { created: 2 } },
        ],
      },
    },
  });
  const ctx = toolCtx(mock.bridge);

  const messages = await callTool(
    'opencode_session',
    { action: 'messages', sessionID: 'ses_msg', limit: 5, order: 'asc', cursor: 'c1' },
    ctx,
  );
  assert.equal(messages.isError, false);
  const msgCall = mock.calls.filter((c) => c.method === 'getMessages').at(-1);
  assert.equal(msgCall.args[0], 'ses_msg');
  assert.equal(msgCall.args[1].limit, 5);
  assert.equal(msgCall.args[1].order, 'asc');
  assert.equal(msgCall.args[1].cursor, 'c1');
  const mp = messages.structuredContent;
  assert.equal(mp.sessionID, 'ses_msg');
  assert.equal(mp.count, 2);
  assert.equal(mp.limit, 5);
  assert.equal(mp.order, 'asc');
  assert.equal(mp.cursor, 'c1');
  assert.equal(mp.messages.length, 2);

  const interrupt = await callTool(
    'opencode_session',
    { action: 'interrupt', sessionID: 'ses_int', resume: true },
    ctx,
  );
  assert.equal(interrupt.isError, false);
  const intCall = mock.calls.filter((c) => c.method === 'interruptSession').at(-1);
  assert.deepEqual(intCall.args, ['ses_int', { resume: true }]);
  assert.equal(interrupt.structuredContent.sessionID, 'ses_int');
  assert.equal(interrupt.structuredContent.interrupted, true);
  assert.equal(interrupt.structuredContent.resume, true);
});

test('opencode_session approve/reject handle explicit, single auto-target, multiple and zero pending', async () => {
  const mock = createMockBridge();
  const ctx = toolCtx(mock.bridge);
  const lastReply = () => mock.calls.filter((c) => c.method === 'replyPermission').at(-1);

  let res = await callTool(
    'opencode_session',
    { action: 'approve', sessionID: 'ses_a', requestID: 'req_1' },
    ctx,
  );
  assert.equal(res.isError, false);
  assert.deepEqual(lastReply().args, ['ses_a', 'req_1', 'once']);
  assert.equal(res.structuredContent.requestID, 'req_1');
  assert.equal(res.structuredContent.decision, 'once');
  assert.equal(res.structuredContent.replied, true);

  res = await callTool(
    'opencode_session',
    { action: 'approve', sessionID: 'ses_a', requestID: 'req_2', always: true },
    ctx,
  );
  assert.equal(res.isError, false);
  assert.deepEqual(lastReply().args, ['ses_a', 'req_2', 'always']);
  assert.equal(res.structuredContent.decision, 'always');

  res = await callTool(
    'opencode_session',
    { action: 'reject', sessionID: 'ses_a', requestID: 'req_3' },
    ctx,
  );
  assert.equal(res.isError, false);
  assert.deepEqual(lastReply().args, ['ses_a', 'req_3', 'reject']);
  assert.equal(res.structuredContent.decision, 'reject');

  // Single pending permission auto-target.
  mock.state.permissions.ses_a = [
    { id: 'req_single', sessionID: 'ses_a', action: 'shell', resources: ['ls'], message: 'ok?' },
  ];
  res = await callTool('opencode_session', { action: 'approve', sessionID: 'ses_a' }, ctx);
  assert.equal(res.isError, false);
  assert.deepEqual(lastReply().args, ['ses_a', 'req_single', 'once']);
  assert.equal(res.structuredContent.requestID, 'req_single');

  // Multiple pending permissions -> error listing pending IDs.
  mock.state.permissions.ses_a = [
    { id: 'req_m1', sessionID: 'ses_a', action: 'shell', resources: ['ls'] },
    { id: 'req_m2', sessionID: 'ses_a', action: 'edit', resources: ['a.js'] },
  ];
  res = await callTool('opencode_session', { action: 'approve', sessionID: 'ses_a' }, ctx);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /req_m1/);
  assert.match(res.content[0].text, /req_m2/);

  // Zero pending permissions -> error.
  mock.state.permissions.ses_a = [];
  res = await callTool('opencode_session', { action: 'reject', sessionID: 'ses_a' }, ctx);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /No pending permission requests/i);
});

test('opencode_session list forwards filters and returns sessions payload', async () => {
  const mock = createMockBridge({
    state: { sessionsList: [{ id: 's1' }, { id: 's2' }] },
  });
  const ctx = toolCtx(mock.bridge);
  const res = await callTool(
    'opencode_session',
    {
      action: 'list',
      limit: 3,
      order: 'desc',
      search: 'foo',
      archived: true,
      parentID: 'p1',
      dir: '/tmp/proj',
      cursor: 'cur',
    },
    ctx,
  );
  assert.equal(res.isError, false);
  const call = mock.calls.find((c) => c.method === 'listSessions');
  assert.ok(call);
  const q = call.args[0];
  assert.equal(q.limit, 3);
  assert.equal(q.order, 'desc');
  assert.equal(q.search, 'foo');
  assert.equal(q.archived, true);
  assert.equal(q.parentID, 'p1');
  assert.equal(q.dir, '/tmp/proj');
  assert.equal(q.cursor, 'cur');
  const p = res.structuredContent;
  assert.deepEqual(p.sessions, [{ id: 's1' }, { id: 's2' }]);
  assert.equal(p.count, 2);
  assert.equal(p.limit, 3);

  const defaults = await callTool('opencode_session', { action: 'list' }, ctx);
  assert.equal(defaults.isError, false);
  assert.equal(mock.calls.filter((c) => c.method === 'listSessions').at(-1).args[0].limit, 20);
  assert.equal(defaults.structuredContent.limit, 20);
});

test('opencode_session rejects unknown actions and missing sessionID', async () => {
  const mock = createMockBridge();
  const ctx = toolCtx(mock.bridge);
  for (const args of [
    {},
    { action: 'bogus', sessionID: 's' },
    { action: 'status' },
    { action: 'wait' },
    { action: 'messages' },
    { action: 'interrupt' },
    { action: 'approve' },
    { action: 'reject' },
  ]) {
    const res = await callTool('opencode_session', args, ctx);
    assert.equal(res.isError, true, `expected isError for ${JSON.stringify(args)}`);
  }
});

test('opencode_batch runs jobs with bounded concurrency and aggregates succeeded results', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let seq = 0;
  const base = Date.now() + 60_000;
  const createPayloads = [];
  const mock = createMockBridge({
    state: {
      active: {
        ses_1: { type: 'running' },
        ses_2: { type: 'running' },
        ses_3: { type: 'running' },
        ses_4: { type: 'running' },
      },
    },
    methods: {
      createSession: async (payload) => {
        createPayloads.push(payload);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 25));
        inFlight -= 1;
        const id = `ses_${++seq}`;
        return { id, ...payload };
      },
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: base } }),
    },
  });

  const promise = callTool(
    'opencode_batch',
    {
      jobs: [
        { id: 'job-a', prompt: 'p1' },
        {
          id: 'job-b',
          prompt: 'p2',
          dir: '/tmp/batch-other',
          agent: 'unrestricted',
          model: 'provA/m1#high',
          title: 'B',
        },
        { id: 'job-c', prompt: 'p3' },
        { id: 'job-d', prompt: 'p4' },
      ],
      dir: '/tmp/batch',
      agent: 'general',
      waitSeconds: 2,
      maxConcurrency: 2,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(
    () =>
      mock.channel.subscriptions.length > 0 &&
      mock.calls.filter((c) => c.method === 'promptSession').length === 4,
    3000,
    'batch launch + subscription',
  );
  mock.state.active = {};
  mock.state.inbox = {};
  for (let i = 1; i <= 4; i += 1) {
    mock.state.messages[`ses_${i}`] = idleMessages(`ses_${i}`, {
      text: `result-${i}`,
      time: base + 1000,
    });
  }
  for (let i = 1; i <= 4; i += 1) {
    mock.channel.push({ id: `evt_${i}`, type: 'session.idle', data: { sessionID: `ses_${i}` } });
  }
  const result = await promise;

  assert.equal(result.isError, false);
  assert.ok(maxInFlight <= 2, `maxInFlight ${maxInFlight} exceeded maxConcurrency 2`);
  assert.ok(maxInFlight >= 2, `expected parallel launch, maxInFlight=${maxInFlight}`);
  const p = result.structuredContent;
  assert.equal(p.status, 'succeeded');
  assert.equal(p.results.length, 4);
  const labelOf = (r) => r.label ?? r.id;
  assert.deepEqual(p.results.map(labelOf), ['job-a', 'job-b', 'job-c', 'job-d']);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(p.results[i].status, 'succeeded');
    assert.equal(p.results[i].sessionID, `ses_${i + 1}`);
    assert.equal(p.results[i].text, `result-${i + 1}`);
  }
  assert.equal(p.summary.total, 4);
  assert.equal(p.summary.succeeded, 4);
  assert.equal(p.summary.failed, 0);
  assert.equal(p.summary.interrupted, 0);
  assert.equal(p.summary.running, 0);
  assert.equal(p.summary.permission_required, 0);
  assert.equal(p.summary.error, 0);

  assert.equal(createPayloads.length, 4);
  const overridePayload = createPayloads.find(
    (payload) => payload.location?.directory === '/tmp/batch-other',
  );
  assert.ok(overridePayload, 'job dir override respected');
  assert.equal(overridePayload.agent, 'unrestricted');
  assert.deepEqual(overridePayload.model, { providerID: 'provA', id: 'm1', variant: 'high' });
  const defaultPayloads = createPayloads.filter(
    (payload) => payload.location?.directory === '/tmp/batch',
  );
  assert.equal(defaultPayloads.length, 3);
  for (const payload of defaultPayloads) {
    assert.equal(payload.agent, 'general');
    assert.equal(payload.metadata.origin, 'opencode-mcp');
  }
});

test('opencode_batch aggregates partial outcomes and launch errors preserving order', async () => {
  let seq = 0;
  const base = Date.now() + 60_000;
  const mock = createMockBridge({
    state: {
      active: {
        ses_1: { type: 'running' },
        ses_2: { type: 'running' },
        ses_3: { type: 'running' },
      },
    },
    methods: {
      createSession: async (payload) => {
        if (payload.title === 'boom') throw new Error('launch exploded');
        const id = `ses_${++seq}`;
        return { id, ...payload };
      },
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: base } }),
    },
  });
  const promise = callTool(
    'opencode_batch',
    {
      jobs: [
        { id: 'job-ok', prompt: 'a', title: 'ok' },
        { id: 'job-bad', prompt: 'b', title: 'boom' },
        { id: 'job-fail', prompt: 'c', title: 'fail' },
        { id: 'job-stop', prompt: 'd', title: 'stop' },
      ],
      dir: '/tmp/batch-mix',
      waitSeconds: 2,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(
    () => mock.channel.subscriptions.length > 0,
    3000,
    'batch subscription',
  );
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { outcome: 'succeeded', text: 'ok', time: base + 1000 });
  mock.state.messages.ses_2 = idleMessages('ses_2', {
    outcome: 'failed',
    text: '',
    error: 'failed hard',
    time: base + 1000,
  });
  mock.state.messages.ses_3 = idleMessages('ses_3', { outcome: 'interrupted', text: '', time: base + 1000 });
  for (const sid of ['ses_1', 'ses_2', 'ses_3']) {
    mock.channel.push({ type: 'session.idle', data: { sessionID: sid } });
  }
  const result = await promise;
  assert.equal(result.isError, false);
  const p = result.structuredContent;
  assert.equal(p.status, 'partial');
  assert.equal(p.results.length, 4);
  const labelOf = (r) => r.label ?? r.id;
  assert.deepEqual(p.results.map(labelOf), ['job-ok', 'job-bad', 'job-fail', 'job-stop']);
  const byLabel = Object.fromEntries(p.results.map((r) => [labelOf(r), r]));
  assert.equal(byLabel['job-ok'].status, 'succeeded');
  assert.equal(byLabel['job-ok'].text, 'ok');
  assert.equal(byLabel['job-bad'].status, 'error');
  assert.equal(byLabel['job-bad'].sessionID, null);
  assert.match(String(byLabel['job-bad'].error), /launch exploded/);
  assert.equal(byLabel['job-fail'].status, 'failed');
  assert.equal(byLabel['job-stop'].status, 'interrupted');
  assert.equal(p.summary.total, 4);
  assert.equal(p.summary.succeeded, 1);
  assert.equal(p.summary.failed, 1);
  assert.equal(p.summary.interrupted, 1);
  assert.equal(p.summary.error, 1);
});

test('opencode_batch returns running overall when all jobs are still running at timeout', async () => {
  let seq = 0;
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' }, ses_2: { type: 'running' } } },
    methods: {
      createSession: async (payload) => ({ id: `ses_${++seq}`, ...payload }),
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: 1000 } }),
    },
  });
  const result = await callTool(
    'opencode_batch',
    {
      jobs: [
        { id: 'j1', prompt: 'p1' },
        { id: 'j2', prompt: 'p2' },
      ],
      dir: '/tmp/batch-running',
      waitSeconds: 0.2,
    },
    toolCtx(mock.bridge),
  );
  assert.equal(result.isError, false);
  const p = result.structuredContent;
  assert.equal(p.status, 'running');
  assert.equal(p.results.length, 2);
  for (const r of p.results) {
    assert.equal(r.status, 'running');
    assert.equal(typeof r.sessionID, 'string');
    assert.ok(r.hint);
  }
  assert.equal(p.summary.running, 2);
});

test('opencode_batch validates jobs and dirs', async () => {
  const mock = createMockBridge();
  const ctx = toolCtx(mock.bridge);
  for (const args of [
    {},
    { jobs: [] },
    { jobs: 'nope' },
    { jobs: [{ prompt: 'p' }] },
    { jobs: [{ prompt: 'p', dir: 'relative' }] },
    { jobs: [{ dir: '/tmp/x' }], dir: '/tmp/x' },
  ]) {
    const result = await callTool('opencode_batch', args, ctx);
    assert.equal(result.isError, true, `expected isError for ${JSON.stringify(args)}`);
  }
});

test('tools metadata, isWaitingTool, unknown tool and readResource opencode://catalog', async () => {
  assert.equal(TOOLS.length, 6);
  assert.deepEqual(
    TOOLS.map((t) => t.name).sort(),
    [
      'opencode_batch',
      'opencode_catalog',
      'opencode_command',
      'opencode_run',
      'opencode_send',
      'opencode_session',
    ],
  );
  assert.equal(RESOURCES.length, 1);
  assert.equal(RESOURCES[0].uri, 'opencode://catalog');
  assert.equal(RESOURCES[0].mimeType, 'application/json');

  assert.equal(isWaitingTool('opencode_run'), true);
  assert.equal(isWaitingTool('opencode_send'), true);
  assert.equal(isWaitingTool('opencode_command'), true);
  assert.equal(isWaitingTool('opencode_batch'), true);
  assert.equal(isWaitingTool('opencode_session', { action: 'wait' }), true);
  assert.equal(isWaitingTool('opencode_session', { action: 'status' }), false);
  assert.equal(isWaitingTool('opencode_catalog'), false);

  const mock = createMockBridge();
  const resource = await readResource('opencode://catalog', toolCtx(mock.bridge));
  assert.equal(resource.contents.length, 1);
  assert.equal(resource.contents[0].uri, 'opencode://catalog');
  assert.equal(resource.contents[0].mimeType, 'application/json');
  const parsed = JSON.parse(resource.contents[0].text);
  const fixture = buildCatalogFixture();
  assert.equal(parsed.format, 'full');
  assert.equal(parsed.directory, fixture.directory);
  assert.deepEqual(
    parsed.models.map((m) => ({ ref: m.ref, providerID: m.providerID, id: m.id, name: m.name, variants: m.variants })),
    fixture.models,
  );
  assert.deepEqual(parsed.agents, fixture.agents);
  assert.deepEqual(parsed.commands, fixture.commands);
  assert.deepEqual(parsed.skills, fixture.skills);
  assert.deepEqual(parsed.mcp, fixture.mcp);
  assert.equal(resource.contents[0].text, JSON.stringify(parsed, null, 2));

  const unknown = await callTool('nope', {}, toolCtx(mock.bridge));
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown tool: nope/);
});

test('all MCP tools expose 2025-06-18 annotations and send/command accept guard schemas', () => {
  const expected = {
    opencode_catalog: {
      title: 'OpenCode Catalog',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    opencode_run: {
      title: 'Run OpenCode Session',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    opencode_send: {
      title: 'Send Session Follow-up',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    opencode_command: {
      title: 'Run Slash Command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    opencode_session: {
      title: 'Manage OpenCode Session',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    opencode_batch: {
      title: 'Run OpenCode Batch',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  };
  for (const tool of TOOLS) {
    assert.deepEqual(tool.annotations, expected[tool.name], `${tool.name} annotations`);
  }
  for (const name of ['opencode_send', 'opencode_command']) {
    const tool = TOOLS.find((t) => t.name === name);
    for (const prop of [
      'permissionProfile',
      'readOnly',
      'allowedTools',
      'allowedWritePaths',
      'commandAllowlist',
    ]) {
      assert.ok(tool.inputSchema.properties[prop], `${name} exposes ${prop}`);
    }
  }
});

test('real bridge preserves active/inbox shapes and enforces default HTTP timeout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-bridge-shapes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const serviceFile = join(dir, 'service.json');
  await writeFile(
    serviceFile,
    JSON.stringify({
      url: 'http://127.0.0.1:49997',
      password: 'bridge-pw',
      pid: 1,
      version: '2.7.0',
    }),
  );
  let slowCalls = 0;
  const fetchImpl = (url, opts = {}) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/session/active') {
      return Promise.resolve(
        new Response(JSON.stringify({ data: ['ses_a', 'ses_b'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }
    if (pathname === '/api/session/s1/inbox') {
      return Promise.resolve(
        new Response(
          JSON.stringify({ data: { items: [{ id: 'i1' }], count: 1 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }
    if (pathname === '/api/session/slow') {
      slowCalls += 1;
      return new Promise((resolve, reject) => {
        const err = Object.assign(new Error('request aborted'), { name: 'AbortError' });
        if (opts.signal?.aborted) {
          reject(err);
          return;
        }
        opts.signal?.addEventListener('abort', () => reject(err), { once: true });
      });
    }
    return Promise.resolve(
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  const bridge = createOpenCodeBridge({
    ctx: null,
    config: { serviceStateFile: serviceFile, bridgeTimeoutMs: 40 },
    env: {},
    fetchImpl,
  });

  assert.deepEqual(await bridge.getActiveSessions(), ['ses_a', 'ses_b']);
  assert.deepEqual(await bridge.getInbox('s1'), { items: [{ id: 'i1' }], count: 1 });
  await assert.rejects(() => bridge.getSession('slow'), /timed out after 40ms/i);
  assert.ok(slowCalls >= 1);
});
