import test from 'node:test';
import assert from 'node:assert/strict';

import {
  waitForSessions,
  maskSecrets,
  extractPartialTurn,
  buildProgressSnapshot,
  isSettledStatus,
} from '../src/wait-engine.js';
import { clearSessionMeta, recordSessionStart } from '../src/session-telemetry.js';
import { createMockBridge, idleMessages, waitFor } from './helpers.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --------------------------------------------------------------------------- //
// 1. Secret masking & partial-turn extraction
// --------------------------------------------------------------------------- //

test('maskSecrets masks common credential patterns while preserving other text', () => {
  assert.equal(maskSecrets('Bearer abc.def-123'), 'Bearer ***');
  assert.equal(maskSecrets('Basic dXNlcjpwYXNz'), 'Basic ***');
  assert.equal(maskSecrets('token=abc123'), 'token=***');
  assert.equal(maskSecrets('password=hunter2'), 'password=***');
  assert.equal(maskSecrets('passwd: s3cr3t'), 'passwd: ***');
  assert.equal(maskSecrets('secret=topsecret'), 'secret=***');
  assert.equal(maskSecrets('api_key=key123'), 'api_key=***');
  assert.equal(maskSecrets('apikey=key456'), 'apikey=***');
  assert.equal(maskSecrets('authorization: Bearer tok123'), 'authorization: ***');
  assert.equal(maskSecrets('password="my pass"'), 'password="***"');
  assert.equal(maskSecrets('{"api_key":"key999"}'), '{"api_key":"***"}');
  assert.equal(maskSecrets('using sk-abcdef123456 now'), 'using *** now');
  assert.equal(maskSecrets('ghp_abcd1234efgh'), '***');
  assert.equal(maskSecrets('ordinary command ls -la works fine'), 'ordinary command ls -la works fine');
  assert.equal(maskSecrets(null), '');
  assert.equal(maskSecrets(undefined), '');
});

test('maskSecrets masks multiple secrets in one string', () => {
  const masked = maskSecrets(
    'curl -H "Authorization: Bearer tok_abc" "https://x?token=abc123&api_key=key789"',
  );
  assert.equal(masked.includes('tok_abc'), false);
  assert.equal(masked.includes('abc123'), false);
  assert.equal(masked.includes('key789'), false);
  assert.ok(masked.includes('***'));
  assert.ok(masked.includes('Authorization: ***'));
});

test('extractPartialTurn returns partial text and tools without an idle marker', () => {
  const messages = [
    {
      id: 'm4',
      type: 'assistant',
      content: [
        { type: 'text', text: 'part one' },
        { type: 'text', text: 'part two' },
        { type: 'tool_use', name: 'bash' },
      ],
    },
    { id: 'm3', type: 'tool', name: 'read' },
    {
      id: 'm2',
      type: 'assistant',
      content: [
        { type: 'tool_call', name: 'grep' },
        { type: 'tool', name: 'bash' },
      ],
    },
    { id: 'm1', type: 'user', content: [{ type: 'text', text: 'hello' }] },
  ];
  const partial = extractPartialTurn(messages);
  assert.equal(partial.partialText, 'part one\npart two');
  assert.deepEqual(partial.completedTools, ['grep', 'bash', 'read']);
  assert.equal(partial.lastMessageID, 'm4');
});

test('extractPartialTurn handles empty and malformed inputs gracefully', () => {
  assert.deepEqual(extractPartialTurn([]), {
    partialText: '',
    completedTools: [],
    lastMessageID: null,
  });
  assert.deepEqual(extractPartialTurn(null), {
    partialText: '',
    completedTools: [],
    lastMessageID: null,
  });
  const partial = extractPartialTurn([
    { id: 'm2', type: 'assistant', content: [{ type: 'text', text: '' }] },
    {
      id: 'm1',
      type: 'assistant',
      content: [
        { type: 'text', text: 'earlier text' },
        { type: 'tool_use', tool: { name: 'edit' } },
      ],
    },
  ]);
  assert.equal(partial.partialText, 'earlier text');
  assert.deepEqual(partial.completedTools, ['edit']);
  assert.equal(partial.lastMessageID, 'm2');
});

test('buildProgressSnapshot computes fields and elapsed time', () => {
  const snapshot = buildProgressSnapshot(
    {
      currentTool: 'bash',
      lastToolSummary: 'bash: ls',
      currentStepStartedAt: 1000,
      stepsCompleted: 2,
      stepCount: 3,
      completedTools: ['grep', 'bash'],
      recentLogTail: ['step started'],
    },
    1750,
  );
  assert.deepEqual(snapshot, {
    currentTool: 'bash',
    lastToolSummary: 'bash: ls',
    lastCommandSnippet: null,
    elapsedInCurrentStepMs: 750,
    stepsCompleted: 2,
    stepCount: 3,
    completedTools: ['grep', 'bash'],
    recentLogTail: ['step started'],
  });

  assert.deepEqual(buildProgressSnapshot(undefined, 5000), {
    currentTool: null,
    lastToolSummary: null,
    lastCommandSnippet: null,
    elapsedInCurrentStepMs: 0,
    stepsCompleted: 0,
    stepCount: 0,
    completedTools: [],
    recentLogTail: [],
  });
});

// --------------------------------------------------------------------------- //
// 1b. Progress tracking during waitForSessions
// --------------------------------------------------------------------------- //

