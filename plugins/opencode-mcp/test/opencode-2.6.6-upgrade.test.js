import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PERSISTENT_LABEL,
  appendPersistentToRef,
  isResponsesApi,
  normalizeReasoning,
  persistentDisplayLabel,
  reasoningSupportsDisabledEffort,
  resolveModelMetadata,
  resolveModelReasoning,
} from '../src/model-metadata.js';
import { getCatalog } from '../src/tools/catalog.js';
import { createOpenCodeBridge, VALID_EVENT_TYPES } from '../src/opencode-bridge.js';
import {
  WAIT_EVENT_TYPES,
  formatModel,
  parseModel,
  waitForSessions,
} from '../src/wait-engine.js';
import { parseFallbackModels } from '../src/quota-handler.js';
import { buildModelCandidates as sharedBuildModelCandidates, canonicalModelRef } from '../src/tools/shared.js';
import { callTool } from '../src/tools/index.js';
import { createMockBridge, waitFor } from './helpers.js';

const CONFIG = { defaultWaitSeconds: 45 };
const toolCtx = (bridge, extra = {}) => ({ bridge, config: CONFIG, context: null, ...extra });

function catalogCtx(models) {
  return {
    bridge: {
      getCatalog: async () => ({
        directory: null,
        models,
        agents: [],
        commands: [],
        skills: [],
        mcp: [],
      }),
    },
  };
}

test('route-level reasoning resolution follows route -> api.capabilities -> capabilities and manual overrides', async () => {
  const routeReasoning = { supported: true, toggle: true, effort: ['low', 'high', 'disabled'] };
  const apiReasoning = { supported: true, effort: ['high'] };
  const modelReasoning = { supported: true, effort: ['medium'] };

  assert.deepEqual(
    resolveModelReasoning({
      route: { reasoning: routeReasoning },
      api: { capabilities: { reasoning: apiReasoning } },
      capabilities: { reasoning: modelReasoning },
    }),
    routeReasoning,
  );
  assert.deepEqual(
    resolveModelReasoning({
      api: { capabilities: { reasoning: apiReasoning } },
      capabilities: { reasoning: modelReasoning },
    }),
    apiReasoning,
  );
  assert.deepEqual(
    resolveModelReasoning({ capabilities: { reasoning: modelReasoning } }),
    modelReasoning,
  );
  // Manual model payload override wins over route/capabilities.
  assert.deepEqual(
    resolveModelReasoning({
      reasoning: { supported: false },
      route: { reasoning: routeReasoning },
      api: { capabilities: { reasoning: apiReasoning } },
      capabilities: { reasoning: modelReasoning },
    }),
    { supported: false },
  );
  // route.reasoning ?? chain: an explicit supported:false route value is not skipped.
  assert.deepEqual(
    resolveModelReasoning({
      route: { reasoning: { supported: false } },
      api: { capabilities: { reasoning: apiReasoning } },
      capabilities: { reasoning: modelReasoning },
    }),
    { supported: false },
  );
  assert.equal(resolveModelReasoning({}), null);
});

