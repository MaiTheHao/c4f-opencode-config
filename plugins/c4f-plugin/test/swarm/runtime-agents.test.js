import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenCodeRuntime } from '../../src/modules/swarm/adapters/opencode-runtime/runtime.js';
import { createSwarmAgentRegistry } from '../../src/modules/swarm/agents/registry.js';
import { defineSwarmAgent } from '../../src/modules/swarm/agents/factory.js';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';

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

  const system = prompts.swarmSystemPrompt({
    availableAgents: [
      { id: 'swarm/builder', mode: 'primary', source: 'swarm', description: 'Builds things' },
      { id: 'slaves/builder', mode: 'all', source: 'native', description: 'Native builder' },
    ],
  });
  assert.match(system, /swarm\/builder \[primary, swarm\]: Builds things/);
  assert.match(system, /slaves\/builder \[all, native\]: Native builder/);
  assert.match(system, /read_board/);
  assert.match(system, /post_message/);
  assert.match(system, /swarm_wait/);
  assert.match(system, /sleep|poll/i);
  assert.match(system, /delivered directly to your session/);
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

  assert.match(prompts.planRemovedText(), /\/swarm plan/);
  assert.match(prompts.planRemovedText(), /\/swarm <task>/);
  assert.doesNotMatch(prompts.noSwarmText, /plan/i);
  assert.doesNotMatch(prompts.noSwarmText, /worker/i);
  assert.doesNotMatch(prompts.closeText, /worker/i);

  const status = prompts.statusText({
    space: { id: 'sw-1', title: 'T', state: 'open' },
    members: [
      { name: 'coordinator', addedBy: null, state: 'working' },
      { name: 'builder', addedBy: 'coordinator', state: 'stopped' },
    ],
    primaryAgents: [{ id: 'swarm/builder', mode: 'primary', source: 'swarm', description: 'Builds' }],
  });
  assert.match(status, /@coordinator \[owner\]/);
  assert.match(status, /@builder \[peer\]/);
  assert.match(status, /swarm\/builder \[primary, swarm\]: Builds/);
});