test('progress snapshot tracks steps, tools, masked summaries and tail during running wait', async () => {
  const mock = createMockBridge({
    state: { active: { ses_prog: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_prog'],
    waitSeconds: 0.35,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_prog' } });
  mock.channel.push({
    type: 'session.tool.started',
    data: {
      sessionID: 'ses_prog',
      tool: 'bash',
      command: 'curl -H "Authorization: Bearer topsecret123" https://example.test',
    },
  });
  mock.channel.push({
    type: 'session.tool.success',
    data: { sessionID: 'ses_prog', tool: 'bash' },
  });
  mock.channel.push({ type: 'session.step.ended', data: { sessionID: 'ses_prog' } });
  mock.channel.push({
    type: 'session.tool.called',
    data: { sessionID: 'ses_prog', tool: 'read', path: '/tmp/file.txt' },
  });

  const result = await promise;
  assert.equal(result.status, 'running');
  const snap = result.progressSnapshot;
  assert.ok(snap, 'running result includes progressSnapshot');
  assert.equal(snap.currentTool, 'read');
  assert.match(snap.lastToolSummary, /read/);
  assert.match(snap.lastToolSummary, /\/tmp\/file\.txt/);
  assert.ok(snap.lastToolSummary.length <= 160);
  assert.match(String(snap.lastCommandSnippet), /curl/);
  assert.equal(String(snap.lastCommandSnippet).includes('topsecret123'), false);
  assert.equal(snap.stepCount, 1);
  assert.equal(snap.stepsCompleted, 1);
  assert.deepEqual(snap.completedTools, ['bash']);
  assert.ok(snap.elapsedInCurrentStepMs >= 0);
  assert.ok(Array.isArray(snap.recentLogTail));
  assert.ok(snap.recentLogTail.length > 0 && snap.recentLogTail.length <= 10);
  assert.ok(snap.recentLogTail.some((line) => line.includes('step started')));
  assert.ok(snap.recentLogTail.some((line) => line.includes('read')));
  assert.equal(JSON.stringify(snap).includes('topsecret123'), false);
});

test('progress snapshot elapsedInCurrentStepMs is not reset by tool progress or step end', async () => {
  const mock = createMockBridge({
    state: { active: { ses_step: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_step'],
    waitSeconds: 0.3,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_step' } });
  await delay(120);
  mock.channel.push({
    type: 'session.tool.progress',
    data: { sessionID: 'ses_step', tool: 'bash' },
  });
  await delay(60);
  mock.channel.push({ type: 'session.step.ended', data: { sessionID: 'ses_step' } });

  const result = await promise;
  assert.equal(result.status, 'running');
  assert.equal(result.progressSnapshot.elapsedInCurrentStepMs, 0);
});

test('limitsBySession enforces per-session maxRunSeconds independently', async () => {
  const mock = createMockBridge({
    state: { active: { ses_fast: { type: 'running' }, ses_slow: { type: 'running' } } },
  });
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_fast', 'ses_slow'],
    waitSeconds: 0.25,
    heartbeatMs: 10000,
    reconcileMs: 10000,
    limitsBySession: {
      ses_fast: { maxRunSeconds: 0.05 },
      ses_slow: { maxRunSeconds: 10 },
    },
  });
  const fast = result.results.find((r) => r.sessionID === 'ses_fast');
  const slow = result.results.find((r) => r.sessionID === 'ses_slow');
  assert.equal(fast.status, 'interrupted');
  assert.match(String(fast.error), /maxRunSeconds/);
  assert.equal(slow.status, 'running');
});

test('isSettledStatus treats error as terminal', () => {
  for (const status of ['succeeded', 'failed', 'interrupted', 'error']) {
    assert.equal(isSettledStatus(status), true, status);
  }
  for (const status of ['running', 'permission_required', 'partial', '', null]) {
    assert.equal(isSettledStatus(status), false, String(status));
  }
});

test('maxSteps persists across waits and interrupts once exceeded', async () => {
  const sid = 'ses_steps_persist';
  clearSessionMeta(sid);
  recordSessionStart(sid, { startedAt: Date.now(), dir: '/tmp' });
  const mock = createMockBridge({
    state: { active: { [sid]: { type: 'running' } } },
  });
  const first = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sid],
    waitSeconds: 0.12,
    maxSteps: 1,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'session.step.started', data: { sessionID: sid } });
  const firstResult = await first;
  assert.equal(firstResult.status, 'running');
  assert.equal(firstResult.progressSnapshot.stepCount, 1);

  const second = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sid],
    waitSeconds: 1,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 1, 2000, 'second subscription');
  mock.channel.push({ type: 'session.step.started', data: { sessionID: sid } });
  const secondResult = await second;
  assert.equal(secondResult.status, 'interrupted');
  assert.equal(secondResult.interruptedReason, 'max_steps');
  assert.equal(secondResult.progressSnapshot.stepCount, 2);
  clearSessionMeta(sid);
});

test('maxRunSeconds keeps enforcing in the background after a short wait returns', async () => {
  const sid = 'ses_bg_limit';
  clearSessionMeta(sid);
  recordSessionStart(sid, { startedAt: Date.now(), dir: '/tmp' });
  const mock = createMockBridge({
    state: { active: { [sid]: { type: 'running' } } },
  });
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sid],
    waitSeconds: 0.05,
    maxRunSeconds: 0.12,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  assert.equal(result.status, 'running');
  await delay(220);
  assert.ok(
    mock.calls.some(
      (c) => c.method === 'interruptSession' && c.args[0] === sid,
    ),
    'background timer should interrupt the session',
  );
  clearSessionMeta(sid);
});

