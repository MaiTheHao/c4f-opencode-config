import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../src/tools/index.js';
import {
  clearModelCooldowns,
  getModelCooldown,
  recordModelCooldown,
} from '../src/quota-handler.js';
import { createMockBridge, idleMessages, waitFor } from './helpers.js';

const CONFIG = { defaultWaitSeconds: 45 };

function toolCtx(bridge, extra = {}) {
  return { bridge, config: CONFIG, context: null, ...extra };
}

test('opencode_run readOnly guard injects readonly session permissions and rejects writes', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
  });
  const promise = callTool(
    'opencode_run',
    {
      prompt: 'inspect only',
      dir: '/tmp/work',
      waitSeconds: 5,
      readOnly: true,
      outputFormat: 'compact',
    },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');

  const createPayload = mock.calls.find((c) => c.method === 'createSession').args[0];
  assert.ok(Array.isArray(createPayload.permissions));
  assert.ok(
    createPayload.permissions.some(
      (p) => p.action === 'edit' && p.effect === 'deny',
    ),
  );
  assert.ok(
    createPayload.permissions.some(
      (p) => p.action === 'read' && p.effect === 'allow',
    ),
  );

  const perm = {
    id: 'perm_edit',
    sessionID: 'ses_1',
    action: 'edit',
    resources: ['/tmp/work/a.js'],
    message: 'edit?',
  };
  mock.state.permissions.ses_1 = [perm];
  mock.channel.push({ id: 'evt_perm', type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[0] === 'ses_1' &&
          c.args[1] === 'perm_edit' &&
          c.args[2] === 'reject',
      ),
    2000,
    'readonly rejection',
  );

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'readonly done', time: Date.now() });
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;

  assert.equal(result.isError, false);
  const p = result.structuredContent;
  assert.equal(p.status, 'succeeded');
  assert.equal(p.text, 'readonly done');
  assert.equal(typeof p.totalElapsedMs, 'number');
  assert.ok(p.totalElapsedMs >= p.elapsedMs);
  assert.equal(p.toolCallCount, 0);
  assert.deepEqual(p.changedFiles, []);
  assert.equal(p.summary, 'readonly done');
  assert.equal(p.textTruncated, false);
  assert.ok(Array.isArray(p.guardRejections));
  assert.equal(p.guardRejections.length, 1);
  assert.equal(p.guardRejections[0].action, 'edit');
  assert.match(String(p.guardRejections[0].reason), /readonly/i);
});

test('opencode_session wait inherits the stored readonly guard from opencode_run', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
  });
  const runResult = await callTool(
    'opencode_run',
    {
      prompt: 'inspect only',
      dir: '/tmp/work',
      waitSeconds: 0,
      readOnly: true,
    },
    toolCtx(mock.bridge),
  );
  assert.equal(runResult.structuredContent.status, 'running');

  const waitPromise = callTool(
    'opencode_session',
    { action: 'wait', sessionID: 'ses_1', waitSeconds: 1, permissionPolicy: 'once' },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  const perm = {
    id: 'perm_late_edit',
    sessionID: 'ses_1',
    action: 'edit',
    resources: ['/tmp/work/a.js'],
  };
  mock.state.permissions.ses_1 = [perm];
  mock.channel.push({ id: 'evt_late_perm', type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_late_edit' &&
          c.args[2] === 'reject',
      ),
    2000,
    'inherited guard rejection',
  );

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'done', time: Date.now() });
  mock.channel.push({ id: 'evt_late_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });
  await waitPromise;
});

test('opencode_run allowedWritePaths allows inside writes and rejects outside writes', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
  });
  const promise = callTool(
    'opencode_run',
    {
      prompt: 'edit scoped',
      dir: '/tmp/work',
      waitSeconds: 5,
      permissionPolicy: 'once',
      allowedWritePaths: ['/tmp/work/src'],
    },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');

  const createPayload = mock.calls.find((c) => c.method === 'createSession').args[0];
  assert.ok(Array.isArray(createPayload.permissions));
  assert.ok(
    createPayload.permissions.some(
      (p) =>
        p.action === 'edit' &&
        p.effect === 'allow' &&
        p.resource === '/tmp/work/src',
    ),
  );

  const inside = {
    id: 'perm_in',
    sessionID: 'ses_1',
    action: 'edit',
    resources: ['/tmp/work/src/a.js'],
  };
  mock.state.permissions.ses_1 = [inside];
  mock.channel.push({ id: 'evt_in', type: 'permission.asked', data: { ...inside } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_in' &&
          c.args[2] === 'once',
      ),
    2000,
    'inside write allowed',
  );

  const outside = {
    id: 'perm_out',
    sessionID: 'ses_1',
    action: 'edit',
    resources: ['/tmp/work/other.js'],
  };
  mock.state.permissions.ses_1 = [outside];
  mock.channel.push({ id: 'evt_out', type: 'permission.asked', data: { ...outside } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_out' &&
          c.args[2] === 'reject',
      ),
    2000,
    'outside write rejected',
  );

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'scoped done', time: Date.now() });
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  const p = result.structuredContent;
  assert.equal(p.status, 'succeeded');
  assert.ok(Array.isArray(p.guardRejections));
  assert.equal(p.guardRejections.length, 1);
  assert.equal(p.guardRejections[0].id, 'perm_out');
  assert.match(String(p.guardRejections[0].reason), /allowedWritePaths/);
});