test('supportsPersistent is provider-agnostic and recognizes variants, disabled reasoning, and Responses APIs', () => {
  // Persistent variant object/string without any providerID assumptions.
  const byVariant = resolveModelMetadata({
    providerID: 'acme-gateway',
    variants: [{ id: 'low' }, { id: 'persistent' }],
  });
  assert.equal(byVariant.supportsPersistent, true);
  assert.deepEqual(byVariant.variants, ['low', 'persistent']);

  // Route reasoning advertising disabled effort adds persistent even with no variant.
  const byRoute = resolveModelMetadata({
    providerID: 'custom',
    variants: ['low', 'high'],
    route: { reasoning: { supported: true, effort: ['low', 'disabled'] } },
  });
  assert.equal(byRoute.supportsPersistent, true);
  assert.deepEqual(byRoute.variants, ['low', 'high', 'persistent']);

  // api.capabilities.reasoning disabled effort.
  const byApi = resolveModelMetadata({
    providerID: 'custom',
    api: { capabilities: { reasoning: { supported: true, effort: ['disabled'] } } },
  });
  assert.equal(byApi.supportsPersistent, true);

  // capabilities.reasoning disabled effort.
  const byCaps = resolveModelMetadata({
    providerID: 'custom',
    capabilities: { reasoning: { supported: true, efforts: ['disabled'] } },
  });
  assert.equal(byCaps.supportsPersistent, true);

  // Responses API names and label, still independent of providerID.
  const responsesRaw = {
    providerID: 'third-party',
    api: { name: 'openaiResponses', capabilities: { reasoning: { supported: true, effort: ['disabled'] } } },
  };
  assert.equal(isResponsesApi(responsesRaw), true);
  assert.equal(persistentDisplayLabel(responsesRaw), PERSISTENT_LABEL);
  assert.equal(resolveModelMetadata(responsesRaw).supportsPersistent, true);

  const openResponsesRaw = {
    providerID: 'third-party',
    openResponses: { capabilities: { reasoning: { supported: true, effort: ['disabled'] } } },
  };
  assert.equal(isResponsesApi(openResponsesRaw), true);
  assert.equal(persistentDisplayLabel(openResponsesRaw), 'Persistent');
  assert.equal(resolveModelMetadata(openResponsesRaw).supportsPersistent, true);

  // No hardcoded providerID === 'openai' behavior.
  const openaiWithoutSignals = resolveModelMetadata({
    providerID: 'openai',
    variants: ['low', 'high'],
    capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
  });
  assert.equal(openaiWithoutSignals.supportsPersistent, false);
  assert.equal(persistentDisplayLabel({ providerID: 'openai' }), null);

  assert.equal(reasoningSupportsDisabledEffort({ supported: false, effort: ['disabled'] }), false);
  assert.equal(reasoningSupportsDisabledEffort({ supported: true, effort: ['low', 'disabled'] }), true);
  assert.equal(reasoningSupportsDisabledEffort({ supported: true, default: { id: 'disabled' } }), true);
  assert.deepEqual(normalizeReasoning('disabled'), { supported: true, effort: ['disabled'] });
  assert.deepEqual(normalizeReasoning(['low', 'disabled']), { supported: true, effort: ['low', 'disabled'] });
  assert.equal(appendPersistentToRef('acme/m#low,high'), 'acme/m#low,high,persistent');
  assert.equal(appendPersistentToRef('acme/m#low,persistent'), 'acme/m#low,persistent');
});

test('catalog full/verbose surfaces supportsPersistent + reasoning while compact stays lean', async () => {
  const models = [
    {
      ref: 'acme/m1#low,high',
      providerID: 'acme',
      id: 'm1',
      name: 'Acme Persistent',
      variants: ['low', 'high'],
      route: { reasoning: { supported: true, toggle: true, effort: ['low', 'high', 'disabled'] } },
    },
    {
      ref: 'custom/m2',
      providerID: 'custom',
      id: 'm2',
      name: 'Variant Persistent',
      variants: [{ id: 'persistent' }],
    },
    {
      ref: 'plain/m3',
      providerID: 'plain',
      id: 'm3',
      name: 'Plain Model',
      variants: [],
    },
  ];
  const ctx = catalogCtx(models);

  const compact = await getCatalog({}, ctx);
  assert.equal(compact.format, 'compact');
  assert.deepEqual(Object.keys(compact.models[0]).sort(), [
    'id',
    'latencyHint',
    'recommendedFor',
    'ref',
    'speedTier',
  ]);
  assert.equal(compact.models[0].ref, 'acme/m1#low,high,persistent');
  assert.equal(compact.models[1].ref, 'custom/m2#persistent');
  assert.equal(compact.models[2].ref, 'plain/m3');
  assert.equal('supportsPersistent' in compact.models[0], false);
  assert.equal('reasoning' in compact.models[0], false);

  for (const formatArgs of [{ format: 'full' }, { verbose: true }, { format: 'compact', verbose: true }]) {
    const full = await getCatalog(formatArgs, ctx);
    assert.equal(full.format, 'full');
    const first = full.models[0];
    assert.equal(first.ref, 'acme/m1#low,high,persistent');
    assert.deepEqual(first.variants, ['low', 'high', 'persistent']);
    assert.equal(first.supportsPersistent, true);
    assert.deepEqual(first.reasoning, {
      supported: true,
      toggle: true,
      effort: ['low', 'high', 'disabled'],
    });

    const second = full.models[1];
    assert.equal(second.ref, 'custom/m2#persistent');
    assert.deepEqual(second.variants, ['persistent']);
    assert.equal(second.supportsPersistent, true);
    assert.equal(second.reasoning, null);

    const third = full.models[2];
    assert.equal(third.ref, 'plain/m3');
    assert.equal(third.supportsPersistent, false);
    assert.equal(third.reasoning, null);
  }
});