test('maxRunSeconds counts elapsed time since the session started across waits', async () => {
  const mock = createMockBridge({
    state: { active: { ses_old: { type: 'running' } } },
  });
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_old'],
    waitSeconds: 0.3,
    heartbeatMs: 10000,
    reconcileMs: 10000,
    maxRunSeconds: 10,
    startedAtBySession: { ses_old: Date.now() - 20_000 },
  });
  assert.equal(result.status, 'interrupted');
  assert.match(String(result.error), /maxRunSeconds/);
});

test('recentLogTail keeps only the last 10 entries and masks secrets', async () => {
  const mock = createMockBridge({
    state: { active: { ses_tail: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_tail'],
    waitSeconds: 0.3,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  for (let i = 1; i <= 12; i += 1) {
    mock.channel.push({
      type: 'session.status',
      data: { sessionID: 'ses_tail', status: `s${i} token=secret${i}` },
    });
  }
  const result = await promise;
  const tail = result.progressSnapshot.recentLogTail;
  assert.equal(tail.length, 10);
  assert.match(tail[0], /s3\b/);
  assert.match(tail[9], /s12\b/);
  assert.equal(tail.join('\n').includes('secret12'), false);
  assert.ok(tail.every((line) => line.includes('token=***')));
});

test('lastToolSummary is masked and capped at 160 characters', async () => {
  const mock = createMockBridge({
    state: { active: { ses_cap: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_cap'],
    waitSeconds: 0.2,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({
    type: 'session.tool.started',
    data: { sessionID: 'ses_cap', tool: 'bash', command: `echo ${'a'.repeat(300)} password=leakme` },
  });
  const result = await promise;
  const summary = result.progressSnapshot.lastToolSummary;
  assert.ok(summary.startsWith('bash:'));
  assert.equal(summary.length, 160);
  assert.equal(summary.includes('leakme'), false);
});

test('permission_required result includes progressSnapshot', async () => {
  const perm = {
    id: 'perm_snap',
    sessionID: 'ses_perm_snap',
    action: 'shell',
    resources: ['ls'],
  };
  const mock = createMockBridge({
    state: { active: { ses_perm_snap: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_perm_snap'],
    waitSeconds: 3,
    permissionPolicy: 'ask',
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  const result = await promise;
  assert.equal(result.status, 'permission_required');
  assert.ok(result.progressSnapshot);
  assert.equal(result.progressSnapshot.currentTool, null);
  assert.deepEqual(result.progressSnapshot.completedTools, []);
});

test('waitSeconds=0 running result includes an empty progressSnapshot', async () => {
  const mock = createMockBridge();
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_zero_snap'],
    waitSeconds: 0,
  });
  assert.equal(result.status, 'running');
  assert.deepEqual(result.progressSnapshot, {
    currentTool: null,
    lastToolSummary: null,
    lastCommandSnippet: null,
    elapsedInCurrentStepMs: 0,
    stepsCompleted: 0,
    stepCount: 0,
    completedTools: [],
    recentLogTail: [],
  });
});

// --------------------------------------------------------------------------- //
// 2. Active execution limits
// --------------------------------------------------------------------------- //

test('maxRunSeconds interrupts the session and returns partial turn data', async () => {
  const mock = createMockBridge({
    state: {
      active: { ses_lim: { type: 'running' } },
      messages: {
        ses_lim: [
          {
            id: 'm_asst',
            type: 'assistant',
            content: [
              { type: 'text', text: 'partial output' },
              { type: 'tool_use', name: 'read' },
            ],
          },
          { id: 'm_user', type: 'user', content: [{ type: 'text', text: 'go' }] },
        ],
      },
    },
  });
  const started = Date.now();
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_lim'],
    waitSeconds: 5,
    maxRunSeconds: 0.08,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({
    type: 'session.tool.success',
    data: { sessionID: 'ses_lim', tool: 'bash' },
  });
  await delay(10);
  const result = await promise;
  assert.ok(Date.now() - started < 1500, 'maxRunSeconds should resolve quickly');
  assert.equal(result.status, 'interrupted');
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.interruptedReason, 'max_run_seconds');
  assert.equal(result.text, 'partial output');
  assert.equal(result.partialText, 'partial output');
  assert.deepEqual(result.completedTools, ['bash', 'read']);
  assert.equal(result.lastMessageID, 'm_asst');
  assert.equal(result.hint, null);
  assert.match(String(result.error), /maxRunSeconds/);
  assert.equal(result.lastActivity, 'tool: bash');
  assert.ok(result.progressSnapshot);

  const interruptCall = mock.calls.find((c) => c.method === 'interruptSession');
  assert.ok(interruptCall);
  assert.deepEqual(interruptCall.args, ['ses_lim', { resume: false }]);
  const msgCall = mock.calls.filter((c) => c.method === 'getMessages').at(-1);
  assert.equal(msgCall.args[0], 'ses_lim');
  assert.equal(msgCall.args[1].order, 'desc');
  assert.equal(msgCall.args[1].limit, 20);
});

test('idleTimeoutSeconds interrupts a session with no events', async () => {
  const mock = createMockBridge({
    state: {
      active: { ses_idle_limit: { type: 'running' } },
      messages: {
        ses_idle_limit: [
          {
            id: 'm_idle_partial',
            type: 'assistant',
            content: [{ type: 'text', text: 'still working' }],
          },
        ],
      },
    },
  });
  const started = Date.now();
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_idle_limit'],
    waitSeconds: 5,
    idleTimeoutSeconds: 0.12,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  const result = await promise;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 100, `resolved too early at ${elapsed}ms`);
  assert.ok(elapsed < 1500, `resolved too late at ${elapsed}ms`);
  assert.equal(result.status, 'interrupted');
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.interruptedReason, 'idle_timeout');
  assert.equal(result.text, 'still working');
  assert.equal(result.partialText, 'still working');
  assert.equal(result.lastMessageID, 'm_idle_partial');
  assert.match(String(result.error), /idleTimeoutSeconds/);
  assert.deepEqual(result.completedTools, []);
});

test('idleTimeoutSeconds resets when a session event arrives', async () => {
  const mock = createMockBridge({
    state: { active: { ses_idle_reset: { type: 'running' } } },
  });
  const started = Date.now();
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_idle_reset'],
    waitSeconds: 5,
    idleTimeoutSeconds: 0.15,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  await delay(90);
  mock.channel.push({
    type: 'session.step.started',
    data: { sessionID: 'ses_idle_reset' },
  });
  const result = await promise;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 190, `idle timer was not reset (elapsed ${elapsed}ms)`);
  assert.equal(result.status, 'interrupted');
  assert.equal(result.interruptedReason, 'idle_timeout');
});

test('maxSteps interrupts after the configured number of steps is exceeded', async () => {
  const mock = createMockBridge({
    state: {
      active: { ses_steps: { type: 'running' } },
      messages: {
        ses_steps: [
          {
            id: 'm_step_asst',
            type: 'assistant',
            content: [{ type: 'text', text: 'looping' }],
          },
        ],
      },
    },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_steps'],
    waitSeconds: 2,
    maxSteps: 2,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_steps' } });
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_steps' } });
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_steps' } });
  const result = await promise;
  assert.equal(result.status, 'interrupted');
  assert.equal(result.interruptedReason, 'max_steps');
  assert.equal(result.text, 'looping');
  assert.match(String(result.error), /maxSteps/);
  assert.equal(result.progressSnapshot.stepCount, 3);
  assert.equal(result.progressSnapshot.stepsCompleted, 0);
  assert.equal(mock.calls.filter((c) => c.method === 'interruptSession').length, 1);
});

test('maxSteps below the limit keeps the session running until timeout', async () => {
  const mock = createMockBridge({
    state: { active: { ses_steps_ok: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_steps_ok'],
    waitSeconds: 0.15,
    maxSteps: 3,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_steps_ok' } });
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_steps_ok' } });
  const result = await promise;
  assert.equal(result.status, 'running');
  assert.equal(result.progressSnapshot.stepCount, 2);
  assert.equal(mock.calls.some((c) => c.method === 'interruptSession'), false);
});

test('enforceLimit is best-effort when interruptSession/getMessages throw', async () => {
  const mock = createMockBridge({
    state: { active: { ses_err_limit: { type: 'running' } } },
    methods: {
      interruptSession: async () => {
        throw new Error('interrupt failed');
      },
      getMessages: async () => {
        throw new Error('messages failed');
      },
    },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_err_limit'],
    waitSeconds: 2,
    maxSteps: 1,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_err_limit' } });
  mock.channel.push({ type: 'session.step.started', data: { sessionID: 'ses_err_limit' } });
  const result = await promise;
  assert.equal(result.status, 'interrupted');
  assert.equal(result.interruptedReason, 'max_steps');
  assert.equal(result.text, '');
  assert.equal(result.partialText, '');
  assert.deepEqual(result.completedTools, []);
  assert.equal(result.lastMessageID, null);
  assert.ok(result.progressSnapshot);
});

test('maxRunSeconds timer is cleared after normal completion', async () => {
  const mock = createMockBridge({
    state: { active: { ses_clean: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_clean'],
    waitSeconds: 2,
    maxRunSeconds: 0.12,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_clean = idleMessages('ses_clean', { text: 'finished early', time: 9000 });
  mock.channel.push({ type: 'session.idle', data: { sessionID: 'ses_clean' } });
  const result = await promise;
  assert.equal(result.status, 'succeeded');
  assert.equal(result.text, 'finished early');
  await delay(200);
  assert.equal(mock.calls.some((c) => c.method === 'interruptSession'), false);
});

// --------------------------------------------------------------------------- //
// 3. Permission evaluator hook
// --------------------------------------------------------------------------- //

test('permissionEvaluator rejects permission and records guardRejections', async () => {
  const evaluatorCalls = [];
  const perm = {
    id: 'perm_guard',
    sessionID: 'ses_guard',
    action: 'shell',
    resources: ['rm -rf /'],
    message: 'danger',
  };
  const mock = createMockBridge({
    state: { active: { ses_guard: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_guard'],
    waitSeconds: 3,
    permissionPolicy: 'once',
    permissionEvaluator: (p, sid) => {
      evaluatorCalls.push({ p, sid });
      if (p.action === 'shell') return { decision: 'reject', reason: 'readonly profile' };
      return { decision: 'once' };
    },
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.permissions.ses_guard = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () => mock.calls.some((c) => c.method === 'replyPermission'),
    2000,
    'replyPermission call',
  );
  const reply = mock.calls.find((c) => c.method === 'replyPermission');
  assert.deepEqual(reply.args, ['ses_guard', 'perm_guard', 'reject']);
  assert.ok(evaluatorCalls.length >= 1);
  assert.equal(evaluatorCalls[0].sid, 'ses_guard');
  assert.equal(evaluatorCalls[0].p.action, 'shell');

  mock.state.permissions.ses_guard = [];
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_guard = idleMessages('ses_guard', { text: 'safe done', time: 9000 });
  mock.channel.push({ type: 'session.idle', data: { sessionID: 'ses_guard' } });
  const result = await promise;
  assert.equal(result.status, 'succeeded');
  assert.equal(result.text, 'safe done');
  assert.deepEqual(result.guardRejections, [
    {
      id: 'perm_guard',
      action: 'shell',
      resources: ['rm -rf /'],
      reason: 'readonly profile',
    },
  ]);
  assert.equal(mock.calls.filter((c) => c.method === 'replyPermission').length, 1);
});

for (const decision of ['once', 'always']) {
  test(`permissionEvaluator ${decision} overrides policy ask and replies once`, async () => {
    const perm = {
      id: `perm_eval_${decision}`,
      sessionID: 'ses_eval',
      action: 'edit',
      resources: ['file.js'],
    };
    const mock = createMockBridge({
      state: { active: { ses_eval: { type: 'running' } } },
    });
    const promise = waitForSessions({
      bridge: mock.bridge,
      sessionIDs: ['ses_eval'],
      waitSeconds: 3,
      permissionPolicy: 'ask',
      permissionEvaluator: () => ({ decision }),
    });
    await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
    mock.state.permissions.ses_eval = [perm];
    mock.channel.push({ type: 'permission.asked', data: { ...perm } });
    await waitFor(
      () => mock.calls.some((c) => c.method === 'replyPermission'),
      2000,
      'replyPermission call',
    );
    const reply = mock.calls.find((c) => c.method === 'replyPermission');
    assert.deepEqual(reply.args, ['ses_eval', `perm_eval_${decision}`, decision]);

    mock.state.permissions.ses_eval = [];
    mock.state.active = {};
    mock.state.inbox = {};
    mock.state.messages.ses_eval = idleMessages('ses_eval', { text: `ok-${decision}`, time: 9000 });
    mock.channel.push({ type: 'session.idle', data: { sessionID: 'ses_eval' } });
    const result = await promise;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.guardRejections, undefined);
    assert.equal(mock.calls.filter((c) => c.method === 'replyPermission').length, 1);
  });
}

test('permissionEvaluator ask settles permission_required without replying', async () => {
  const perm = {
    id: 'perm_eval_ask',
    sessionID: 'ses_eval_ask',
    action: 'shell',
    resources: ['ls'],
  };
  const mock = createMockBridge({
    state: { active: { ses_eval_ask: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_eval_ask'],
    waitSeconds: 3,
    permissionPolicy: 'always',
    permissionEvaluator: () => ({ decision: 'ask' }),
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  const result = await promise;
  assert.equal(result.status, 'permission_required');
  assert.equal(result.pendingPermissions.length, 1);
  assert.equal(result.pendingPermissions[0].id, 'perm_eval_ask');
  assert.ok(result.progressSnapshot);
  assert.equal(mock.calls.some((c) => c.method === 'replyPermission'), false);
});

test('permissionEvaluator applies to pending permissions discovered by runCheck', async () => {
  const perm = {
    id: 'perm_scan',
    sessionID: 'ses_scan',
    action: 'write',
    resources: ['/etc/passwd'],
  };
  const mock = createMockBridge({
    state: {
      active: {},
      permissions: { ses_scan: [perm] },
      messages: {},
    },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_scan'],
    waitSeconds: 3,
    permissionPolicy: 'always',
    permissionEvaluator: (p) =>
      p.action === 'write' ? { decision: 'reject', reason: 'write blocked' } : null,
  });
  await waitFor(
    () => mock.calls.some((c) => c.method === 'replyPermission'),
    2000,
    'replyPermission call',
  );
  const reply = mock.calls.find((c) => c.method === 'replyPermission');
  assert.deepEqual(reply.args, ['ses_scan', 'perm_scan', 'reject']);

  mock.state.permissions.ses_scan = [];
  mock.state.inbox = {};
  mock.state.messages.ses_scan = idleMessages('ses_scan', { text: 'done safe', time: 9000 });
  mock.channel.push({ type: 'session.idle', data: { sessionID: 'ses_scan' } });
  const result = await promise;
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.guardRejections, [
    {
      id: 'perm_scan',
      action: 'write',
      resources: ['/etc/passwd'],
      reason: 'write blocked',
    },
  ]);
  assert.equal(mock.calls.filter((c) => c.method === 'replyPermission').length, 1);
});

test('permissionEvaluator ask in runCheck settles permission_required', async () => {
  const perm = {
    id: 'perm_scan_ask',
    sessionID: 'ses_scan_ask',
    action: 'shell',
    resources: ['ls'],
  };
  const mock = createMockBridge({
    state: {
      active: {},
      permissions: { ses_scan_ask: [perm] },
      messages: {},
    },
  });
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_scan_ask'],
    waitSeconds: 3,
    permissionPolicy: 'always',
    permissionEvaluator: () => ({ decision: 'ask' }),
  });
  assert.equal(result.status, 'permission_required');
  assert.equal(result.pendingPermissions.length, 1);
  assert.equal(result.pendingPermissions[0].id, 'perm_scan_ask');
  assert.equal(mock.calls.some((c) => c.method === 'replyPermission'), false);
});

test('permissionEvaluator null and throwing fall back to permissionPolicy', async () => {
  for (const makeEvaluator of [
    () => () => null,
    () => () => {
      throw new Error('evaluator broke');
    },
  ]) {
    const perm = {
      id: `perm_fallback_${Math.random().toString(36).slice(2)}`,
      sessionID: 'ses_fallback',
      action: 'shell',
      resources: ['ls'],
    };
    const mock = createMockBridge({
      state: { active: { ses_fallback: { type: 'running' } } },
    });
    const promise = waitForSessions({
      bridge: mock.bridge,
      sessionIDs: ['ses_fallback'],
      waitSeconds: 3,
      permissionPolicy: 'reject',
      permissionEvaluator: makeEvaluator(),
    });
    await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
    mock.state.permissions.ses_fallback = [perm];
    mock.channel.push({ type: 'permission.asked', data: { ...perm } });
    await waitFor(
      () => mock.calls.some((c) => c.method === 'replyPermission'),
      2000,
      'replyPermission call',
    );
    const reply = mock.calls.find((c) => c.method === 'replyPermission');
    assert.deepEqual(reply.args, ['ses_fallback', perm.id, 'reject']);

    mock.state.permissions.ses_fallback = [];
    mock.state.active = {};
    mock.state.inbox = {};
    mock.state.messages.ses_fallback = idleMessages('ses_fallback', { text: 'done', time: 9000 });
    mock.channel.push({ type: 'session.idle', data: { sessionID: 'ses_fallback' } });
    const result = await promise;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.guardRejections.length, 1);
    assert.equal(result.guardRejections[0].reason, null);
  }
});

test('guardRejections is included on a running timeout result', async () => {
  const perm = {
    id: 'perm_run_rej',
    sessionID: 'ses_run_rej',
    action: 'shell',
    resources: ['rm'],
  };
  const mock = createMockBridge({
    state: { active: { ses_run_rej: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_run_rej'],
    waitSeconds: 0.2,
    permissionPolicy: 'once',
    permissionEvaluator: () => ({ decision: 'reject', reason: 'blocked' }),
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () => mock.calls.some((c) => c.method === 'replyPermission'),
    2000,
    'replyPermission call',
  );
  const result = await promise;
  assert.equal(result.status, 'running');
  assert.deepEqual(result.guardRejections, [
    { id: 'perm_run_rej', action: 'shell', resources: ['rm'], reason: 'blocked' },
  ]);
  assert.ok(result.progressSnapshot);
});

// --------------------------------------------------------------------------- //
// 4. returnOnFirstDone
// --------------------------------------------------------------------------- //

test('returnOnFirstDone resolves when the first session settles and leaves others running', async () => {
  const mock = createMockBridge({
    state: {
      active: {
        ses_first: { type: 'running' },
        ses_second: { type: 'running' },
      },
    },
  });
  const started = Date.now();
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_first', 'ses_second'],
    waitSeconds: 5,
    returnOnFirstDone: true,
    labels: { ses_first: 'first', ses_second: 'second' },
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = { ses_second: { type: 'running' } };
  mock.state.inbox = {};
  mock.state.messages.ses_first = idleMessages('ses_first', { text: 'first done', time: 9000 });
  mock.channel.push({ type: 'session.idle', data: { sessionID: 'ses_first' } });
  const result = await promise;
  assert.ok(Date.now() - started < 1500, 'should resolve on first done');
  assert.equal(result.status, 'partial');
  assert.equal(result.results.length, 2);
  const first = result.results.find((r) => r.sessionID === 'ses_first');
  const second = result.results.find((r) => r.sessionID === 'ses_second');
  assert.equal(first.status, 'succeeded');
  assert.equal(first.text, 'first done');
  assert.equal(first.label, 'first');
  assert.equal(second.status, 'running');
  assert.equal(second.label, 'second');
  assert.ok(second.progressSnapshot);
  assert.equal(result.summary.succeeded, 1);
  assert.equal(result.summary.running, 1);
});

test('multi wait without returnOnFirstDone keeps waiting until all sessions settle', async () => {
  const mock = createMockBridge({
    state: {
      active: {
        ses_wait_a: { type: 'running' },
        ses_wait_b: { type: 'running' },
      },
    },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_wait_a', 'ses_wait_b'],
    waitSeconds: 0.2,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = { ses_wait_b: { type: 'running' } };
  mock.state.inbox = {};
  mock.state.messages.ses_wait_a = idleMessages('ses_wait_a', { text: 'a done', time: 9000 });
  mock.channel.push({ type: 'session.idle', data: { sessionID: 'ses_wait_a' } });
  const result = await promise;
  assert.equal(result.status, 'partial');
  assert.ok(result.elapsedMs >= 150, `returned early at ${result.elapsedMs}ms`);
  const a = result.results.find((r) => r.sessionID === 'ses_wait_a');
  const b = result.results.find((r) => r.sessionID === 'ses_wait_b');
  assert.equal(a.status, 'succeeded');
  assert.equal(a.text, 'a done');
  assert.equal(b.status, 'running');
  assert.ok(b.progressSnapshot);
});

test('returnOnFirstDone also resolves when the first session interrupts via a limit', async () => {
  const mock = createMockBridge({
    state: {
      active: {
        ses_lim_first: { type: 'running' },
        ses_lim_second: { type: 'running' },
      },
      messages: {
        ses_lim_first: [
          {
            id: 'm_lim_partial',
            type: 'assistant',
            content: [{ type: 'text', text: 'partial first' }],
          },
        ],
        ses_lim_second: [
          {
            id: 'm_lim_partial_second',
            type: 'assistant',
            content: [{ type: 'text', text: 'partial first' }],
          },
        ],
      },
    },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_lim_first', 'ses_lim_second'],
    waitSeconds: 5,
    maxRunSeconds: 0.08,
    returnOnFirstDone: true,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  const result = await promise;
  assert.equal(result.status, 'partial');
  const results = result.results;
  const interrupted = results.filter((r) => r.status === 'interrupted');
  const running = results.filter((r) => r.status === 'running');
  // Both may settle simultaneously because maxRunSeconds fires at the same time;
  // either way, every settled interrupted result carries partial turn data.
  assert.ok(interrupted.length >= 1);
  for (const r of interrupted) {
    assert.equal(r.interruptedReason, 'max_run_seconds');
    assert.equal(r.partialText, 'partial first');
  }
  for (const r of running) {
    assert.ok(r.progressSnapshot);
  }
});

// --------------------------------------------------------------------------- //
// 5. approvedPermissions audit log
// --------------------------------------------------------------------------- //

test('auto-approved permission is recorded in approvedPermissions with masked target', async () => {
  const perm = {
    id: 'perm_audit_once',
    sessionID: 'ses_audit',
    action: 'shell',
    resources: ['curl -H "authorization: Bearer topsecret" https://example.test'],
    message: 'run curl?',
  };
  const mock = createMockBridge({
    state: { active: { ses_audit: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_audit'],
    waitSeconds: 3,
    permissionPolicy: 'once',
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.permissions.ses_audit = [perm];
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () => mock.calls.some((c) => c.method === 'replyPermission'),
    2000,
    'replyPermission call',
  );
  assert.deepEqual(
    mock.calls.find((c) => c.method === 'replyPermission').args,
    ['ses_audit', 'perm_audit_once', 'once'],
  );

  mock.state.permissions.ses_audit = [];
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages.ses_audit = idleMessages('ses_audit', { text: 'ok', time: 9000 });
  mock.channel.push({ type: 'session.idle', data: { sessionID: 'ses_audit' } });
  const result = await promise;
  assert.equal(result.status, 'succeeded');
  assert.ok(Array.isArray(result.approvedPermissions));
  assert.equal(result.approvedPermissions.length, 1);
  const entry = result.approvedPermissions[0];
  assert.equal(entry.id, 'perm_audit_once');
  assert.equal(entry.tool, 'shell');
  assert.equal(entry.decision, 'once');
  assert.equal(typeof entry.timestamp, 'number');
  assert.match(entry.target, /authorization: \*\*\*/);
  assert.ok(!entry.target.includes('topsecret'));
});

test('approvedPermissions is included on running timeout results after auto-approval', async () => {
  const perm = {
    id: 'perm_audit_always',
    sessionID: 'ses_audit_running',
    action: 'edit',
    resources: ['src/app.js'],
    message: 'edit?',
  };
  const mock = createMockBridge({
    state: { active: { ses_audit_running: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_audit_running'],
    waitSeconds: 0.25,
    permissionPolicy: 'ask',
    permissionEvaluator: () => ({ decision: 'always' }),
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({ type: 'permission.asked', data: { ...perm } });
  await waitFor(
    () => mock.calls.some((c) => c.method === 'replyPermission'),
    2000,
    'replyPermission call',
  );
  const result = await promise;
  assert.equal(result.status, 'running');
  assert.ok(Array.isArray(result.approvedPermissions));
  assert.equal(result.approvedPermissions.length, 1);
  assert.equal(result.approvedPermissions[0].id, 'perm_audit_always');
  assert.equal(result.approvedPermissions[0].decision, 'always');
  assert.equal(result.approvedPermissions[0].target, 'src/app.js');
});

// --------------------------------------------------------------------------- //
// 6. performReply retry semantics & transient check-error tolerance
// --------------------------------------------------------------------------- //

test('performReply retries after transient replyPermission failure without recording duplicates', async () => {
  for (const scenario of [
    { decision: 'once', expectApproved: true },
    { decision: 'reject', expectApproved: false },
  ]) {
    const sessionID = `ses_reply_${scenario.decision}`;
    const perm = {
      id: `perm_retry_${scenario.decision}`,
      sessionID,
      action: 'shell',
      resources: ['ls'],
    };
    let attempts = 0;
    const mock = createMockBridge({
      state: { active: { [sessionID]: { type: 'running' } } },
      methods: {
        replyPermission: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('transient reply failure');
          return { ok: true };
        },
      },
    });
    const promise = waitForSessions({
      bridge: mock.bridge,
      sessionIDs: [sessionID],
      waitSeconds: 0.5,
      permissionPolicy: scenario.decision,
      reconcileMs: 50,
      heartbeatMs: 10000,
    });
    await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
    mock.state.permissions[sessionID] = [perm];
    mock.channel.push({ type: 'permission.asked', data: { ...perm } });
    await waitFor(() => attempts >= 2, 1500, 'second replyPermission attempt');

    mock.state.permissions[sessionID] = [];
    mock.state.active = {};
    mock.state.inbox = {};
    mock.state.messages[sessionID] = idleMessages(sessionID, {
      text: 'reply recovered',
      time: Date.now(),
    });
    mock.channel.push({ type: 'session.idle', data: { sessionID } });
    const result = await promise;
    assert.equal(result.status, 'succeeded', scenario.decision);
    assert.equal(result.text, 'reply recovered', scenario.decision);
    assert.equal(
      mock.calls.filter((c) => c.method === 'replyPermission').length,
      2,
      scenario.decision,
    );
    if (scenario.expectApproved) {
      assert.equal(result.approvedPermissions.length, 1);
      assert.equal(result.approvedPermissions[0].id, perm.id);
      assert.equal(result.guardRejections, undefined);
    } else {
      assert.equal(result.approvedPermissions.length, 0);
      assert.equal(result.guardRejections.length, 1);
      assert.equal(result.guardRejections[0].id, perm.id);
      assert.equal(result.guardRejections[0].reason, null);
    }
  }
});

test('runCheck survives a transient getActiveSessions failure and still settles succeeded', async () => {
  let activeCalls = 0;
  const sessionID = 'ses_transient_active';
  const mock = createMockBridge({
    state: { active: { [sessionID]: { type: 'running' } } },
    methods: {
      getActiveSessions: async () => {
        activeCalls += 1;
        if (activeCalls === 1) throw new Error('ECONNRESET transient');
        return mock.state.active;
      },
    },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sessionID],
    waitSeconds: 2,
    reconcileMs: 40,
    heartbeatMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.state.active = {};
  mock.state.inbox = {};
  mock.state.messages[sessionID] = idleMessages(sessionID, {
    text: 'recovered',
    time: Date.now(),
  });
  mock.channel.push({ type: 'session.idle', data: { sessionID } });
  const result = await promise;
  assert.equal(result.status, 'succeeded');
  assert.equal(result.text, 'recovered');
  assert.ok(activeCalls >= 2);
});

test('runCheck survives transient getInbox failure and settles on next reconcile', async () => {
  let inboxCalls = 0;
  const sessionID = 'ses_transient_inbox';
  const mock = createMockBridge({
    state: { active: {} },
    methods: {
      getInbox: async (sid) => {
        inboxCalls += 1;
        if (inboxCalls === 1) throw new Error('ECONNRESET inbox');
        return mock.state.inbox[sid] ?? [];
      },
    },
  });
  mock.state.messages[sessionID] = idleMessages(sessionID, {
    text: 'inbox recovered',
    time: Date.now(),
  });
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sessionID],
    waitSeconds: 1,
    reconcileMs: 30,
    heartbeatMs: 10000,
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.text, 'inbox recovered');
  assert.ok(inboxCalls >= 2);
});

test('runCheck settles status=error only after 3 consecutive transient failures', async () => {
  let activeCalls = 0;
  const sessionID = 'ses_persistent_fail';
  const mock = createMockBridge({
    state: { active: { [sessionID]: { type: 'running' } } },
    methods: {
      getActiveSessions: async () => {
        activeCalls += 1;
        throw new Error('ECONNRESET persistent');
      },
    },
  });
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sessionID],
    waitSeconds: 2,
    reconcileMs: 25,
    heartbeatMs: 10000,
  });
  assert.equal(result.status, 'error');
  assert.match(String(result.error), /ECONNRESET persistent/);
  assert.ok(activeCalls >= 3, `expected at least 3 check attempts, got ${activeCalls}`);
});

test('fatal 404 check error settles status=error immediately on attempt 1', async () => {
  let activeCalls = 0;
  const sessionID = 'ses_fatal_404';
  const mock = createMockBridge({
    state: { active: { [sessionID]: { type: 'running' } } },
    methods: {
      getActiveSessions: async () => {
        activeCalls += 1;
        throw Object.assign(new Error('session not found'), { status: 404 });
      },
    },
  });
  const started = Date.now();
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sessionID],
    waitSeconds: 3,
    reconcileMs: 10000,
    heartbeatMs: 10000,
  });
  assert.equal(result.status, 'error');
  assert.match(String(result.error), /not found|404/);
  assert.equal(activeCalls, 1);
  assert.ok(Date.now() - started < 1000, 'fatal error must not wait for retries/reconcile');
});

test('transient check failure triggers a fast recheck and recovers within a short wait', async () => {
  let activeCalls = 0;
  const sessionID = 'ses_fast_recheck_recover';
  const mock = createMockBridge({
    state: { active: {} },
    methods: {
      getActiveSessions: async () => {
        activeCalls += 1;
        if (activeCalls === 1) throw new Error('ECONNRESET transient');
        return mock.state.active;
      },
    },
  });
  mock.state.messages[sessionID] = idleMessages(sessionID, {
    text: 'recovered fast',
    time: Date.now(),
  });
  const started = Date.now();
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sessionID],
    waitSeconds: 1.5,
    reconcileMs: 10000,
    heartbeatMs: 10000,
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.text, 'recovered fast');
  assert.ok(activeCalls >= 2);
  assert.ok(Date.now() - started < 1400, 'fast recheck should settle well before wait timeout');
});

test('persistent transient errors settle via fast rechecks within ~1.5s under default reconcile', async () => {
  let activeCalls = 0;
  const sessionID = 'ses_fast_recheck_error';
  const mock = createMockBridge({
    state: { active: { [sessionID]: { type: 'running' } } },
    methods: {
      getActiveSessions: async () => {
        activeCalls += 1;
        throw new Error('ECONNRESET persistent');
      },
    },
  });
  const started = Date.now();
  const result = await waitForSessions({
    bridge: mock.bridge,
    sessionIDs: [sessionID],
    waitSeconds: 5,
    reconcileMs: 10000,
    heartbeatMs: 10000,
  });
  assert.equal(result.status, 'error');
  assert.match(String(result.error), /ECONNRESET persistent/);
  assert.ok(activeCalls >= 3);
  assert.ok(Date.now() - started < 1800, 'persistent transient errors should settle quickly');
});
