import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenCodeRuntime } from '../../src/modules/swarm/adapters/opencode-runtime/runtime.js';
import { createSwarmAgentRegistry } from '../../src/modules/swarm/agents/registry.js';
import { defineSwarmAgent } from '../../src/modules/swarm/agents/factory.js';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';
import {
  discoverAgents,
  clearDiscoveryCache,
} from '../../src/modules/swarm/adapters/opencode-runtime/agents.js';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../../src/modules/swarm/core/board-service.js';

function makeRegistry() {
  return createSwarmAgentRegistry([
    defineSwarmAgent({
      id: 'builder',
      name: 'Swarm Builder',
      description: 'Builds scoped changes',
      permissions: [{ action: 'edit', resource: '*', effect: 'allow' }],
    }),
    defineSwarmAgent({ id: 'hidden-one', hidden: true, description: 'Hidden' }),
    defineSwarmAgent({ id: 'sub-one', mode: 'subagent', description: 'Subagent' }),
  ]);
}

function nativeCtx(rows) {
  let listCalls = 0;
  return {
    get listCalls() {
      return listCalls;
    },
    agent: {
      list: async () => {
        listCalls += 1;
        return { location: { directory: '/tmp' }, data: rows };
      },
    },
  };
}

test('listPrimaryAgentsUsesCtxAgentList', async () => {
  const rows = [
    { id: 'primary-one', name: 'Primary One', description: 'Does primary work', mode: 'primary', hidden: false },
    { id: 'all-one', description: 'Can do all', mode: 'all', hidden: false },
    { id: 'sub-one', name: 'Sub', description: 'Subagent', mode: 'subagent', hidden: false },
    { id: 'secret', name: 'Secret', description: 'Hidden', mode: 'primary', hidden: true },
  ];
  const runtime = createOpenCodeRuntime({ ctx: nativeCtx(rows), prompts, rootDir: '/tmp', registry: null });
  const agents = await runtime.listPrimaryAgents();
  assert.deepEqual(agents.map((agent) => agent.id), ['all-one', 'primary-one']);
  assert.deepEqual(agents.find((agent) => agent.id === 'all-one'), {
    id: 'all-one',
    name: 'all-one',
    description: 'Can do all',
    mode: 'all',
    hidden: false,
    source: 'native',
  });
  assert.equal(agents.find((agent) => agent.id === 'primary-one').name, 'Primary One');
  assert.deepEqual(runtime.peekPrimaryAgents(), agents);
});

test('listPrimaryAgentsUnionsRegistry', async () => {
  const ctx = nativeCtx([
    { id: 'slaves/builder', name: 'Builder', description: 'Native builder', mode: 'all', hidden: false },
    { id: 'swarm/builder', name: 'Shadow', description: 'Native duplicate', mode: 'primary', hidden: false },
  ]);
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  const agents = await runtime.listPrimaryAgents();
  assert.deepEqual(agents.map((agent) => agent.id), ['slaves/builder', 'swarm/builder']);
  const swarmBuilder = agents.find((agent) => agent.id === 'swarm/builder');
  assert.equal(swarmBuilder.source, 'swarm');
  assert.equal(swarmBuilder.name, 'Swarm Builder');
  assert.equal(agents.some((agent) => agent.id === 'swarm/hidden-one'), false);
  assert.equal(agents.some((agent) => agent.id === 'swarm/sub-one'), false);
});

test('listPrimaryAgentsFallsBackToFileScan', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-agents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, '.opencode', 'agents');
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, 'fallback.md'),
    '---\nmode: primary\ndescription: Fallback agent\n---\nDo fallback work.\n',
  );
  const runtime = createOpenCodeRuntime({ ctx: {}, prompts, rootDir: root, registry: makeRegistry() });
  const agents = await runtime.listPrimaryAgents({ projectDir: root, projectOnly: true });
  const fallback = agents.find((agent) => agent.id === 'fallback');
  assert.ok(fallback, 'fallback file-scan agent found');
  assert.equal(fallback.mode, 'primary');
  assert.equal(fallback.description, 'Fallback agent');
  assert.equal(fallback.source, 'native');
  assert.equal(fallback.hidden, false);
  assert.equal(agents.some((agent) => agent.id === 'swarm/builder' && agent.source === 'swarm'), true);
});

