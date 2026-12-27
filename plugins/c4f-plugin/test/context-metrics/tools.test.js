import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_METRIC_TOOL,
  CONTEXT_STATUS_TOOL,
  CONTEXT_METRIC_DESCRIPTION,
  CONTEXT_STATUS_DESCRIPTION,
  CONTEXT_METRIC_INPUT,
  CONTEXT_STATUS_INPUT,
} from '../../src/modules/context-metrics/schema.js';
import { registerContextMetricsTools } from '../../src/modules/context-metrics/tools.js';

function rawMessage({
  id,
  created,
  firstToken,
  streamed,
  completed,
  input = 0,
  output = 0,
  reasoning = 0,
  cacheRead = 0,
  cacheWrite = 0,
  tokens = true,
}) {
  const time = { created };
  if (firstToken !== undefined) time.firstToken = firstToken;
  if (streamed !== undefined) time.streamed = streamed;
  if (completed !== undefined) time.completed = completed;
  const message = { id, type: 'assistant', time };
  if (tokens) {
    message.tokens = {
      input,
      output,
      reasoning,
      cache: { read: cacheRead, write: cacheWrite },
    };
  }
  return message;
}

function fixture() {
  const models = [
    { id: 'm1', providerID: 'p1', limit: { context: 4000, output: 1000 } },
  ];
  const sessions = new Map([
    ['ses_primary', { id: 'ses_primary', model: { id: 'm1', providerID: 'p1' } }],
    ['ses_child', { id: 'ses_child', parentID: 'ses_primary', model: { id: 'm1', providerID: 'p1' } }],
  ]);
  const messages = new Map([
    ['ses_primary', [
      rawMessage({
        id: 'p1', created: 1000, firstToken: 1200, completed: 2200,
        input: 400, output: 100, reasoning: 50, cacheRead: 800,
      }),
      rawMessage({
        id: 'p2', created: 3000, firstToken: 3200, completed: 4200,
        input: 200, output: 200, reasoning: 100, cacheRead: 1000,
      }),
      rawMessage({
        id: 'p3', created: 5000, firstToken: 5200, tokens: false,
      }),
    ]],
    ['ses_child', [
      rawMessage({
        id: 'c1', created: 7000, firstToken: 7100, completed: 7600,
        input: 100, output: 30, reasoning: 20, cacheRead: 700, cacheWrite: 100,
      }),
    ]],
  ]);
  return { models, sessions, messages };
}

function createFakeApi({ models, sessions, messages }) {
  const calls = [];
  return {
    calls,
    async getSession(sessionID) {
      calls.push({ method: 'getSession', sessionID });
      const info = sessions.get(sessionID);
      if (!info) throw new Error(`session not found: ${sessionID}`);
      return info;
    },
    async listModels() {
      calls.push({ method: 'listModels' });
      return models;
    },
    async listRecentAssistantMessages(sessionID, limit = 2) {
      calls.push({ method: 'listRecentAssistantMessages', sessionID, limit });
      const list = messages.get(sessionID);
      if (!list) throw new Error(`messages not found: ${sessionID}`);
      return [...list].reverse().slice(0, limit);
    },
    async listMessages(sessionID, options = {}) {
      calls.push({ method: 'listMessages', sessionID, options });
      const list = messages.get(sessionID);
      if (!list) throw new Error(`messages not found: ${sessionID}`);
      return [...list];
    },
  };
}

async function harness(overrides = {}) {
  const data = { ...fixture(), ...overrides };
  const api = createFakeApi(data);
  const tools = [];
  let disposeCalls = 0;
  const modelCalls = { count: 0 };
  const ctx = {
    tool: {
      transform: async (callback) => {
        callback({ add(tool) { tools.push(tool); } });
        return {
          dispose: async () => {
            disposeCalls += 1;
          },
        };
      },
    },
    session: {
      get: async ({ sessionID }) => {
        const info = data.sessions.get(sessionID);
        if (!info) throw new Error(`ctx session not found: ${sessionID}`);
        return info;
      },
    },
    model: {
      list: async () => {
        modelCalls.count += 1;
        return { data: data.models };
      },
    },
  };
  const registration = await registerContextMetricsTools({
    ctx,
    options: { maxSessions: 32, ...(overrides.options ?? {}) },
    api,
  });
  return {
    api,
    data,
    tools,
    byName: Object.fromEntries(tools.map((tool) => [tool.name, tool])),
    modelCalls,
    registration,
    get disposeCalls() {
      return disposeCalls;
    },
  };
}