test('real bridge resolves route reasoning and persists metadata through getCatalog', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-mcp-reasoning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const serviceFile = join(dir, 'service.json');
  await writeFile(
    serviceFile,
    JSON.stringify({ url: 'http://127.0.0.1:49998', password: 'pw', pid: 1, version: '2.6.6' }),
  );
  const fetchImpl = async (url) => {
    const path = new URL(String(url)).pathname;
    const data =
      path === '/api/model'
        ? [
            {
              id: 'm-route',
              providerID: 'acme',
              name: 'Route Reasoned',
              variants: [{ id: 'low' }],
              route: { reasoning: { supported: true, effort: ['low', 'disabled'] } },
              api: { capabilities: { reasoning: { supported: true, effort: ['high'] } } },
              capabilities: { reasoning: { supported: true, effort: ['medium'] } },
            },
          ]
        : [];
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

  const rawCatalog = await bridge.getCatalog({ section: 'models' });
  assert.equal(rawCatalog.models.length, 1);
  assert.equal(rawCatalog.models[0].supportsPersistent, true);
  assert.equal(rawCatalog.models[0].ref, 'acme/m-route#low,persistent');
  assert.deepEqual(rawCatalog.models[0].reasoning, {
    supported: true,
    effort: ['low', 'disabled'],
  });

  const full = await callTool('opencode_catalog', { format: 'full' }, toolCtx(bridge));
  assert.equal(full.isError, false);
  assert.equal(full.structuredContent.models[0].supportsPersistent, true);
  assert.equal(full.structuredContent.models[0].ref, 'acme/m-route#low,persistent');
  assert.deepEqual(full.structuredContent.models[0].reasoning, {
    supported: true,
    effort: ['low', 'disabled'],
  });
});