test('opencode_run maxRunSeconds interrupts and returns partial output with telemetry', async () => {
  const mock = createMockBridge({
    state: {
      active: { ses_1: { type: 'running' } },
      messages: {
        ses_1: [
          {
            id: 'm_partial',
            type: 'assistant',
            content: [
              { type: 'text', text: 'partial findings' },
              { type: 'tool_use', name: 'write', input: { path: '/tmp/work/src/out.js' } },
            ],
            usage: { input: 12, output: 4, total: 16 },
            time: { created: Date.now() },
          },
        ],
      },
    },
  });
  const started = Date.now();
  const result = await callTool(
    'opencode_run',
    {
      prompt: 'long task',
      dir: '/tmp/work',
      waitSeconds: 5,
      maxRunSeconds: 0.08,
    },
    toolCtx(mock.bridge),
  );
  assert.ok(Date.now() - started < 2000, 'maxRunSeconds should resolve quickly');
  assert.equal(result.isError, false);
  const p = result.structuredContent;
  assert.equal(p.status, 'interrupted');
  assert.equal(p.interruptedReason, 'max_run_seconds');
  assert.match(String(p.error), /maxRunSeconds/);
  assert.equal(p.partialText, 'partial findings');
  assert.ok(mock.calls.some((c) => c.method === 'interruptSession'));
  assert.equal(typeof p.totalElapsedMs, 'number');
  assert.ok(p.totalElapsedMs >= p.elapsedMs);
  assert.equal(p.toolCallCount, 1);
  assert.deepEqual(p.changedFiles, ['src/out.js']);
  assert.deepEqual(p.tokenUsage, { input: 12, output: 4, reasoning: 0, total: 16 });
  assert.equal(typeof p.progressSnapshot, 'object');
});