test('tool schemas stay small and names are stable', () => {
  const bytes = CONTEXT_STATUS_DESCRIPTION.length
    + JSON.stringify(CONTEXT_STATUS_INPUT).length
    + CONTEXT_METRIC_DESCRIPTION.length
    + JSON.stringify(CONTEXT_METRIC_INPUT).length;
  assert.ok(bytes < 1000, `combined tool description+schema should be small, got ${bytes}`);
  assert.equal(CONTEXT_STATUS_TOOL, 'context_status');
  assert.equal(CONTEXT_METRIC_TOOL, 'context_metric');
  assert.deepEqual(Object.keys(CONTEXT_STATUS_INPUT.properties), ['session']);
  assert.deepEqual(Object.keys(CONTEXT_METRIC_INPUT.properties), ['sessions', 'format']);
  assert.equal(CONTEXT_STATUS_INPUT.additionalProperties, false);
  assert.equal(CONTEXT_METRIC_INPUT.additionalProperties, false);
  assert.deepEqual(CONTEXT_METRIC_INPUT.properties.format.enum, ['text', 'json']);
});

test('context_status defaults to current session, targets explicit sessions, and caches model catalog', async () => {
  const h = await harness();
  assert.deepEqual(h.tools.map((tool) => tool.name), ['context_status', 'context_metric']);

  const status = h.byName.context_status;
  const current = await status.execute({}, { sessionID: 'ses_primary' });
  assert.match(current.content, /^session=ses_primary context=30\.0% \(1,200\/4,000 tokens, derived\)$/);
  assert.equal(current.metadata.pct, 30);

  const child = await status.execute({ session: 'ses_child' }, { sessionID: 'ses_primary' });
  assert.match(child.content, /^session=ses_child context=22\.5% \(900\/4,000 tokens, derived\)$/);
  assert.equal(h.modelCalls.count, 1, 'model catalog is cached across calls');
  assert.ok(h.api.calls.some((call) => call.method === 'listRecentAssistantMessages' && call.sessionID === 'ses_child' && call.limit === 2));
  assert.equal(h.api.calls.some((call) => call.method === 'getSession'), false, 'ctx.session.get is preferred');

  const noCurrent = await status.execute({}, {});
  assert.match(noCurrent.content, /^ERROR context_status: /);

  const badKey = await status.execute({ session: 'ses_child', extra: true }, {});
  assert.match(badKey.content, /^ERROR context_status: unknown input/);

  const badSession = await status.execute({ session: 'ses_missing' }, {});
  assert.match(badSession.content, /^ERROR context_status: /);
});

test('context_status returns unknown for a session without completed assistant tokens', async () => {
  const sessions = new Map([['ses_new', { id: 'ses_new', model: { id: 'm1', providerID: 'p1' } }]]);
  const empty = new Map([['ses_new', []]]);
  const h = await harness({ sessions, messages: empty });
  const result = await h.byName.context_status.execute({}, { sessionID: 'ses_new' });
  assert.equal(result.content, 'session=ses_new context=unknown');
  assert.equal(result.metadata.available, false);
});