test('#persistent parse/format/candidates/fallbackModels helpers round-trip cleanly', () => {
  const parsed = parseModel('acme/model#persistent');
  assert.deepEqual(parsed, { providerID: 'acme', id: 'model', variant: 'persistent' });
  assert.equal(formatModel(parsed), 'acme/model#persistent');
  assert.equal(canonicalModelRef('  acme/model#persistent  '), 'acme/model#persistent');

  const candidates = sharedBuildModelCandidates('acme/m1#persistent', [
    'acme/m1#persistent',
    'acme/m2#persistent',
    'acme/m2',
  ]);
  assert.deepEqual(candidates, [
    {
      raw: 'acme/m1#persistent',
      ref: { providerID: 'acme', id: 'm1', variant: 'persistent' },
    },
    {
      raw: 'acme/m2#persistent',
      ref: { providerID: 'acme', id: 'm2', variant: 'persistent' },
    },
    {
      raw: 'acme/m2',
      ref: { providerID: 'acme', id: 'm2' },
    },
  ]);
  const sharedCandidates = sharedBuildModelCandidates('acme/m1#persistent', [
    'acme/m1#persistent',
    'acme/m2#persistent',
  ]);
  assert.deepEqual(sharedCandidates, candidates.slice(0, 2));

  assert.deepEqual(
    parseFallbackModels([' acme/m1#persistent ', 'acme/m1#persistent', 'acme/m2#persistent']),
    ['acme/m1#persistent', 'acme/m2#persistent'],
  );
  assert.throws(() => parseFallbackModels(['not-a-model']), /provider\/model#variant/);
});

test('opencode_run passes #persistent model refs through primary and fallback attempts', async () => {
  const mock = createMockBridge({
    methods: {
      promptSession: async () => ({ id: 'msg_p', time: { created: Date.now() } }),
    },
  });
  const primary = await callTool(
    'opencode_run',
    {
      prompt: 'run persistent',
      dir: '/tmp/work',
      model: 'acme/m1#persistent',
      waitSeconds: 0,
    },
    toolCtx(mock.bridge),
  );
  assert.equal(primary.isError, false);
  const createCall = mock.calls.find((c) => c.method === 'createSession');
  assert.deepEqual(createCall.args[0].model, {
    providerID: 'acme',
    id: 'm1',
    variant: 'persistent',
  });
  assert.equal(primary.structuredContent.model, 'acme/m1#persistent');

  let attempts = 0;
  const fallbackMock = createMockBridge({
    state: { active: {} },
    methods: {
      createSession: async (payload) => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error('insufficient_quota retry after 7s'), { status: 429 });
        }
        fallbackMock.state.active.ses_fb = { type: 'running' };
        return { id: 'ses_fb', ...payload };
      },
      promptSession: async () => ({ id: 'msg_fb', time: { created: Date.now() } }),
    },
  });
  const fallback = await callTool(
    'opencode_run',
    {
      prompt: 'run fallback',
      dir: '/tmp/work',
      model: 'acme/m1#persistent',
      fallbackModels: ['acme/m2#persistent'],
      waitSeconds: 0,
    },
    toolCtx(fallbackMock.bridge),
  );
  assert.equal(fallback.isError, false);
  assert.equal(fallback.structuredContent.model, 'acme/m2#persistent');
  assert.equal(fallback.structuredContent.fallbackUsed, true);
  assert.equal(fallback.structuredContent.fallbackAttempts.length, 1);
  assert.equal(fallback.structuredContent.fallbackAttempts[0].model, 'acme/m1#persistent');
  const createModels = fallbackMock.calls
    .filter((c) => c.method === 'createSession')
    .map((c) => c.args[0].model);
  assert.deepEqual(createModels, [
    { providerID: 'acme', id: 'm1', variant: 'persistent' },
    { providerID: 'acme', id: 'm2', variant: 'persistent' },
  ]);
});

test('opencode_batch passes #persistent model refs for top-level and per-job models', async () => {
  const mock = createMockBridge({
    methods: {
      promptSession: async (sid) => ({ id: `msg_${sid}`, time: { created: Date.now() } }),
    },
  });
  const result = await callTool(
    'opencode_batch',
    {
      jobs: [
        { id: 'top', prompt: 'top model', dir: '/tmp/batch-a' },
        {
          id: 'job',
          prompt: 'job model',
          dir: '/tmp/batch-b',
          model: 'acme/m2#persistent',
          fallbackModels: ['acme/m3#persistent'],
        },
      ],
      dir: '/tmp/batch',
      model: 'acme/m1#persistent',
      fallbackModels: ['acme/m9#persistent'],
      waitSeconds: 0,
    },
    toolCtx(mock.bridge),
  );
  assert.equal(result.isError, false);
  const models = mock.calls
    .filter((c) => c.method === 'createSession')
    .map((c) => c.args[0].model);
  assert.deepEqual(models, [
    { providerID: 'acme', id: 'm1', variant: 'persistent' },
    { providerID: 'acme', id: 'm2', variant: 'persistent' },
  ]);
  assert.deepEqual(
    result.structuredContent.results.map((r) => r.model),
    ['acme/m1#persistent', 'acme/m2#persistent'],
  );
});