test('opencode_run telemetry includes changedFiles and tokenUsage, and compact output truncates text', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  const promise = callTool(
    'opencode_run',
    {
      prompt: 'write file',
      dir: '/tmp/work',
      waitSeconds: 5,
      outputFormat: 'compact',
      maxTextChars: 20,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = {};
  mock.state.inbox = {};
  const longText = 'This is a long assistant output that should be truncated compactly';
  mock.state.messages.ses_1 = [
    {
      id: 'm_done',
      type: 'idle',
      outcome: 'succeeded',
      time: { created: 9000 },
    },
    {
      id: 'm_text',
      type: 'assistant',
      content: [{ type: 'text', text: longText }],
      usage: { input: 20, output: 10, total: 30 },
      time: { created: 8000 },
    },
    {
      id: 'm_tool',
      type: 'assistant',
      content: [
        { type: 'tool_use', name: 'write', input: { path: '/tmp/work/src/a.js' } },
      ],
      time: { created: 7000 },
    },
  ];
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  const p = result.structuredContent;
  assert.equal(p.status, 'succeeded');
  assert.equal(p.toolCallCount, 1);
  assert.deepEqual(p.changedFiles, ['src/a.js']);
  assert.deepEqual(p.tokenUsage, { input: 20, output: 10, reasoning: 0, total: 30 });
  assert.ok(p.text.length <= 20);
  assert.ok(p.text.endsWith('…'));
  assert.equal(p.textTruncated, true);
  assert.equal(p.fullTextLength, longText.length);
  assert.equal(typeof p.summary, 'string');
  assert.ok(p.summary.length > 0);
  assert.equal(typeof p.totalElapsedMs, 'number');
});

test('opencode_batch supports returnOnFirstDone, per-job guards and per-job telemetry', async () => {
  let seq = 0;
  const mock = createMockBridge({
    state: {
      active: { ses_1: { type: 'running' }, ses_2: { type: 'running' } },
    },
    methods: {
      createSession: async (payload) => ({ id: `ses_${++seq}`, ...payload }),
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: 1000 } }),
    },
  });
  const promise = callTool(
    'opencode_batch',
    {
      jobs: [
        {
          id: 'first',
          prompt: 'p1',
          outputFormat: 'compact',
          maxTextChars: 15,
        },
        { id: 'second', prompt: 'p2', readOnly: true },
      ],
      dir: '/tmp/batch',
      waitSeconds: 5,
      returnOnFirstDone: true,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(
    () =>
      mock.channel.subscriptions.length > 0 &&
      mock.calls.filter((c) => c.method === 'promptSession').length === 2,
    3000,
    'batch launch + subscription',
  );

  const createPayloads = mock.calls
    .filter((c) => c.method === 'createSession')
    .map((c) => c.args[0]);
  // The second job requested readOnly, so one of the create payloads must carry readonly rules.
  assert.ok(
    createPayloads.some(
      (p) => Array.isArray(p.permissions) && p.permissions.some((r) => r.effect === 'deny'),
    ),
    'readonly job should inject readonly permissions',
  );

  const longText = 'batch output text that is long enough to truncate';
  mock.state.messages.ses_1 = [
    { id: 'm_idle_1', type: 'idle', outcome: 'succeeded', time: { created: 9000 } },
    {
      id: 'm_text_1',
      type: 'assistant',
      content: [{ type: 'text', text: longText }],
      usage: { input: 5, output: 2, total: 7 },
      time: { created: 8000 },
    },
    {
      id: 'm_tool_1',
      type: 'assistant',
      content: [{ type: 'tool_use', name: 'edit', input: { path: '/tmp/batch/a.js' } }],
      time: { created: 7000 },
    },
  ];
  mock.state.active = { ses_2: { type: 'running' } };
  mock.state.inbox = {};
  const started = Date.now();
  mock.channel.push({ id: 'evt_first', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  assert.ok(Date.now() - started < 2000, 'returnOnFirstDone resolves early');
  assert.equal(result.isError, false);
  const p = result.structuredContent;
  assert.equal(p.status, 'partial');
  assert.equal(p.results.length, 2);
  const first = p.results.find((r) => r.id === 'first');
  const second = p.results.find((r) => r.id === 'second');
  assert.equal(first.status, 'succeeded');
  assert.equal(second.status, 'running');
  assert.equal(first.toolCallCount, 1);
  assert.deepEqual(first.changedFiles, ['a.js']);
  assert.deepEqual(first.tokenUsage, { input: 5, output: 2, reasoning: 0, total: 7 });
  assert.equal(typeof first.totalElapsedMs, 'number');
  assert.ok(first.totalElapsedMs >= first.elapsedMs);
  assert.ok(first.text.length <= 15);
  assert.ok(first.text.endsWith('…'));
  assert.equal(first.textTruncated, true);
  assert.equal(typeof second.totalElapsedMs, 'number');
});

test('opencode_session(action="wait", sessionIDs, returnOnFirstDone) aggregates results with telemetry', async () => {
  const mock = createMockBridge({
    state: {
      active: { ses_a: { type: 'running' }, ses_b: { type: 'running' } },
    },
  });
  const promise = callTool(
    'opencode_session',
    {
      action: 'wait',
      sessionIDs: ['ses_a', 'ses_b'],
      returnOnFirstDone: true,
      waitSeconds: 5,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = { ses_b: { type: 'running' } };
  mock.state.inbox = {};
  mock.state.messages.ses_a = idleMessages('ses_a', { text: 'A done', time: Date.now() });
  const started = Date.now();
  mock.channel.push({ id: 'evt_a', type: 'session.idle', data: { sessionID: 'ses_a' } });
  const result = await promise;
  assert.ok(Date.now() - started < 2000, 'returnOnFirstDone resolves early');
  assert.equal(result.isError, false);
  const p = result.structuredContent;
  assert.equal(p.action, 'wait');
  assert.equal(p.status, 'partial');
  assert.equal(p.results.length, 2);
  const bySid = Object.fromEntries(p.results.map((r) => [r.sessionID, r]));
  assert.equal(bySid.ses_a.status, 'succeeded');
  assert.equal(bySid.ses_a.text, 'A done');
  assert.equal(bySid.ses_b.status, 'running');
  assert.equal(typeof bySid.ses_a.totalElapsedMs, 'number');
  assert.equal(typeof bySid.ses_b.totalElapsedMs, 'number');
  assert.deepEqual(bySid.ses_a.changedFiles, []);
  assert.equal(p.summary.total, 2);
  assert.equal(p.summary.succeeded, 1);
  assert.equal(p.summary.running, 1);
  assert.equal(typeof p.elapsedMs, 'number');
});

test('opencode_session(action="interrupt") returns partialText, completedTools and changedFiles', async () => {
  const mock = createMockBridge({
    state: {
      messages: {
        ses_int: [
          {
            id: 'm_last',
            type: 'assistant',
            content: [{ type: 'text', text: 'partial findings before interrupt' }],
            time: { created: 3000 },
          },
          {
            id: 'm_tool_write',
            type: 'assistant',
            content: [
              { type: 'tool_use', name: 'write', input: { path: '/tmp/out.js' } },
            ],
            time: { created: 2000 },
          },
          {
            id: 'm_tool_grep',
            type: 'assistant',
            content: [{ type: 'tool_use', name: 'grep', input: { pattern: 'foo' } }],
            time: { created: 1000 },
          },
        ],
      },
    },
  });
  const result = await callTool(
    'opencode_session',
    { action: 'interrupt', sessionID: 'ses_int', resume: false },
    toolCtx(mock.bridge),
  );
  assert.equal(result.isError, false);
  const intCall = mock.calls.filter((c) => c.method === 'interruptSession').at(-1);
  assert.deepEqual(intCall.args, ['ses_int', { resume: false }]);
  const p = result.structuredContent;
  assert.equal(p.sessionID, 'ses_int');
  assert.equal(p.interrupted, true);
  assert.equal(p.resume, false);
  assert.equal(p.partialText, 'partial findings before interrupt');
  assert.deepEqual(p.completedTools, ['grep', 'write']);
  assert.equal(p.lastMessageID, 'm_last');
  assert.deepEqual(p.changedFiles, ['/tmp/out.js']);
});

test('opencode_session output formatting applies to messages and interrupt responses', async () => {
  const longText = 'x'.repeat(80);
  const mock = createMockBridge({
    state: {
      messages: {
        ses_fmt: [
          {
            id: 'm1',
            type: 'assistant',
            content: [{ type: 'text', text: longText }],
            time: { created: 3000 },
          },
        ],
      },
    },
  });
  const messagesResult = await callTool(
    'opencode_session',
    {
      action: 'messages',
      sessionID: 'ses_fmt',
      outputFormat: 'compact',
      maxTextChars: 20,
    },
    toolCtx(mock.bridge),
  );
  assert.equal(messagesResult.isError, false);
  const m = messagesResult.structuredContent.messages[0];
  assert.ok(m.content[0].text.length <= 20);
  assert.ok(m.content[0].text.endsWith('…'));

  const interruptResult = await callTool(
    'opencode_session',
    {
      action: 'interrupt',
      sessionID: 'ses_fmt',
      maxTextChars: 20,
    },
    toolCtx(mock.bridge),
  );
  const intPayload = interruptResult.structuredContent;
  assert.equal(intPayload.textTruncated, true);
  assert.ok(intPayload.partialText.length <= 20);
});

// ---------------------------------------------------------------------------
// Bottleneck B1: approvedPermissions audit log
// ---------------------------------------------------------------------------

test('opencode_run exposes approvedPermissions with masked secrets and status keeps audit log', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: Date.now() } }),
    },
  });
  const ctx = toolCtx(mock.bridge);
  const promise = callTool(
    'opencode_run',
    {
      prompt: 'run curl',
      dir: '/tmp/work',
      agent: 'general',
      model: 'provA/m1#high',
      title: 'Run Title',
      waitSeconds: 5,
      permissionPolicy: 'once',
    },
    ctx,
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');

  const perm = {
    id: 'perm_once',
    sessionID: 'ses_1',
    action: 'shell',
    resources: ['curl https://example.test password=hunter2 token=abc123'],
    message: 'run?',
  };
  mock.state.permissions.ses_1 = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_once' &&
          c.args[2] === 'once',
      ),
    2000,
    'auto-approval reply',
  );

  mock.state.permissions.ses_1 = [];
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'curl done', time: Date.now() });
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  const p = result.structuredContent;
  assert.equal(p.status, 'succeeded');
  assert.ok(Array.isArray(p.approvedPermissions));
  assert.equal(p.approvedPermissions.length, 1);
  const entry = p.approvedPermissions[0];
  assert.equal(entry.id, 'perm_once');
  assert.equal(entry.tool, 'shell');
  assert.equal(entry.decision, 'once');
  assert.equal(typeof entry.timestamp, 'number');
  assert.ok(!entry.target.includes('hunter2'));
  assert.ok(!entry.target.includes('abc123'));
  assert.match(entry.target, /password=\*\*\*/);
  assert.match(entry.target, /token=\*\*\*/);
  assert.equal(typeof p.startedAt, 'number');
  assert.equal(typeof p.finishedAt, 'number');
  assert.ok(p.finishedAt >= p.startedAt);
  assert.equal(typeof p.totalElapsedMs, 'number');

  const status = await callTool('opencode_session', { action: 'status', sessionID: 'ses_1' }, ctx);
  assert.equal(status.isError, false);
  const sp = status.structuredContent;
  assert.equal(sp.directory, '/tmp/work');
  assert.equal(sp.agent, 'general');
  assert.equal(sp.model, 'provA/m1#high');
  assert.equal(sp.title, 'Run Title');
  assert.equal(sp.startedAt, p.startedAt);
  assert.equal(sp.finishedAt, null);
  assert.equal(typeof sp.totalElapsedMs, 'number');
  assert.equal(sp.approvedPermissions.length, 1);
  assert.equal(sp.approvedPermissions[0].id, 'perm_once');
});