test('context_metric aggregates explicit primary and subagent sessions', async () => {
  const h = await harness();
  const tool = h.byName.context_metric;

  const text = await tool.execute(
    { sessions: ['ses_primary', 'ses_child'] },
    { sessionID: 'ses_primary' },
  );
  assert.ok(text.content.includes('session=ses_primary role=primary context=30.0%'));
  assert.ok(text.content.includes('session=ses_child role=subagent parent=ses_primary context=22.5%'));
  assert.ok(text.content.includes('TOTAL sessions=2 req=3 total=3,800 in=700 out=330 rsn=170 cache_r=2,500 cache_w=100'));
  assert.ok(text.content.includes('throughput tok/s out=132.0 combined=200.0 e2e=110.0'));
  assert.ok(text.content.includes('latency ms avg/p50/p95 ttft=200.0/200.0/200.0 decode=1000.0/1000.0/1000.0 total=1200.0/1200.0/1200.0'));

  const json = await tool.execute(
    { sessions: ['ses_primary', 'ses_child'], format: 'json' },
    { sessionID: 'ses_primary' },
  );
  const payload = JSON.parse(json.content);
  assert.equal(payload.sessions.length, 2);
  assert.equal(payload.sessions[0].session, 'ses_primary');
  assert.equal(payload.sessions[0].role, 'primary');
  assert.equal(payload.sessions[0].context.pct, 30);
  assert.equal(payload.sessions[0].tokens.total_tokens, 2850);
  assert.equal(payload.sessions[1].session, 'ses_child');
  assert.equal(payload.sessions[1].role, 'subagent');
  assert.equal(payload.sessions[1].parent, 'ses_primary');
  assert.equal(payload.sessions[1].context.pct, 22.5);
  assert.equal(payload.sessions[1].tokens.total_tokens, 950);
  assert.equal(payload.total.sessions, 2);
  assert.equal(payload.total.tokens.requests, 3);
  assert.equal(payload.total.tokens.total_tokens, 3800);
});

test('context_metric defaults to the current session and dedupes repeated ids', async () => {
  const h = await harness();
  const tool = h.byName.context_metric;

  const current = await tool.execute({}, { sessionID: 'ses_child' });
  assert.ok(current.content.includes('session=ses_child role=subagent parent=ses_primary context=22.5%'));
  assert.ok(current.content.includes('TOTAL sessions=1 req=1 total=950'));

  const before = h.api.calls.length;
  const deduped = await tool.execute(
    { sessions: ['ses_child', 'ses_child'], format: 'json' },
    {},
  );
  const payload = JSON.parse(deduped.content);
  assert.equal(payload.sessions.length, 1);
  assert.equal(payload.total.requested_sessions, 1);
  const newCalls = h.api.calls.slice(before);
  assert.equal(newCalls.filter((call) => call.method === 'listMessages').length, 1);
});

test('context_metric keeps successful rows when one session fails', async () => {
  const h = await harness();
  const json = await h.byName.context_metric.execute(
    { sessions: ['ses_primary', 'ses_missing'], format: 'json' },
    {},
  );
  const payload = JSON.parse(json.content);
  assert.equal(payload.sessions.length, 2);
  assert.equal(payload.sessions[0].session, 'ses_primary');
  assert.match(payload.sessions[1].error, /session not found/);
  assert.equal(payload.total.sessions, 1);
  assert.equal(payload.total.requested_sessions, 2);

  const text = await h.byName.context_metric.execute(
    { sessions: ['ses_primary', 'ses_missing'] },
    {},
  );
  assert.ok(text.content.includes('session=ses_missing role=unknown ERROR:'));
});

test('context_metric validates inputs and returns tool errors instead of throwing', async () => {
  const h = await harness({ options: { maxSessions: 1 } });
  const tool = h.byName.context_metric;

  assert.match((await tool.execute({ sessions: [] }, {})).content, /^ERROR context_metric: sessions must contain/);
  assert.match((await tool.execute({ sessions: ['a', 'b'] }, {})).content, /^ERROR context_metric: sessions may contain at most 1/);
  assert.match((await tool.execute({ sessions: ['a'], format: 'xml' }, {})).content, /^ERROR context_metric: format must be/);
  assert.match((await tool.execute({ sessions: [123] }, {})).content, /^ERROR context_metric: sessions must contain non-empty strings/);
  assert.match((await tool.execute({ unknown: true }, {})).content, /^ERROR context_metric: unknown input/);
  assert.match((await tool.execute({}, {})).content, /^ERROR context_metric: current session is unavailable/);
});

test('tools use only stable session/message/model surfaces and dispose cleanly', async () => {
  const h = await harness();
  await h.byName.context_status.execute({}, { sessionID: 'ses_primary' });
  await h.byName.context_metric.execute({ sessions: ['ses_primary', 'ses_child'] }, {});
  const allowed = new Set(['getSession', 'listModels', 'listRecentAssistantMessages', 'listMessages']);
  for (const call of h.api.calls) {
    assert.ok(allowed.has(call.method), `unexpected transport method ${call.method}`);
  }
  await h.registration.dispose();
  await h.registration.dispose();
  assert.equal(h.disposeCalls, 1);
});
