import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';
import { registerHooks } from '../../src/modules/swarm/adapters/opencode-plugin/hooks.js';
import { createOpenCodeRuntime } from '../../src/modules/swarm/adapters/opencode-runtime/runtime.js';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../../src/modules/swarm/core/board-service.js';
import { createSwarmContainer } from '../../src/modules/swarm/bootstrap/container.js';

function makeInstructionCtx({ failPut = false } = {}) {
  const hooks = {};
  const entries = new Map();
  const calls = { put: [], remove: [], list: [] };
  const ctx = {
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose: async () => {} };
      },
      instructions: {
        entry: {
          async list({ sessionID }) {
            calls.list.push(sessionID);
            const value = entries.get(sessionID);
            return value === undefined ? [] : [{ key: 'c4f.swarm.role', value }];
          },
          async put({ sessionID, key, value }) {
            calls.put.push({ sessionID, key, value });
            if (failPut) throw new Error('put failed');
            entries.set(sessionID, value);
          },
          async remove({ sessionID, key }) {
            calls.remove.push({ sessionID, key });
            entries.delete(sessionID);
          },
        },
      },
    },
  };
  return { ctx, hooks, entries, calls };
}

function makeHookDeps({ resolved, unread = null, parked = [] } = {}) {
  return {
    boardService: {
      resolveSession: (sessionID) => resolved[sessionID] ?? null,
      isSpaceOpen: () => true,
    },
    wakeEngine: {
      unreadHead: () => unread,
      parkOnStop: (space, name) => {
        parked.push({ space, name });
        return { parked: true };
      },
    },
    runtime: { peekPrimaryAgents: () => [], wakeMember: async () => {} },
    prompts,
  };
}