test('readonly guard auto-approves read permissions and records approvedPermissions', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
  });
  const promise = callTool(
    'opencode_run',
    { prompt: 'inspect', dir: '/tmp/work', waitSeconds: 5, readOnly: true },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  const perm = {
    id: 'perm_read',
    sessionID: 'ses_1',
    action: 'read',
    resources: ['src/a.js'],
    message: 'read?',
  };
  mock.state.permissions.ses_1 = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_read' &&
          c.args[2] === 'once',
      ),
    2000,
    'readonly read approval',
  );
  mock.state.permissions.ses_1 = [];
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'done', time: Date.now() });
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  const p = result.structuredContent;
  assert.equal(p.approvedPermissions.length, 1);
  assert.equal(p.approvedPermissions[0].tool, 'read');
  assert.equal(p.approvedPermissions[0].target, 'src/a.js');
  assert.equal(p.approvedPermissions[0].decision, 'once');
});

// ---------------------------------------------------------------------------
// Bottleneck B2: consistent identity & timing metadata
// ---------------------------------------------------------------------------

test('opencode_session wait (single) carries identity, timing and approvedPermissions', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
    methods: {
      createSession: async (payload) => ({ id: 'ses_1', ...payload }),
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  const ctx = toolCtx(mock.bridge);
  const run = await callTool(
    'opencode_run',
    {
      prompt: 'start',
      dir: '/tmp/work',
      agent: 'general',
      model: 'provA/m1#high',
      title: 'My Title',
      waitSeconds: 0,
    },
    ctx,
  );
  const rp = run.structuredContent;
  assert.equal(rp.status, 'running');
  assert.equal(typeof rp.startedAt, 'number');
  assert.equal(rp.finishedAt, null);

  const promise = callTool(
    'opencode_session',
    { action: 'wait', sessionID: 'ses_1', waitSeconds: 5, permissionPolicy: 'once' },
    ctx,
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  const perm = {
    id: 'perm_wait',
    sessionID: 'ses_1',
    action: 'edit',
    resources: ['/tmp/work/a.js'],
  };
  mock.state.permissions.ses_1 = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_wait' &&
          c.args[2] === 'once',
      ),
    2000,
    'wait auto-approval',
  );
  mock.state.permissions.ses_1 = [];
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'finished', time: Date.now() });
  mock.channel.push({ id: 'evt_idle', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  const p = result.structuredContent;
  assert.equal(p.action, 'wait');
  assert.equal(p.status, 'succeeded');
  assert.equal(p.directory, '/tmp/work');
  assert.equal(p.agent, 'general');
  assert.equal(p.model, 'provA/m1#high');
  assert.equal(p.title, 'My Title');
  assert.equal(p.startedAt, rp.startedAt);
  assert.equal(typeof p.finishedAt, 'number');
  assert.ok(p.finishedAt >= p.startedAt);
  assert.equal(typeof p.totalElapsedMs, 'number');
  assert.equal(p.approvedPermissions.length, 1);
  assert.equal(p.approvedPermissions[0].id, 'perm_wait');
  assert.equal(p.approvedPermissions[0].target, '/tmp/work/a.js');
});