test('listPrimaryAgentsFallsBackWhenCtxListFails', async () => {
  const ctx = {
    agent: {
      list: async () => {
        throw new Error('boom');
      },
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  const agents = await runtime.listPrimaryAgents({ projectDir: '/tmp', projectOnly: true });
  assert.equal(agents.some((agent) => agent.id === 'swarm/builder'), true);
});

test('peekPrimaryAgentsReturnsCachedCopy', async () => {
  const ctx = nativeCtx([
    { id: 'primary-one', name: 'Primary One', description: 'Does primary work', mode: 'primary', hidden: false },
  ]);
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  assert.deepEqual(runtime.peekPrimaryAgents(), []);
  await runtime.listPrimaryAgents();
  const peeked = runtime.peekPrimaryAgents();
  assert.equal(peeked.some((agent) => agent.id === 'primary-one'), true);
  peeked[0].id = 'mutated';
  peeked.push({ id: 'extra' });
  const again = runtime.peekPrimaryAgents();
  assert.equal(again.some((agent) => agent.id === 'mutated'), false);
  assert.equal(again.some((agent) => agent.id === 'extra'), false);
  assert.equal(again.some((agent) => agent.id === 'primary-one'), true);
});

test('resolveAgentIdAcceptsSwarmAndNativeRejectsInvalid', async () => {
  const ctx = nativeCtx([
    { id: 'slaves/builder', name: 'Builder', description: 'Builds', mode: 'all', hidden: false },
    { id: 'unrestricted', name: 'Unrestricted', description: 'Full', mode: 'primary', hidden: false },
    { id: 'slaves/sub', name: 'Sub', description: 'Sub', mode: 'subagent', hidden: false },
    { id: 'secret', name: 'Secret', description: 'Hidden', mode: 'primary', hidden: true },
  ]);
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  assert.equal(await runtime.resolveAgentId('swarm/builder'), 'swarm/builder');
  assert.equal(await runtime.resolveAgentId('  slaves/builder  '), 'slaves/builder');
  assert.equal(await runtime.resolveAgentId('unrestricted'), 'unrestricted');

  for (const bad of ['', '   ', 'unknown', 'slaves/sub', 'secret']) {
    await assert.rejects(
      () => runtime.resolveAgentId(bad),
      (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'agent',
      `rejects ${JSON.stringify(bad)}`,
    );
  }
});

test('createPeerSessionPassesCanonicalAgent', async () => {
  const calls = [];
  const ctx = {
    session: {
      create: async (args) => {
        calls.push(args);
        return { id: 'ses-new' };
      },
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  const result = await runtime.createPeerSession({
    space: 'sw-test',
    name: 'builder',
    agent: 'swarm/builder',
    model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
    workspacePath: '/tmp/ws',
    rootDir: '/tmp/root',
  });
  assert.deepEqual(result, { sessionID: 'ses-new', workspacePath: '/tmp/ws' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    title: 'builder',
    model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
    agent: 'swarm/builder',
    location: { directory: '/tmp/ws' },
  });
});

test('createPeerSessionSelectsVariantFromStringObjectAndExplicit', async () => {
  const calls = [];
  const ctx = {
    session: {
      create: async (args) => {
        calls.push(args);
        return { id: 'ses-new' };
      },
    },
    model: {
      list: async () => ({
        data: [{
          providerID: 'openai',
          id: 'gpt-5',
          name: 'GPT-5',
          variants: ['high', 'low', { id: 'medium' }],
        }],
      }),
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  await runtime.createPeerSession({
    name: 'p1',
    model: 'openai/gpt-5#high',
    workspacePath: '/tmp/ws',
  });
  await runtime.createPeerSession({
    name: 'p2',
    model: 'gpt-5#low',
    workspacePath: '/tmp/ws',
  });
  await runtime.createPeerSession({
    name: 'p3',
    model: 'openai/gpt-5',
    variant: 'medium',
    workspacePath: '/tmp/ws',
  });
  await runtime.createPeerSession({
    name: 'p4',
    model: { providerID: 'openai', id: 'gpt-5', variant: 'high', extra: 'dropped' },
    workspacePath: '/tmp/ws',
  });
  await runtime.createPeerSession({
    name: 'p5',
    model: { providerID: 'openai', id: 'gpt-5', extra: 'dropped' },
    variant: 'low',
    workspacePath: '/tmp/ws',
  });
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map((call) => call.model), [
    { id: 'gpt-5', providerID: 'openai', variant: 'high' },
    { id: 'gpt-5', providerID: 'openai', variant: 'low' },
    { id: 'gpt-5', providerID: 'openai', variant: 'medium' },
    { id: 'gpt-5', providerID: 'openai', variant: 'high' },
    { id: 'gpt-5', providerID: 'openai', variant: 'low' },
  ]);
  for (const call of calls) {
    assert.deepEqual(
      Object.keys(call.model).sort(),
      ['id', 'providerID', 'variant'],
    );
    assert.equal('extra' in call.model, false);
  }
});

test('createPeerSessionRejectsInvalidVariantInputsWithoutCreating', async () => {
  const calls = [];
  const ctx = {
    session: {
      create: async (args) => {
        calls.push(args);
        return { id: 'ses-new' };
      },
    },
    model: {
      list: async () => ({
        data: [{
          providerID: 'openai',
          id: 'gpt-5',
          variants: ['high', 'low'],
        }],
      }),
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  const cases = [
    [{ name: 'p', model: 'openai/gpt-5#' }, 'model'],
    [{ name: 'p', model: 'openai/gpt-5#high#low' }, 'model'],
    [{ name: 'p', model: 'openai/gpt-5#missing' }, 'variant'],
    [{ name: 'p', model: 'openai/gpt-5', variant: '' }, 'variant'],
    [{ name: 'p', model: 'openai/gpt-5', variant: 42 }, 'variant'],
    [{ name: 'p', model: { providerID: 'openai', id: 'gpt-5', variant: '' } }, 'variant'],
    [{ name: 'p', model: 'openai/gpt-5#high', variant: 'low' }, 'variant'],
    [{ name: 'p', model: { providerID: 'openai', id: 'gpt-5', variant: 'high' }, variant: 'low' }, 'variant'],
    [{ name: 'p', variant: 'high' }, 'model'],
    [{ name: 'p', model: { providerID: 'openai', id: 'gpt-5#high' } }, 'model'],
  ];
  for (const [input, field] of cases) {
    await assert.rejects(
      () => runtime.createPeerSession({ ...input, workspacePath: '/tmp/ws' }),
      (err) => err.code === 'INVALID_ACTION' && err.details?.field === field,
      `rejects ${JSON.stringify(input)}`,
    );
  }
  assert.equal(calls.length, 0);
});

test('runtimeModelResolutionSelectsRequestedVariantAndDropsExtras', async () => {
  const calls = [];
  const ctx = {
    session: {
      create: async (args) => {
        calls.push(args);
        return { id: 'ses-new' };
      },
    },
    model: {
      list: async () => ({
        data: [
          {
            providerID: 'openai',
            id: 'gpt-5',
            name: 'GPT-5',
            variant: 'high',
            variants: [{ id: 'high' }, { id: 'low' }],
          },
          {
            providerID: 'anthropic',
            id: 'claude-sonnet-4',
            name: 'Claude',
          },
        ],
      }),
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  await runtime.createPeerSession({ name: 'builder', model: 'openai/gpt-5', workspacePath: '/tmp/ws' });
  await runtime.createPeerSession({ name: 'builder', model: 'gpt-5#low', workspacePath: '/tmp/ws' });
  await runtime.createPeerSession({
    name: 'builder',
    model: { providerID: 'openai', id: 'gpt-5', extra: 'dropped' },
    workspacePath: '/tmp/ws',
  });
  await runtime.createPeerSession({
    name: 'builder',
    model: 'anthropic/claude-sonnet-4#custom',
    workspacePath: '/tmp/ws',
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0].model, { providerID: 'openai', id: 'gpt-5' });
  assert.equal('variant' in calls[0].model, false);
  assert.deepEqual(calls[1].model, {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'low',
  });
  assert.deepEqual(calls[2].model, { providerID: 'openai', id: 'gpt-5' });
  assert.equal('extra' in calls[2].model, false);
  assert.deepEqual(calls[3].model, {
    providerID: 'anthropic',
    id: 'claude-sonnet-4',
    variant: 'custom',
  });
});

test('loadChatModelsTtlCacheAvoidsRepeatedModelListCalls', async () => {
  let listCalls = 0;
  let now = 1000;
  const rows = [{
    providerID: 'openai',
    id: 'gpt-5',
    variants: ['high', 'low'],
  }, {
    providerID: 'openai',
    id: 'gpt-4.1',
    variants: ['high', 'medium'],
  }];
  const ctx = {
    model: {
      list: async () => {
        listCalls += 1;
        return { data: rows };
      },
    },
    session: {
      create: async () => ({ id: 'ses-new' }),
      switchModel: async () => {},
    },
  };
  const runtime = createOpenCodeRuntime({
    ctx,
    prompts,
    rootDir: '/tmp',
    registry: makeRegistry(),
    now: () => now,
  });

  await runtime.resolveModel('openai/gpt-5#high');
  await runtime.resolveModel('openai/gpt-5');
  await runtime.createPeerSession({
    name: 'p1',
    model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
    workspacePath: '/tmp/ws',
  });
  await runtime.switchModel({
    sessionID: 'ses-1',
    model: { providerID: 'openai', id: 'gpt-5', variant: 'low' },
  });
  assert.equal(listCalls, 1);

  now += 60001;
  await runtime.resolveModel('openai/gpt-4.1#medium');
  assert.equal(listCalls, 2);

  await runtime.listModels();
  assert.equal(listCalls, 3, 'listModels explicitly refreshes the catalog');
  const refreshed = await runtime.listModels();
  assert.equal(Array.isArray(refreshed), true);
  assert.equal(refreshed.length, 2);
  assert.equal(listCalls, 4);
});

test('boardService batch add and model reuse chat model cache', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-model-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let modelListCalls = 0;
  const sessionCalls = { create: [], switchModel: [] };
  const ctx = {
    agent: { list: async () => ({ data: [] }) },
    model: {
      list: async () => {
        modelListCalls += 1;
        return {
          data: [
            { providerID: 'openai', id: 'gpt-5', variants: ['high', 'low'] },
            { providerID: 'openai', id: 'gpt-4.1', variants: ['high', 'medium'] },
          ],
        };
      },
    },
    session: {
      create: async (args) => {
        sessionCalls.create.push(args);
        return { id: `ses-${args.title}` };
      },
      prompt: async () => {},
      interrupt: async () => {},
      switchModel: async (args) => {
        sessionCalls.switchModel.push(args);
      },
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: root, registry: makeRegistry() });
  const backend = createSqliteBoardBackend({ root });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend });
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager: {
      async prepare(input) { return { mode: input.mode ?? 'inherit', path: `/tmp/${input.name}`, branch: null, rootDir: root }; },
      async inspect() { return { dirty: false, unmerged: false, head: null }; },
      async cleanup() { return { removed: false }; },
    },
    rateLimiter: { check() { return true; } },
    rootDir: root,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  const space = started.space.id;

  const added = await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'grp',
    n: 4,
    brief: 'batch with variant',
    model: 'openai/gpt-5#high',
  });
  assert.equal(added.peers.length, 4);
  assert.equal(sessionCalls.create.length, 4);
  assert.equal(modelListCalls, 1);

  const modeled = await service.swarm(space, 'coordinator', {
    action: 'model',
    all: true,
    model: 'openai/gpt-4.1#medium',
  });
  assert.deepEqual([...modeled.updated].sort(), ['grp-1', 'grp-2', 'grp-3', 'grp-4']);
  assert.equal(sessionCalls.switchModel.length, 4);
  assert.equal(modelListCalls, 1, 'batch add/model reuse cached model list');

  const models = await service.swarm(space, 'coordinator', { action: 'models' });
  assert.equal(modelListCalls, 2, 'models action refreshes model list');
  assert.equal(Array.isArray(models.primaryAgents), true);
});

test('resolveInheritedModelAndSkipParentLookup', async () => {
  let sessionGetCalls = 0;
  const created = [];
  const ctx = {
    model: {
      list: async () => ({
        data: [{ providerID: 'openai', id: 'gpt-5', variants: ['persistent'] }],
      }),
    },
    session: {
      get: async ({ sessionID }) => {
        sessionGetCalls += 1;
        assert.equal(sessionID, 'ses-parent');
        return { id: sessionID, model: 'openai/gpt-5#persistent' };
      },
      create: async (args) => {
        created.push(args);
        return { id: 'ses-child' };
      },
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  const inherited = await runtime.resolveInheritedModel('ses-parent');
  assert.deepEqual(inherited, { providerID: 'openai', id: 'gpt-5' });
  assert.equal(sessionGetCalls, 1);

  await runtime.createPeerSession({
    name: 'child',
    model: inherited,
    parentSessionID: 'ses-parent',
    skipParentModelLookup: true,
    workspacePath: '/tmp/ws',
  });
  assert.equal(sessionGetCalls, 1, 'skipParentModelLookup avoids per-peer session.get');
  assert.deepEqual(created[0].model, { providerID: 'openai', id: 'gpt-5' });
});

test('listModelsPreservesVariantFields', async () => {
  const rows = [{
    providerID: 'openai',
    id: 'gpt-5',
    name: 'GPT-5',
    variant: 'high',
    variants: [{ id: 'high', settings: {} }],
    capabilities: { tools: true },
  }];
  const ctx = {
    model: {
      list: async () => ({ data: rows }),
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });
  const models = await runtime.listModels();
  assert.deepEqual(models, rows);
  assert.deepEqual(models[0].variants, [{ id: 'high', settings: {} }]);
});

test('briefPeerUsesPeerBriefingAndMetadata', async () => {
  const calls = [];
  const ctx = {
    session: {
      prompt: async (args) => {
        calls.push(args);
      },
    },
  };
  const fakePrompts = { peerBriefing: (input) => `BRIEF:${input.name}` };
  const runtime = createOpenCodeRuntime({ ctx, prompts: fakePrompts, rootDir: '/tmp' });
  await runtime.briefPeer({
    sessionID: 'ses-1',
    space: 'sw-test',
    name: 'builder',
    brief: 'do it',
    channel: 'main',
    seq: 7,
    from: 'caller',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionID, 'ses-1');
  assert.equal(calls[0].text, 'BRIEF:builder');
  assert.equal(calls[0].delivery, 'steer');
  assert.match(calls[0].id, /^msg_brief_[0-9a-f]{32}$/);
  assert.equal(calls[0].metadata.sessionOrigin.sessionID, 'ses-1');
  assert.equal(calls[0].metadata.swarm.space, 'sw-test');
  assert.equal(calls[0].metadata.swarm.seq, 7);
  assert.equal(calls[0].metadata.swarm.from, 'caller');
  assert.equal(calls[0].metadata.swarm.kind, 'BRIEF');
});

test('wakeMemberAndSendPromptDefaultToSteerDelivery', async () => {
  const calls = [];
  const ctx = {
    session: {
      prompt: async (args) => {
        calls.push(args);
      },
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp' });
  await runtime.wakeMember({
    sessionID: 'ses-1',
    space: 'sw-test',
    name: 'builder',
    seq: 4,
    channel: 'main',
    from: 'caller',
    text: 'ping',
  });
  await runtime.sendPrompt({ sessionID: 'ses-1', text: 'task' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].delivery, 'steer');
  assert.equal(calls[1].delivery, 'steer');
});

test('promptsNoLegacyPlanOrWorkerSymbols', () => {
  for (const legacy of [
    'workerSystemPrompt',
    'workerBriefing',
    'coordinatorTaskPrompt',
    'coordinatorGuide',
    'planHandoffPrompt',
  ]) {
    assert.equal(legacy in prompts, false, `${legacy} is removed`);
  }

  const system = prompts.swarmSystemPrompt({ role: 'peer' });
  assert.match(system, /<swarm>/);
  assert.match(system, /read_board/);
  assert.match(system, /Post concrete results/);
  assert.match(system, /swarm_wait/);
  assert.match(system, /sleep|poll/i);
  assert.match(system, /messages are delivered to you/);
  assert.doesNotMatch(system, /available agents/i);
  assert.doesNotMatch(system, /swarm\/builder \[primary/);
  assert.doesNotMatch(system, /slaves\/builder \[all/);
  assert.doesNotMatch(system, /worker/i);

  const briefing = prompts.peerBriefing({
    name: 'builder',
    from: 'lead',
    brief: 'Implement X',
    space: 'sw-1',
    channels: ['main'],
    seq: 3,
  });
  assert.match(briefing, /@lead \[done\]/);
  assert.doesNotMatch(briefing, /@coordinator \[done\]/);
  assert.doesNotMatch(briefing, /worker/i);

  assert.match(prompts.swarmUsageText, /\/swarm <task>/);
  assert.doesNotMatch(prompts.noSwarmText, /plan/i);
  assert.doesNotMatch(prompts.noSwarmText, /worker/i);
  assert.doesNotMatch(prompts.closeText, /worker/i);

  const status = prompts.statusText({
    space: { id: 'sw-1', title: 'T', state: 'open' },
    headSeq: 10,
    members: [
      {
        name: 'coordinator',
        addedBy: null,
        state: 'working',
        model: 'opencode-go/gpt-5#high',
        wakeMode: 'mentions',
        lastReadSeq: 5,
        lastNudgedSeq: 4,
        idleOrWorkingMs: 12000,
        workspace: 'inherit',
        channels: ['main'],
      },
      {
        name: 'builder',
        addedBy: 'coordinator',
        state: 'stopped',
        model: null,
        wakeMode: 'mentions',
        lastReadSeq: 10,
        lastNudgedSeq: 8,
        idleOrWorkingMs: 0,
        workspace: 'share',
        channels: ['main', 'ops'],
      },
    ],
    primaryAgents: [{ id: 'swarm/builder', mode: 'primary', source: 'swarm', description: 'Builds' }],
  });
  assert.match(status, /\| Member \| State \| Model \| Wake \| Read \| Nudged \| Idle \/ working \| Workspace \| Channels \|/);
  assert.match(status, /\| `@coordinator` _\(owner\)_ \| working \|/);
  assert.match(status, /\[##########----------\] 5\/10/);
  assert.match(status, /\| `@builder` _\(peer\)_ \| stopped \|/);
  assert.match(status, /\[####################\] 10\/10/);
  assert.match(status, /12s/);
  assert.doesNotMatch(status, /Available agents|swarm\/builder|skills?|mcps?/i);
});

test('runtimeResolveModelSelectsVariantsAndValidates', async () => {
  const ctx = {
    model: {
      list: async () => ({
        data: [
          {
            providerID: 'openai',
            id: 'gpt-5',
            variants: ['high', 'low', { id: 'medium' }],
          },
          {
            providerID: 'anthropic',
            id: 'claude-sonnet-4',
          },
        ],
      }),
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp' });
  assert.equal(await runtime.resolveModel(undefined), undefined);
  assert.equal(await runtime.resolveModel(null), undefined);
  assert.equal(await runtime.resolveModel(''), undefined);
  assert.deepEqual(await runtime.resolveModel('openai/gpt-5'), {
    id: 'gpt-5',
    providerID: 'openai',
  });
  assert.deepEqual(await runtime.resolveModel(' gpt-5 '), {
    id: 'gpt-5',
    providerID: 'openai',
  });
  assert.deepEqual(await runtime.resolveModel({ providerID: 'openai', id: 'gpt-5' }), {
    id: 'gpt-5',
    providerID: 'openai',
  });
  assert.deepEqual(await runtime.resolveModel('openai/gpt-5#high'), {
    id: 'gpt-5',
    providerID: 'openai',
    variant: 'high',
  });
  assert.deepEqual(await runtime.resolveModel('gpt-5#low'), {
    id: 'gpt-5',
    providerID: 'openai',
    variant: 'low',
  });
  assert.deepEqual(await runtime.resolveModel(' gpt-5#medium '), {
    id: 'gpt-5',
    providerID: 'openai',
    variant: 'medium',
  });
  assert.deepEqual(
    await runtime.resolveModel({ providerID: 'openai', id: 'gpt-5', variant: 'high', extra: 1 }),
    { id: 'gpt-5', providerID: 'openai', variant: 'high' },
  );
  assert.deepEqual(await runtime.resolveModel('gpt-5', 'low'), {
    id: 'gpt-5',
    providerID: 'openai',
    variant: 'low',
  });
  assert.deepEqual(await runtime.resolveModel('gpt-5', { variant: 'medium' }), {
    id: 'gpt-5',
    providerID: 'openai',
    variant: 'medium',
  });
  assert.deepEqual(
    await runtime.resolveModel({ providerID: 'openai', id: 'gpt-5', variant: 'high' }, 'high'),
    { id: 'gpt-5', providerID: 'openai', variant: 'high' },
  );
  assert.deepEqual(await runtime.resolveModel('anthropic/claude-sonnet-4#custom'), {
    id: 'claude-sonnet-4',
    providerID: 'anthropic',
    variant: 'custom',
  });

  const variantErrors = [
    'openai/gpt-5#turbo',
    { providerID: 'openai', id: 'gpt-5', variant: 'turbo' },
    ['gpt-5#high', 'low'],
    [{ providerID: 'openai', id: 'gpt-5', variant: 'high' }, 'low'],
  ];
  for (const item of variantErrors) {
    await assert.rejects(
      () => (Array.isArray(item)
        ? runtime.resolveModel(item[0], item[1])
        : runtime.resolveModel(item)),
      (err) => err.code === 'INVALID_ACTION'
        && err.details?.field === 'variant'
        && /unknown|conflict/i.test(err.details?.reason ?? ''),
      `rejects ${JSON.stringify(item)}`,
    );
  }
  const modelErrors = [
    42,
    [],
    { providerID: 'openai' },
    '  ',
    'missing/model',
    '#high',
    'openai/gpt-5#',
    'openai/gpt-5#high#low',
    { providerID: 'openai', id: 'gpt-5#high' },
  ];
  for (const bad of modelErrors) {
    await assert.rejects(
      () => runtime.resolveModel(bad),
      (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'model',
      `rejects ${JSON.stringify(bad)}`,
    );
  }
  for (const bad of ['', 42, 'high#low']) {
    await assert.rejects(
      () => runtime.resolveModel('gpt-5', bad),
      (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'variant',
      `rejects explicit variant ${JSON.stringify(bad)}`,
    );
  }
  await assert.rejects(
    () => runtime.resolveModel('gpt-5', { variant: '' }),
    (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'variant',
  );
  await assert.rejects(
    () => runtime.resolveModel(undefined, 'high'),
    (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'model',
  );
});

test('runtimeSwitchModelPassesOnlyIdProviderIDAndVariant', async () => {
  const calls = [];
  const ctx = {
    model: {
      list: async () => ({
        data: [{ providerID: 'openai', id: 'gpt-5', variants: ['high', 'low'] }],
      }),
    },
    session: {
      switchModel: async (args) => {
        calls.push(args);
      },
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp' });
  await runtime.switchModel({
    sessionID: 'ses-1',
    model: { providerID: 'openai', id: 'gpt-5', extra: 'dropped' },
  });
  await runtime.switchModel({ sessionID: 'ses-2', model: 'gpt-5' });
  await runtime.switchModel({ sessionID: 'ses-3', model: 'openai/gpt-5#high' });
  await runtime.switchModel({ sessionID: 'ses-4', model: 'gpt-5', variant: 'low' });
  await runtime.switchModel({
    sessionID: 'ses-5',
    model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
  });
  assert.equal(calls.length, 5);
  assert.deepEqual(calls[0], {
    sessionID: 'ses-1',
    model: { id: 'gpt-5', providerID: 'openai' },
  });
  assert.equal('variant' in calls[0].model, false);
  assert.deepEqual(calls[1], {
    sessionID: 'ses-2',
    model: { id: 'gpt-5', providerID: 'openai' },
  });
  assert.deepEqual(calls[2], {
    sessionID: 'ses-3',
    model: { id: 'gpt-5', providerID: 'openai', variant: 'high' },
  });
  assert.deepEqual(calls[3], {
    sessionID: 'ses-4',
    model: { id: 'gpt-5', providerID: 'openai', variant: 'low' },
  });
  assert.deepEqual(calls[4], {
    sessionID: 'ses-5',
    model: { id: 'gpt-5', providerID: 'openai', variant: 'high' },
  });
  for (const call of calls) {
    assert.equal('extra' in call.model, false);
    assert.equal(
      Object.keys(call.model).every((key) => ['id', 'providerID', 'variant'].includes(key)),
      true,
    );
  }

  await assert.rejects(
    () => runtime.switchModel({
      sessionID: 'ses-6',
      model: 'openai/gpt-5#missing',
    }),
    (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'variant',
  );
  await assert.rejects(
    () => runtime.switchModel({
      sessionID: 'ses-7',
      model: 'openai/gpt-5#high',
      variant: 'low',
    }),
    (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'variant',
  );

  const failing = createOpenCodeRuntime({
    ctx: {
      session: {
        switchModel: async () => {
          throw new Error('host switch failed');
        },
      },
    },
    prompts,
    rootDir: '/tmp',
  });
  await assert.rejects(
    () => failing.switchModel({
      sessionID: 'ses-8',
      model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
    }),
    (err) => err.code === 'DELIVERY_FAILED' && err.details?.action === 'switchModel',
  );

  const missingApi = createOpenCodeRuntime({
    ctx: { session: {} },
    prompts,
    rootDir: '/tmp',
  });
  await assert.rejects(
    () => missingApi.switchModel({
      sessionID: 'ses-9',
      model: { providerID: 'openai', id: 'gpt-5' },
    }),
    (err) => err.code === 'DELIVERY_FAILED' && err.details?.action === 'switchModel',
  );
});

test('emptyCatalogVariantsRejectsVariantWhileMissingFieldForwards', async () => {
  const calls = [];
  const ctx = {
    session: {
      create: async (args) => {
        calls.push(args);
        return { id: 'ses-new' };
      },
      switchModel: async () => {},
    },
    model: {
      list: async () => ({
        data: [
          { providerID: 'openai', id: 'gpt-5', name: 'GPT-5', variants: [] },
          { providerID: 'anthropic', id: 'claude-sonnet-4', name: 'Claude' },
        ],
      }),
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp', registry: makeRegistry() });

  const rejectCases = [
    'openai/gpt-5#high',
    { providerID: 'openai', id: 'gpt-5', variant: 'high' },
  ];
  for (const model of rejectCases) {
    await assert.rejects(
      () => runtime.resolveModel(model),
      (err) => err.code === 'INVALID_ACTION'
        && err.details?.field === 'variant'
        && err.details?.reason === 'unknown model variant "high" for openai/gpt-5'
        && err.details?.variant === 'high'
        && Array.isArray(err.details?.availableVariants)
        && err.details.availableVariants.length === 0,
      `rejects ${JSON.stringify(model)}`,
    );
  }
  await assert.rejects(
    () => runtime.createPeerSession({
      name: 'builder',
      model: 'openai/gpt-5#high',
      workspacePath: '/tmp/ws',
    }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'variant'
      && err.details?.reason === 'unknown model variant "high" for openai/gpt-5'
      && err.details?.availableVariants?.length === 0,
  );
  await assert.rejects(
    () => runtime.createPeerSession({
      name: 'builder',
      model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
      workspacePath: '/tmp/ws',
    }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'variant'
      && err.details?.reason === 'unknown model variant "high" for openai/gpt-5'
      && err.details?.availableVariants?.length === 0,
  );
  await assert.rejects(
    () => runtime.switchModel({
      sessionID: 'ses-1',
      model: 'openai/gpt-5#high',
    }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'variant'
      && err.details?.availableVariants?.length === 0,
  );
  assert.equal(calls.length, 0);

  // Row lacking `variants` array forwards the variant without catalog rejection.
  assert.deepEqual(await runtime.resolveModel('anthropic/claude-sonnet-4#custom'), {
    id: 'claude-sonnet-4',
    providerID: 'anthropic',
    variant: 'custom',
  });
  assert.deepEqual(await runtime.resolveModel({ providerID: 'anthropic', id: 'claude-sonnet-4', variant: 'custom' }), {
    id: 'claude-sonnet-4',
    providerID: 'anthropic',
    variant: 'custom',
  });
  await runtime.createPeerSession({
    name: 'builder',
    model: 'anthropic/claude-sonnet-4#custom',
    workspacePath: '/tmp/ws',
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].model, {
    providerID: 'anthropic',
    id: 'claude-sonnet-4',
    variant: 'custom',
  });
});

test('discoverAgentsIsAsyncAndCached', async (t) => {
  clearDiscoveryCache();
  t.after(() => clearDiscoveryCache());
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-agents-async-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, '.opencode', 'agents');
  await mkdir(agentDir, { recursive: true });
  const file = join(agentDir, 'cached.md');
  await writeFile(file, '---\nmode: primary\ndescription: First\n---\nBody\n');
  const options = { projectDir: root, projectOnly: true, now: () => 1000 };
  const promise = discoverAgents(options);
  assert.equal(typeof promise.then, 'function');
  const first = await promise;
  assert.equal(first.agents.find((agent) => agent.id === 'cached').description, 'First');

  await writeFile(file, '---\nmode: primary\ndescription: Second\n---\nBody\n');
  const cached = await discoverAgents(options);
  assert.equal(cached.agents.find((agent) => agent.id === 'cached').description, 'First');
  clearDiscoveryCache();
  const refreshed = await discoverAgents(options);
  assert.equal(refreshed.agents.find((agent) => agent.id === 'cached').description, 'Second');
});

test('runtimePrimaryAgentsCacheTtlAndResolveAgentIdUsesCache', async () => {
  const rows = [
    { id: 'primary-one', name: 'Primary One', description: 'Does primary work', mode: 'primary', hidden: false },
  ];
  const ctx = nativeCtx(rows);
  let now = 10000;
  const runtime = createOpenCodeRuntime({
    ctx,
    prompts,
    rootDir: '/tmp',
    registry: makeRegistry(),
    now: () => now,
  });
  assert.equal(runtime.primaryAgentsAt, null);
  await runtime.listPrimaryAgents();
  assert.equal(ctx.listCalls, 1);
  assert.equal(runtime.primaryAgentsAt, 10000);
  assert.equal(runtime.hasFreshPrimaryAgents(), true);

  now = 20000;
  assert.equal(await runtime.resolveAgentId('primary-one'), 'primary-one');
  assert.equal(ctx.listCalls, 1, 'fresh cache avoids refresh');

  now = 10000 + 60001;
  assert.equal(await runtime.resolveAgentId('primary-one'), 'primary-one');
  assert.equal(ctx.listCalls, 2, 'stale cache refreshes once');
  assert.equal(runtime.primaryAgentsAt, now);
});

test('boardService status omits primaryAgents and models refreshes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-agents-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ctx = nativeCtx([
    { id: 'primary-one', name: 'Primary One', description: 'Does primary work', mode: 'primary', hidden: false },
  ]);
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: root, registry: makeRegistry() });
  const backend = createSqliteBoardBackend({ root });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend });
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager: {
      async prepare() { return { mode: 'inherit', path: root, branch: null, rootDir: root }; },
      async inspect() { return { dirty: false, unmerged: false, head: null }; },
      async cleanup() { return { removed: false }; },
    },
    rateLimiter: { check() { return true; } },
    rootDir: root,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  const space = started.space.id;

  const models = await service.swarm(space, 'coordinator', { action: 'models' });
  assert.equal(ctx.listCalls, 1);
  assert.equal(models.primaryAgents.some((agent) => agent.id === 'primary-one'), true);

  const status = await service.swarm(space, 'coordinator', { action: 'status' });
  assert.equal(ctx.listCalls, 1, 'status action must not trigger a new scan');
  assert.equal('primaryAgents' in status, false, 'status must not include primaryAgents');

  const models2 = await service.swarm(space, 'coordinator', { action: 'models' });
  assert.equal(ctx.listCalls, 2, 'models action refreshes the agent cache');
  assert.equal(models2.primaryAgents.some((agent) => agent.id === 'primary-one'), true);
});