test('native instructions replace system prompt and auto-put role', async () => {
  const { ctx, hooks, calls } = makeInstructionCtx();
  const resolved = {
    'ses-peer': {
      space: 'sw-1',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
    'ses-owner': {
      space: 'sw-1',
      member: { name: 'coordinator', addedBy: null, killed: false, state: 'working' },
    },
  };
  const deps = makeHookDeps({ resolved, unread: { headSeq: 5, seenSeq: 2 } });
  registerHooks(ctx, deps);

  for (const [sessionID, role] of [['ses-peer', 'peer'], ['ses-owner', 'owner']]) {
    const event = {
      sessionID,
      system: [{ type: 'text', text: 'AGENT SYSTEM' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    };
    await hooks.context(event);
    assert.deepEqual(event.system, [{ type: 'text', text: 'AGENT SYSTEM' }]);
    assert.deepEqual(event.messages[0].content, [
      { type: 'text', text: 'hello' },
      { type: 'text', text: prompts.formatHeadNotice({ headSeq: 5, seenSeq: 2 }) },
    ]);
    assert.equal(
      calls.put.some((call) => (
        call.sessionID === sessionID
        && call.key === 'c4f.swarm.role'
        && call.value === prompts.swarmSystemPrompt({ role })
      )),
      true,
    );
  }
});

test('context falls back to system prompt when instruction put fails', async () => {
  const { ctx, hooks } = makeInstructionCtx({ failPut: true });
  const resolved = {
    'ses-peer': {
      space: 'sw-1',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
  };
  const deps = makeHookDeps({ resolved, unread: { headSeq: 3, seenSeq: 1 } });
  registerHooks(ctx, deps);
  const event = {
    sessionID: 'ses-peer',
    system: [{ type: 'text', text: 'AGENT SYSTEM' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  };
  await hooks.context(event);
  assert.equal(event.system.length, 2);
  assert.equal(event.system[1].text, prompts.swarmSystemPrompt({ role: 'peer' }));
});

test('experimental.step pushes head notice with metadata and never mutates system', async () => {
  const { ctx, hooks } = makeInstructionCtx();
  const resolved = {
    'ses-peer': {
      space: 'sw-1',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
  };
  let unread = { headSeq: 5, seenSeq: 2 };
  const deps = makeHookDeps({ resolved, unread });
  deps.wakeEngine.unreadHead = () => unread;
  registerHooks(ctx, deps);

  const event = { sessionID: 'ses-peer', first: true, messages: [] };
  hooks['experimental.step'](event);
  assert.equal(event.system, undefined);
  assert.equal(event.messages.length, 1);
  assert.equal(event.messages[0].text, prompts.formatHeadNotice({ headSeq: 5, seenSeq: 2 }));
  assert.deepEqual(event.messages[0].metadata, {
    'c4f.swarm.head-notice': { headSeq: 5, seenSeq: 2 },
  });

  hooks['experimental.step'](event);
  assert.equal(event.messages.length, 1, 'same unread notice is not duplicated on later steps');

  unread = { headSeq: 8, seenSeq: 5 };
  const next = { sessionID: 'ses-peer', first: false, messages: [] };
  hooks['experimental.step'](next);
  assert.equal(next.messages.length, 1);
  assert.deepEqual(next.messages[0].metadata['c4f.swarm.head-notice'], {
    headSeq: 8,
    seenSeq: 5,
  });
});

test('idle hook defers only for background work owned by the idle session', async () => {
  const { ctx, hooks } = makeInstructionCtx();
  const resolved = {
    'ses-peer': {
      space: 'sw-1',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
  };
  const parked = [];
  const deps = makeHookDeps({ resolved, parked });
  registerHooks(ctx, deps);

  await hooks['experimental.idle']({
    sessionID: 'ses-peer',
    background: [{ kind: 'shell', sessionID: 'ses-peer', shellID: 'sh-1', command: 'sleep' }],
  });
  assert.deepEqual(parked, []);

  await hooks['experimental.idle']({
    sessionID: 'ses-peer',
    background: [{ kind: 'shell', sessionID: 'ses-child', shellID: 'sh-2', command: 'x' }],
  });
  assert.deepEqual(parked, [{ space: 'sw-1', name: 'builder' }]);
});

test('runtime resolves persistent provider-agnostically from route, api and model capabilities', async () => {
  const rows = [
    {
      providerID: 'anthropic',
      id: 'claude-sonnet-4',
      source: { route: { reasoning: { supported: true, effort: ['low', 'high', 'disabled'] } } },
    },
    {
      providerID: 'google',
      id: 'gemini-3',
      variants: ['low', { id: 'disabled', settings: { reasoningEffort: 'disabled' } }],
    },
    {
      providerID: 'acme',
      id: 'm1',
      variants: [],
      api: { capabilities: { reasoning: { supported: true, effort: ['low', 'disabled'] } } },
    },
    {
      providerID: 'acme',
      id: 'm2',
      variants: ['low'],
      capabilities: { reasoning: { supported: true, effort: ['low'] } },
    },
    {
      providerID: 'openai',
      id: 'gpt-5',
      variants: ['high', 'low'],
    },
  ];
  const ctx = { model: { list: async () => ({ data: rows }) } };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp' });

  assert.deepEqual(await runtime.resolveModel('anthropic/claude-sonnet-4#persistent'), {
    id: 'claude-sonnet-4',
    providerID: 'anthropic',
    variant: 'persistent',
  });
  assert.deepEqual(await runtime.resolveModel('anthropic/claude-sonnet-4#disabled'), {
    id: 'claude-sonnet-4',
    providerID: 'anthropic',
    variant: 'persistent',
  });
  assert.deepEqual(await runtime.resolveModel('google/gemini-3', { variant: 'persistent' }), {
    id: 'gemini-3',
    providerID: 'google',
    variant: 'persistent',
  });
  assert.deepEqual(await runtime.resolveModel('acme/m1#persistent'), {
    id: 'm1',
    providerID: 'acme',
    variant: 'persistent',
  });

  for (const model of ['acme/m2#persistent', 'openai/gpt-5#persistent', 'acme/m2#disabled']) {
    await assert.rejects(
      () => runtime.resolveModel(model),
      (err) => err.code === 'INVALID_ACTION'
        && err.details?.field === 'variant'
        && err.details?.variant === 'persistent',
      `rejects ${model}`,
    );
  }

  const models = await runtime.listModels();
  const claude = models.find((row) => row.id === 'claude-sonnet-4');
  assert.equal(claude.reasoning.supported, true);
  assert.equal(claude.reasoning.persistent, true);
  assert.deepEqual(claude.reasoning.efforts, ['low', 'high', 'persistent']);
  const m2 = models.find((row) => row.id === 'm2');
  assert.equal(m2.reasoning.persistent, false);
  const gpt5 = models.find((row) => row.id === 'gpt-5');
  assert.equal(gpt5.reasoning, undefined);
  assert.deepEqual(gpt5.variants, ['high', 'low']);
});

test('runtime strips inherited persistent variant unless explicitly opted in', async () => {
  const created = [];
  const rows = [{
    providerID: 'openai',
    id: 'gpt-5',
    variants: ['high', { id: 'persistent', settings: { reasoningEffort: 'disabled' } }],
  }];
  const ctx = {
    model: { list: async () => ({ data: rows }) },
    session: {
      async get({ sessionID }) {
        assert.equal(sessionID, 'ses-parent');
        return { id: sessionID, model: { providerID: 'openai', id: 'gpt-5', variant: 'persistent' } };
      },
      async create(args) {
        created.push(args);
        return { id: 'ses-child' };
      },
    },
  };
  const runtime = createOpenCodeRuntime({ ctx, prompts, rootDir: '/tmp' });

  await runtime.createPeerSession({
    name: 'inherited',
    parentSessionID: 'ses-parent',
    workspacePath: '/tmp/ws',
  });
  assert.deepEqual(created[0].model, { providerID: 'openai', id: 'gpt-5' });
  assert.equal('variant' in created[0].model, false);

  await runtime.createPeerSession({
    name: 'explicit',
    model: 'openai/gpt-5#persistent',
    workspacePath: '/tmp/ws',
  });
  assert.deepEqual(created[1].model, {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'persistent',
  });
});

test('models metadata is surfaced through runtime and board action', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const row = {
    providerID: 'acme',
    id: 'chat-1',
    name: 'Chat 1',
    variants: [{ id: 'persistent', settings: { reasoningEffort: 'disabled' } }],
    source: { route: { reasoning: { supported: true, effort: ['low', 'disabled'] } } },
  };
  const ctx = {
    agent: { list: async () => ({ data: [] }) },
    model: { list: async () => ({ data: [row] }) },
  };
  const container = createSwarmContainer({ rootDir: root, ctx, definitions: [] });
  t.after(() => container.backend.close());
  const started = await container.boardService.ensureCoordinator({ sessionID: 'ses-owner' });
  const result = await container.boardService.swarm(started.space.id, started.member, {
    action: 'models',
  });
  assert.equal(Array.isArray(result.models), true);
  assert.equal(Array.isArray(result.primaryAgents), true);
  assert.equal(result.models[0].reasoning.persistent, true);
  assert.equal(result.models[0].reasoning.supported, true);
  assert.deepEqual(result.models[0].variants, row.variants);

  const status = await container.boardService.swarm(started.space.id, started.member, {
    action: 'status',
  });
  assert.equal('primaryAgents' in status, false);
});

test('add inherits base model without persistent while explicit model action may opt in', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-inherit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = { create: [], brief: [], switchModel: [] };
  const runtime = {
    async createPeerSession(input) {
      records.create.push(input);
      return { sessionID: `ses-${input.name}`, workspacePath: input.workspacePath };
    },
    async briefPeer(input) { records.brief.push(input); },
    async resolveModel(model) {
      if (!model) return undefined;
      const [base, variant] = String(model).split('#');
      const id = base.includes('/') ? base.split('/')[1] : base;
      return {
        providerID: 'openai',
        id,
        ...(variant ? { variant } : {}),
      };
    },
    async switchModel(input) { records.switchModel.push(input); },
    async interruptTurn() {},
  };
  const backend = createSqliteBoardBackend({ root });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend });
  let nowValue = 1000;
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager: {
      async prepare(input) {
        return { mode: input.mode, path: `/tmp/${input.name}`, rootDir: input.rootDir };
      },
      async inspect() { return { dirty: false }; },
      async cleanup() {},
    },
    rateLimiter: { check() { return true; } },
    clock: () => { nowValue += 1; return nowValue; },
    rootDir: root,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  backend.transaction(() => {
    backend.roster(started.space.id).update('coordinator', {
      model: 'openai/gpt-5#persistent',
    });
  });

  await service.swarm(started.space.id, 'coordinator', {
    action: 'add',
    name: 'child',
    brief: 'inherit me',
  });
  assert.deepEqual(records.create[0].model, { providerID: 'openai', id: 'gpt-5' });
  assert.equal(backend.roster(started.space.id).get('child').model, 'openai/gpt-5');

  await service.swarm(started.space.id, 'coordinator', {
    action: 'add',
    name: 'optedin',
    brief: 'be persistent',
    model: 'openai/gpt-5#persistent',
  });
  assert.deepEqual(records.create[1].model, {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'persistent',
  });
  assert.equal(backend.roster(started.space.id).get('optedin').model, 'openai/gpt-5#persistent');

  await service.swarm(started.space.id, 'coordinator', {
    action: 'model',
    name: 'child',
    model: 'openai/gpt-5',
    variant: 'persistent',
  });
  assert.deepEqual(records.switchModel.at(-1).model, {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'persistent',
  });
});

test('instructions auto-put before brief and auto-remove on kill and close', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-roles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const instructions = {
    async putRole(sessionID, role) {
      calls.push({ op: 'put', sessionID, role });
      return true;
    },
    async removeRole(sessionID) {
      calls.push({ op: 'remove', sessionID });
      return true;
    },
  };
  const backend = createSqliteBoardBackend({ root });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend });
  let nowValue = 1000;
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: {
      async createPeerSession(input) {
        return { sessionID: `ses-${input.name}`, workspacePath: input.workspacePath };
      },
      async briefPeer() {
        calls.push({ op: 'brief' });
      },
      async resolveModel() { return undefined; },
      async switchModel() {},
      async interruptTurn() {},
    },
    workspaceManager: {
      async prepare(input) {
        return { mode: input.mode, path: `/tmp/${input.name}`, rootDir: input.rootDir };
      },
      async inspect() { return { dirty: false }; },
      async cleanup() {},
    },
    rateLimiter: { check() { return true; } },
    clock: () => { nowValue += 1; return nowValue; },
    rootDir: root,
    instructions,
  });

  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  assert.deepEqual(calls[0], { op: 'put', sessionID: 'ses-owner', role: 'owner' });

  await service.swarm(started.space.id, 'coordinator', {
    action: 'add',
    name: 'helper',
    brief: 'do work',
  });
  const putIndex = calls.findIndex((call) => call.op === 'put' && call.sessionID === 'ses-helper');
  const briefIndex = calls.findIndex((call) => call.op === 'brief');
  assert.equal(putIndex >= 0, true);
  assert.equal(briefIndex > putIndex, true);
  assert.equal(calls[putIndex].role, 'peer');

  await service.swarm(started.space.id, 'coordinator', {
    action: 'kill',
    name: 'helper',
  });
  assert.equal(calls.some((call) => call.op === 'remove' && call.sessionID === 'ses-helper'), true);

  await service.closeSpace(started.space.id, 'coordinator');
  assert.equal(calls.some((call) => call.op === 'remove' && call.sessionID === 'ses-owner'), true);
});