test('opencode_session batch wait carries per-job identity, label, timing and approvedPermissions', async () => {
  let seq = 0;
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' }, ses_2: { type: 'running' } } },
    methods: {
      createSession: async (payload) => ({ id: `ses_${++seq}`, ...payload }),
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: Date.now() } }),
    },
  });
  const ctx = toolCtx(mock.bridge);
  const batch = await callTool(
    'opencode_batch',
    {
      jobs: [
        { id: 'job-a', prompt: 'p1', dir: '/tmp/batch-a', title: 'A' },
        { id: 'job-b', prompt: 'p2', dir: '/tmp/batch-b', title: 'B' },
      ],
      dir: '/tmp/batch',
      agent: 'general',
      model: 'provA/m1#high',
      waitSeconds: 0,
    },
    ctx,
  );
  const bp = batch.structuredContent;
  assert.equal(bp.status, 'running');
  assert.equal(bp.results.length, 2);
  for (const r of bp.results) {
    assert.equal(typeof r.startedAt, 'number');
    assert.equal(r.finishedAt, null);
    assert.deepEqual(r.approvedPermissions, []);
  }
  const startedBySid = Object.fromEntries(bp.results.map((r) => [r.sessionID, r.startedAt]));

  const promise = callTool(
    'opencode_session',
    {
      action: 'wait',
      sessionIDs: ['ses_1', 'ses_2'],
      returnOnFirstDone: true,
      waitSeconds: 5,
      permissionPolicy: 'once',
    },
    ctx,
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  const perm = {
    id: 'perm_batch',
    sessionID: 'ses_1',
    action: 'shell',
    resources: ['ls token=abcd'],
    message: '',
  };
  mock.state.permissions.ses_1 = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[0] === 'ses_1' &&
          c.args[2] === 'once',
      ),
    2000,
    'batch wait auto-approval',
  );
  mock.state.permissions.ses_1 = [];
  mock.state.active = { ses_2: { type: 'running' } };
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', { text: 'A done', time: Date.now() });
  mock.channel.push({ id: 'evt_a', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  const p = result.structuredContent;
  assert.equal(p.action, 'wait');
  assert.equal(p.status, 'partial');
  const bySid = Object.fromEntries(p.results.map((r) => [r.sessionID, r]));

  const a = bySid.ses_1;
  assert.equal(a.status, 'succeeded');
  assert.equal(a.label, 'job-a');
  assert.equal(a.directory, '/tmp/batch-a');
  assert.equal(a.agent, 'general');
  assert.equal(a.model, 'provA/m1#high');
  assert.equal(a.title, 'A');
  assert.equal(a.startedAt, startedBySid.ses_1);
  assert.equal(typeof a.finishedAt, 'number');
  assert.equal(typeof a.totalElapsedMs, 'number');
  assert.equal(a.approvedPermissions.length, 1);
  assert.equal(a.approvedPermissions[0].id, 'perm_batch');
  assert.match(a.approvedPermissions[0].target, /token=\*\*\*/);
  assert.ok(!a.approvedPermissions[0].target.includes('abcd'));

  const b = bySid.ses_2;
  assert.equal(b.status, 'running');
  assert.equal(b.label, 'job-b');
  assert.equal(b.directory, '/tmp/batch-b');
  assert.equal(b.agent, 'general');
  assert.equal(b.model, 'provA/m1#high');
  assert.equal(b.title, 'B');
  assert.equal(b.startedAt, startedBySid.ses_2);
  assert.equal(b.finishedAt, null);
  assert.equal(typeof b.totalElapsedMs, 'number');
  assert.deepEqual(b.approvedPermissions, []);
});

// ---------------------------------------------------------------------------
// Quota / rate-limit detection and fallback model routing
// ---------------------------------------------------------------------------

test('opencode_run reports quota failure without fallback and does not retry silently', async () => {
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
    methods: {
      promptSession: async () => ({ id: 'msg_1', time: { created: 1000 } }),
    },
  });
  const promise = callTool(
    'opencode_run',
    {
      prompt: 'do quota work',
      dir: '/tmp/work',
      model: 'provA/m1#high',
      waitSeconds: 5,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', {
    outcome: 'failed',
    error: 'Quota exceeded. Retry after 30s',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_q', type: 'session.idle', data: { sessionID: 'ses_1' } });
  const result = await promise;
  const p = result.structuredContent;

  assert.equal(result.isError, true);
  assert.equal(p.status, 'failed');
  assert.equal(p.quotaExceeded, true);
  assert.equal(p.errorCode, 'quota_exceeded');
  assert.equal(p.retryAfterSeconds, 30);
  assert.match(String(p.hint), /fallbackModels/);
  assert.match(String(p.hint), /Retry after 30s/);
  assert.equal(mock.calls.filter((c) => c.method === 'createSession').length, 1);
  assert.equal(mock.calls.filter((c) => c.method === 'promptSession').length, 1);
});