test('opencode_send and opencode_command accept #persistent models and fall back cleanly', async () => {
  const sendMock = createMockBridge({
    state: { active: { ses_send: { type: 'running' } } },
  });
  const sent = await callTool(
    'opencode_send',
    {
      sessionID: 'ses_send',
      prompt: 'continue persistent',
      model: 'acme/m1#persistent',
      waitSeconds: 0,
    },
    toolCtx(sendMock.bridge),
  );
  assert.equal(sent.isError, false);
  const switchCall = sendMock.calls.find((c) => c.method === 'switchModel');
  assert.deepEqual(switchCall.args, [
    'ses_send',
    { providerID: 'acme', id: 'm1', variant: 'persistent' },
  ]);
  assert.equal(sent.structuredContent.model, 'acme/m1#persistent');

  let sendPrompts = 0;
  const sendFallbackMock = createMockBridge({
    state: { active: { ses_sf: { type: 'running' } } },
    methods: {
      promptSession: async () => {
        sendPrompts += 1;
        if (sendPrompts === 1) {
          throw Object.assign(new Error('rate limit exceeded'), { status: 429 });
        }
        return { id: 'msg_sf', time: { created: Date.now() } };
      },
    },
  });
  const sendFallback = await callTool(
    'opencode_send',
    {
      sessionID: 'ses_sf',
      prompt: 'fallback send',
      model: 'acme/m1#persistent',
      fallbackModels: ['acme/m2#persistent'],
      waitSeconds: 0,
    },
    toolCtx(sendFallbackMock.bridge),
  );
  assert.equal(sendFallback.isError, false);
  assert.equal(sendFallback.structuredContent.model, 'acme/m2#persistent');
  assert.equal(sendFallback.structuredContent.fallbackUsed, true);
  assert.deepEqual(
    sendFallbackMock.calls
      .filter((c) => c.method === 'switchModel')
      .map((c) => c.args[1]),
    [
      { providerID: 'acme', id: 'm1', variant: 'persistent' },
      { providerID: 'acme', id: 'm2', variant: 'persistent' },
    ],
  );

  const commandMock = createMockBridge({
    state: { active: { ses_cmd: { type: 'running' } } },
  });
  const commanded = await callTool(
    'opencode_command',
    {
      sessionID: 'ses_cmd',
      name: '/swarm',
      text: 'persistent plan',
      model: 'acme/m2#persistent',
      waitSeconds: 0,
    },
    toolCtx(commandMock.bridge),
  );
  assert.equal(commanded.isError, false);
  assert.deepEqual(
    commandMock.calls.find((c) => c.method === 'switchModel').args,
    ['ses_cmd', { providerID: 'acme', id: 'm2', variant: 'persistent' }],
  );
  assert.equal(commanded.structuredContent.model, 'acme/m2#persistent');

  let commands = 0;
  const commandFallbackMock = createMockBridge({
    state: { active: { ses_cf: { type: 'running' } } },
    methods: {
      commandSession: async () => {
        commands += 1;
        if (commands === 1) throw Object.assign(new Error('quota exceeded'), { status: 429 });
        return { ok: true };
      },
    },
  });
  const commandFallback = await callTool(
    'opencode_command',
    {
      sessionID: 'ses_cf',
      name: 'swarm',
      model: 'acme/m1#persistent',
      fallbackModels: ['acme/m2#persistent'],
      waitSeconds: 0,
    },
    toolCtx(commandFallbackMock.bridge),
  );
  assert.equal(commandFallback.isError, false);
  assert.equal(commandFallback.structuredContent.model, 'acme/m2#persistent');
  assert.equal(commandFallback.structuredContent.fallbackUsed, true);

  // Invalid #persistent-style refs still fail validation cleanly.
  const bad = await callTool(
    'opencode_send',
    { sessionID: 'ses_bad', prompt: 'x', model: 'not-a-model' },
    toolCtx(createMockBridge().bridge),
  );
  assert.equal(bad.isError, true);
  assert.match(bad.structuredContent.error, /provider\/model#variant/);
});

test('VALID_EVENT_TYPES/WAIT_EVENT_TYPES align with OpenCode 2.6.6 and wait handles instructions events', async () => {
  for (const type of [
    'session.idle',
    'session.execution.started',
    'session.execution.succeeded',
    'session.execution.failed',
    'session.execution.interrupted',
    'permission.asked',
    'permission.replied',
    'session.step.started',
    'session.step.ended',
    'session.step.failed',
    'session.tool.called',
    'session.tool.progress',
    'session.tool.success',
    'session.tool.failed',
    'session.inbox.enqueued',
    'session.inbox.delivered',
  ]) {
    assert.equal(VALID_EVENT_TYPES.has(type), true, `preserves ${type}`);
  }
  for (const type of [
    'session.instructions.updated',
    'session.created',
    'session.model.selected',
    'session.agent.selected',
    'session.text.delta',
    'session.tool.durable',
    'session.compaction.failed',
    'session.retry.scheduled',
    'session.permissions',
    'pty.created',
    'worktree.resolved',
  ]) {
    assert.equal(VALID_EVENT_TYPES.has(type), true, `adds ${type}`);
  }
  assert.ok(VALID_EVENT_TYPES.size >= 104);
  assert.equal(VALID_EVENT_TYPES.has('env_secret.updated'), false);
  assert.equal(VALID_EVENT_TYPES.has('session.tool.started'), false);
  assert.equal(VALID_EVENT_TYPES.has('session.tool.completed'), false);
  assert.equal(VALID_EVENT_TYPES.has('session.step.completed'), false);
  assert.equal(WAIT_EVENT_TYPES.includes('session.instructions.updated'), true);

  // Subscriptions forward valid/rpc.* events and ignore rejected/invalid types.
  const captured = [];
  const bridge = createOpenCodeBridge({
    ctx: {
      event: {
        subscribe: ({ types }) => {
          captured.push(...types);
          return (async function* () {})();
        },
      },
    },
    env: {},
  });
  const ac = new AbortController();
  const iterable = bridge.subscribeEvents({
    types: [
      'session.instructions.updated',
      'rpc.custom.event',
      'env_secret.updated',
      'not.a.real.event',
    ],
    signal: ac.signal,
  });
  for await (const _event of iterable) {
    // no events
  }
  assert.equal(captured.includes('session.instructions.updated'), true);
  assert.equal(captured.includes('rpc.custom.event'), true);
  assert.equal(captured.includes('env_secret.updated'), false);
  assert.equal(captured.includes('not.a.real.event'), false);

  const mock = createMockBridge({
    state: { active: { ses_inst: { type: 'running' } } },
  });
  const promise = waitForSessions({
    bridge: mock.bridge,
    sessionIDs: ['ses_inst'],
    waitSeconds: 0.2,
    heartbeatMs: 10000,
    reconcileMs: 10000,
  });
  await waitFor(() => mock.channel.subscriptions.length > 0, 2000, 'subscription');
  mock.channel.push({
    type: 'session.instructions.updated',
    data: {
      sessionID: 'ses_inst',
      delta: { key: 'hash' },
      text: 'updated instructions',
    },
  });
  const result = await promise;
  assert.equal(result.status, 'running');
  assert.equal(
    result.progressSnapshot.recentLogTail.includes('instructions updated'),
    true,
  );
});