test('opencode_run switches to fallbackModels after quota failure and reports attempts', async () => {
  let seq = 0;
  const mock = createMockBridge({
    state: { active: { ses_1: { type: 'running' } } },
    methods: {
      createSession: async (payload) => {
        const id = `ses_${++seq}`;
        return { id, ...payload };
      },
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: 1000 + seq } }),
    },
  });
  const promise = callTool(
    'opencode_run',
    {
      prompt: 'fallback work',
      dir: '/tmp/work',
      model: 'provA/m1#high',
      fallbackModels: ['provB/m2'],
      waitSeconds: 5,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', {
    outcome: 'failed',
    error: 'insufficient_quota; retry after 12s',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_q1', type: 'session.idle', data: { sessionID: 'ses_1' } });

  await waitFor(
    () =>
      mock.calls.filter((c) => c.method === 'promptSession').length >= 2 &&
      mock.channel.subscriptions.length >= 2,
    3000,
    'fallback launch',
  );

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_2 = idleMessages('ses_2', {
    outcome: 'succeeded',
    text: 'fallback done',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_q2', type: 'session.idle', data: { sessionID: 'ses_2' } });
  const result = await promise;
  const p = result.structuredContent;

  assert.equal(result.isError, false);
  assert.equal(p.status, 'succeeded');
  assert.equal(p.text, 'fallback done');
  assert.equal(p.model, 'provB/m2');
  assert.equal(p.fallbackUsed, true);
  assert.ok(Array.isArray(p.fallbackAttempts));
  assert.equal(p.fallbackAttempts.length, 1);
  assert.equal(p.fallbackAttempts[0].sessionID, 'ses_1');
  assert.equal(p.fallbackAttempts[0].model, 'provA/m1#high');
  assert.equal(p.fallbackAttempts[0].errorCode, 'quota_exceeded');
  assert.equal(p.fallbackAttempts[0].retryAfterSeconds, 12);
  assert.match(String(p.fallbackAttempts[0].error), /insufficient_quota/);

  const createPayloads = mock.calls
    .filter((c) => c.method === 'createSession')
    .map((c) => c.args[0].model);
  assert.deepEqual(createPayloads, [
    { providerID: 'provA', id: 'm1', variant: 'high' },
    { providerID: 'provB', id: 'm2' },
  ]);
});

test('opencode_batch runs per-job fallback for one quota-failed job while another succeeds', async () => {
  let seq = 0;
  const mock = createMockBridge({
    state: {
      active: { ses_1: { type: 'running' }, ses_2: { type: 'running' } },
    },
    methods: {
      createSession: async (payload) => {
        const id = `ses_${++seq}`;
        mock.state.active[id] = { type: 'running' };
        return { id, ...payload };
      },
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: 1000 + seq } }),
    },
  });
  const promise = callTool(
    'opencode_batch',
    {
      jobs: [
        { id: 'quota-job', prompt: 'q', model: 'provA/m1', fallbackModels: ['provB/m2'] },
        { id: 'ok-job', prompt: 'ok', model: 'provA/m3' },
      ],
      dir: '/tmp/batch',
      waitSeconds: 5,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(
    () =>
      mock.channel.subscriptions.length > 0 &&
      mock.calls.filter((c) => c.method === 'promptSession').length === 2,
    3000,
    'batch launch',
  );

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', {
    outcome: 'failed',
    error: 'quota exceeded, retry after 20s',
    time: Date.now(),
  });
  mock.state.messages.ses_2 = idleMessages('ses_2', {
    outcome: 'succeeded',
    text: 'ok done',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_b1', type: 'session.idle', data: { sessionID: 'ses_1' } });
  mock.channel.push({ id: 'evt_b2', type: 'session.idle', data: { sessionID: 'ses_2' } });

  await waitFor(
    () =>
      mock.calls.filter((c) => c.method === 'promptSession').length === 3 &&
      mock.channel.subscriptions.length >= 2,
    3000,
    'batch fallback launch',
  );

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_3 = idleMessages('ses_3', {
    outcome: 'succeeded',
    text: 'fallback ok',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_b3', type: 'session.idle', data: { sessionID: 'ses_3' } });
  const result = await promise;
  const p = result.structuredContent;

  assert.equal(result.isError, false);
  assert.equal(p.results.length, 2);
  const quotaJob = p.results.find((r) => r.id === 'quota-job');
  const okJob = p.results.find((r) => r.id === 'ok-job');
  assert.equal(quotaJob.status, 'succeeded');
  assert.equal(quotaJob.model, 'provB/m2');
  assert.equal(quotaJob.text, 'fallback ok');
  assert.equal(quotaJob.fallbackUsed, true);
  assert.equal(quotaJob.fallbackAttempts.length, 1);
  assert.equal(quotaJob.fallbackAttempts[0].sessionID, 'ses_1');
  assert.equal(quotaJob.fallbackAttempts[0].errorCode, 'quota_exceeded');
  assert.equal(quotaJob.fallbackAttempts[0].retryAfterSeconds, 20);
  assert.equal(okJob.status, 'succeeded');
  assert.equal(okJob.model, 'provA/m3');
  assert.equal(okJob.fallbackUsed, undefined);
  assert.equal(p.summary.succeeded, 2);
  assert.equal(p.summary.quotaExceeded, 0);
});

test('opencode_batch counts summary.quotaExceeded when fallback attempts also hit quota', async () => {
  let seq = 0;
  const mock = createMockBridge({
    state: {
      active: { ses_1: { type: 'running' }, ses_2: { type: 'running' } },
    },
    methods: {
      createSession: async (payload) => {
        const id = `ses_${++seq}`;
        mock.state.active[id] = { type: 'running' };
        return { id, ...payload };
      },
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: 1000 + seq } }),
    },
  });
  const promise = callTool(
    'opencode_batch',
    {
      jobs: [
        {
          id: 'quota-job',
          prompt: 'q',
          model: 'provA/m1',
          fallbackModels: ['provB/m2'],
        },
        { id: 'ok-job', prompt: 'ok', model: 'provA/m3' },
      ],
      dir: '/tmp/batch',
      waitSeconds: 5,
    },
    toolCtx(mock.bridge),
  );
  await waitFor(
    () =>
      mock.channel.subscriptions.length > 0 &&
      mock.calls.filter((c) => c.method === 'promptSession').length === 2,
    3000,
    'batch launch',
  );

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_1 = idleMessages('ses_1', {
    outcome: 'failed',
    error: 'quota exceeded, retry after 20s',
    time: Date.now(),
  });
  mock.state.messages.ses_2 = idleMessages('ses_2', {
    outcome: 'succeeded',
    text: 'ok done',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_c1', type: 'session.idle', data: { sessionID: 'ses_1' } });
  mock.channel.push({ id: 'evt_c2', type: 'session.idle', data: { sessionID: 'ses_2' } });

  await waitFor(
    () =>
      mock.calls.filter((c) => c.method === 'promptSession').length === 3 &&
      mock.channel.subscriptions.length >= 2,
    3000,
    'batch fallback launch',
  );

  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_3 = idleMessages('ses_3', {
    outcome: 'failed',
    error: 'rate limit exceeded, try again in 2m',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_c3', type: 'session.idle', data: { sessionID: 'ses_3' } });
  const result = await promise;
  const p = result.structuredContent;

  assert.equal(p.results.length, 2);
  const quotaJob = p.results.find((r) => r.id === 'quota-job');
  const okJob = p.results.find((r) => r.id === 'ok-job');
  assert.equal(quotaJob.status, 'failed');
  assert.equal(quotaJob.quotaExceeded, true);
  assert.equal(quotaJob.errorCode, 'rate_limit');
  assert.equal(quotaJob.retryAfterSeconds, 120);
  assert.match(String(quotaJob.hint), /fallbackModels/);
  assert.equal(quotaJob.fallbackAttempts.length, 2);
  assert.equal(quotaJob.fallbackAttempts[0].sessionID, 'ses_1');
  assert.equal(quotaJob.fallbackAttempts[0].errorCode, 'quota_exceeded');
  assert.equal(quotaJob.fallbackAttempts[1].sessionID, 'ses_3');
  assert.equal(quotaJob.fallbackAttempts[1].errorCode, 'rate_limit');
  assert.equal(okJob.status, 'succeeded');
  assert.equal(p.summary.failed, 1);
  assert.equal(p.summary.succeeded, 1);
  assert.equal(p.summary.quotaExceeded, 1);
});

test('opencode_batch launches fallback immediately when one job hits quota while sibling is still running', async () => {
  let seq = 0;
  const mock = createMockBridge({
    state: {
      active: {},
      inbox: {},
      permissions: {},
      messages: {},
    },
    methods: {
      createSession: async (payload) => {
        const id = `ses_${++seq}`;
        mock.state.active[id] = { type: 'running' };
        return { id, ...payload };
      },
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: 1000 + seq } }),
    },
  });

  const promise = callTool(
    'opencode_batch',
    {
      jobs: [
        { id: 'quota-job', prompt: 'q', model: 'provA/m1', fallbackModels: ['provB/m2'] },
        { id: 'slow-job', prompt: 'slow', model: 'provA/m3' },
      ],
      dir: '/tmp/batch-early-fallback',
      waitSeconds: 5,
    },
    toolCtx(mock.bridge),
  );

  await waitFor(
    () =>
      mock.channel.subscriptions.length > 0 &&
      mock.calls.filter((c) => c.method === 'promptSession').length === 2,
    3000,
    'initial batch launch',
  );

  // Only ses_1 fails quota; ses_2 stays active/running!
  delete mock.state.active.ses_1;
  mock.state.messages.ses_1 = idleMessages('ses_1', {
    outcome: 'failed',
    error: 'quota exceeded, retry after 10s',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_e1', type: 'session.idle', data: { sessionID: 'ses_1' } });

  // Fallback ses_3 MUST launch while ses_2 is still active (no wave barrier).
  await waitFor(
    () =>
      mock.calls.filter((c) => c.method === 'promptSession').length === 3 &&
      mock.channel.subscriptions.length >= 2,
    3000,
    'immediate fallback launch before sibling finishes',
  );
  assert.ok(mock.state.active.ses_2, 'slow-job is still running when fallback launches');

  // Now complete both ses_3 (fallback) and ses_2 (slow sibling).
  mock.state.active = {};
  mock.state.messages.ses_2 = idleMessages('ses_2', {
    outcome: 'succeeded',
    text: 'slow ok',
    time: Date.now(),
  });
  mock.state.messages.ses_3 = idleMessages('ses_3', {
    outcome: 'succeeded',
    text: 'fallback ok',
    time: Date.now(),
  });
  mock.channel.push({ id: 'evt_e2', type: 'session.idle', data: { sessionID: 'ses_3' } });
  mock.channel.push({ id: 'evt_e3', type: 'session.idle', data: { sessionID: 'ses_2' } });

  const result = await promise;
  const p = result.structuredContent;
  assert.equal(p.status, 'succeeded');
  assert.equal(p.summary.succeeded, 2);
  const quotaJob = p.results.find((r) => r.id === 'quota-job');
  const slowJob = p.results.find((r) => r.id === 'slow-job');
  assert.equal(quotaJob.sessionID, 'ses_3');
  assert.equal(quotaJob.fallbackUsed, true);
  assert.equal(quotaJob.text, 'fallback ok');
  assert.equal(slowJob.sessionID, 'ses_2');
  assert.equal(slowJob.text, 'slow ok');
  // Compact JSON in content[0].text (no pretty-print newlines).
  assert.equal(result.content[0].text.includes('\n  "'), false);
});

// ---------------------------------------------------------------------------
// Guard inheritance on opencode_send / opencode_command
// ---------------------------------------------------------------------------

test('opencode_send inherits the stored readonly guard from opencode_run', async () => {
  const mock = createMockBridge();
  const runResult = await callTool(
    'opencode_run',
    { prompt: 'seed readonly', dir: '/tmp/work', waitSeconds: 0, readOnly: true },
    toolCtx(mock.bridge),
  );
  assert.equal(runResult.isError, false);
  const sessionID = runResult.structuredContent.sessionID;
  assert.ok(sessionID);

  const sendPromise = callTool(
    'opencode_send',
    { sessionID, prompt: 'continue', waitSeconds: 2, permissionPolicy: 'once' },
    toolCtx(mock.bridge),
  );
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'send subscription');
  const perm = {
    id: 'perm_send_edit',
    sessionID,
    action: 'edit',
    resources: ['/tmp/work/a.js'],
  };
  mock.state.permissions[sessionID] = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_send_edit' &&
          c.args[2] === 'reject',
      ),
    2000,
    'send inherited guard rejection',
  );

  mock.state.permissions[sessionID] = [];
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages[sessionID] = idleMessages(sessionID, {
    text: 'send done',
    time: Date.now() + 1000,
  });
  mock.channel.push({ type: 'session.idle', data: { sessionID } });
  const result = await sendPromise;
  assert.equal(result.isError, false);
  const p = result.structuredContent;
  assert.equal(p.status, 'succeeded');
  assert.equal(p.guardRejections.length, 1);
  assert.equal(p.guardRejections[0].id, 'perm_send_edit');
  assert.match(String(p.guardRejections[0].reason), /readonly/i);
});

test('opencode_command applies explicit guard args and rejects writes', async () => {
  const mock = createMockBridge();
  const sessionID = 'ses_cmd_guard';
  const cmdPromise = callTool(
    'opencode_command',
    {
      sessionID,
      name: '/swarm',
      waitSeconds: 2,
      readOnly: true,
      permissionPolicy: 'once',
    },
    toolCtx(mock.bridge),
  );
  await waitFor(
    () => mock.channel.subscriptions.length > 0,
    2000,
    'command subscription',
  );
  const perm = {
    id: 'perm_cmd_write',
    sessionID,
    action: 'write_file',
    resources: ['/tmp/work/b.js'],
  };
  mock.state.permissions[sessionID] = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_cmd_write' &&
          c.args[2] === 'reject',
      ),
    2000,
    'command explicit guard rejection',
  );

  mock.state.permissions[sessionID] = [];
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages[sessionID] = idleMessages(sessionID, {
    text: 'command done',
    time: Date.now() + 1000,
  });
  mock.channel.push({ type: 'session.idle', data: { sessionID } });
  const result = await cmdPromise;
  assert.equal(result.isError, false);
  const p = result.structuredContent;
  assert.equal(p.status, 'succeeded');
  assert.equal(p.guardRejections.length, 1);
  assert.equal(p.guardRejections[0].action, 'write_file');
  assert.match(String(p.guardRejections[0].reason), /readonly/i);
});

test('opencode_command inherits the stored guard from opencode_run', async () => {
  const mock = createMockBridge();
  const runResult = await callTool(
    'opencode_run',
    { prompt: 'seed readonly', dir: '/tmp/work', waitSeconds: 0, allowedTools: ['read'] },
    toolCtx(mock.bridge),
  );
  const sessionID = runResult.structuredContent.sessionID;
  const cmdPromise = callTool(
    'opencode_command',
    { sessionID, name: 'swarm', waitSeconds: 2, permissionPolicy: 'once' },
    toolCtx(mock.bridge),
  );
  await waitFor(
    () => mock.channel.subscriptions.length > 0,
    2000,
    'command subscription',
  );
  const perm = {
    id: 'perm_cmd_inherited',
    sessionID,
    action: 'edit',
    resources: ['/tmp/work/c.js'],
  };
  mock.state.permissions[sessionID] = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () =>
      mock.calls.some(
        (c) =>
          c.method === 'replyPermission' &&
          c.args[1] === 'perm_cmd_inherited' &&
          c.args[2] === 'reject',
      ),
    2000,
    'command inherited guard rejection',
  );
  mock.state.permissions[sessionID] = [];
  mock.state.messages[sessionID] = idleMessages(sessionID, {
    text: 'inherited done',
    time: Date.now() + 1000,
  });
  mock.channel.push({ type: 'session.idle', data: { sessionID } });
  const result = await cmdPromise;
  assert.equal(result.structuredContent.status, 'succeeded');
  assert.equal(result.structuredContent.guardRejections.length, 1);
});

// ---------------------------------------------------------------------------
// Quota cooldown circuit-breaker skipping in opencode_batch
// ---------------------------------------------------------------------------

test('opencode_batch skips a cooling-down primary model straight to the fallback', async () => {
  clearModelCooldowns();
  try {
    recordModelCooldown('provA/m1#high', { retryAfterSeconds: 60, kind: 'quota_exceeded' });
    const mock = createMockBridge();
    const result = await callTool(
      'opencode_batch',
      {
        jobs: [
          {
            id: 'cool-job',
            prompt: 'p',
            model: 'provA/m1#high',
            fallbackModels: ['provB/m2'],
          },
        ],
        dir: '/tmp/batch-cooldown',
        waitSeconds: 0,
      },
      toolCtx(mock.bridge),
    );
    assert.equal(result.isError, false);
    const createModels = mock.calls
      .filter((c) => c.method === 'createSession')
      .map((c) => c.args[0].model);
    assert.deepEqual(createModels, [{ providerID: 'provB', id: 'm2' }]);
    const job = result.structuredContent.results[0];
    assert.equal(job.model, 'provB/m2');
    assert.ok(Array.isArray(job.fallbackAttempts));
    assert.ok(
      job.fallbackAttempts.some(
        (a) => a.skippedCooldown === true && a.model === 'provA/m1#high',
      ),
    );
    assert.equal(getModelCooldown('provA/m1#high') !== null, true);
  } finally {
    clearModelCooldowns();
  }
});

test('opencode_batch still tries primary/earliest-expiring when all candidates are cooling', async () => {
  clearModelCooldowns();
  try {
    recordModelCooldown('provA/m1', { retryAfterSeconds: 60 });
    recordModelCooldown('provB/m2', { retryAfterSeconds: 5 });
    const mock = createMockBridge();
    const result = await callTool(
      'opencode_batch',
      {
        jobs: [
          { id: 'all-cool', prompt: 'p', model: 'provA/m1', fallbackModels: ['provB/m2'] },
        ],
        dir: '/tmp/batch-all-cool',
        waitSeconds: 0,
      },
      toolCtx(mock.bridge),
    );
    assert.equal(result.isError, false);
    const createModels = mock.calls
      .filter((c) => c.method === 'createSession')
      .map((c) => c.args[0].model);
    assert.equal(createModels.length, 1);
    // Earliest-expiring fallback wins to avoid a deadlock.
    assert.deepEqual(createModels[0], { providerID: 'provB', id: 'm2' });

    // With equal cooldowns the primary is tried first.
    clearModelCooldowns();
    recordModelCooldown('provA/m1', { retryAfterSeconds: 60 });
    recordModelCooldown('provB/m2', { retryAfterSeconds: 60 });
    const mock2 = createMockBridge();
    await callTool(
      'opencode_batch',
      {
        jobs: [
          { id: 'tie', prompt: 'p', model: 'provA/m1', fallbackModels: ['provB/m2'] },
        ],
        dir: '/tmp/batch-tie',
        waitSeconds: 0,
      },
      toolCtx(mock2.bridge),
    );
    const primaryModels = mock2.calls
      .filter((c) => c.method === 'createSession')
      .map((c) => c.args[0].model);
    assert.deepEqual(primaryModels, [{ providerID: 'provA', id: 'm1' }]);
  } finally {
    clearModelCooldowns();
  }
});

test('opencode_run interrupts an orphaned session when switching to fallback after quota', async () => {
  clearModelCooldowns();
  try {
    let attempts = 0;
    const mock = createMockBridge({
      state: { active: {} },
      methods: {
        promptSession: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error('quota exceeded, retry after 9s'), {
              status: 429,
            });
          }
          return { id: 'msg_fb', time: { created: Date.now() } };
        },
      },
    });
    const result = await callTool(
      'opencode_run',
      {
        prompt: 'fallback after orphan',
        dir: '/tmp/work',
        model: 'provA/m1',
        fallbackModels: ['provB/m2'],
        waitSeconds: 0,
      },
      toolCtx(mock.bridge),
    );
    assert.equal(result.isError, false);
    const interruptCalls = mock.calls.filter((c) => c.method === 'interruptSession');
    assert.ok(interruptCalls.length >= 1);
    assert.equal(interruptCalls[0].args[0], 'ses_1');
    assert.deepEqual(interruptCalls[0].args[1], { resume: false });
  } finally {
    clearModelCooldowns();
  }
});
