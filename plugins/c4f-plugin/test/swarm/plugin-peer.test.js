import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from '../../src/modules/swarm/adapters/opencode-plugin/hooks.js';
import { registerCommand } from '../../src/modules/swarm/adapters/opencode-plugin/command.js';
import { registerTools } from '../../src/modules/swarm/adapters/opencode-plugin/tools.js';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';
import { createSwarmContainer } from '../../src/modules/swarm/bootstrap/container.js';
import { createSwarmPlugin } from '../../src/modules/swarm/bootstrap/plugin.js';
import { defineSwarmAgent } from '../../src/modules/swarm/agents/factory.js';

function makeHookCtx() {
  const hooks = {};
  return {
    hooks,
    ctx: {
      session: {
        hook: async (name, callback) => {
          hooks[name] = callback;
          return { dispose: async () => {} };
        },
      },
    },
  };
}

function hookDeps({ resolved = {}, open = true, unread = null, agents = [] } = {}) {
  const parked = [];
  return {
    parked,
    deps: {
      boardService: {
        resolveSession: (sessionID) => resolved[sessionID] ?? null,
        isSpaceOpen: (space) => (typeof open === 'function' ? open(space) : open),
      },
      wakeEngine: {
        unreadHead: () => unread,
        parkOnStop: (space, name) => {
          parked.push({ space, name });
          return { parked: true };
        },
      },
      runtime: {
        peekPrimaryAgents: () => agents,
        wakeMember: async () => {},
      },
      prompts,
    },
  };
}

test('hooksUnshiftSwarmPromptForLivePeer', async () => {
  const { ctx, hooks } = makeHookCtx();
  const resolved = {
    'ses-owner': {
      space: 'sw-1',
      member: { name: 'coordinator', addedBy: null, killed: false, state: 'working' },
    },
    'ses-peer': {
      space: 'sw-1',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
  };
  const { deps } = hookDeps({
    resolved,
    agents: [{ id: 'swarm/builder', mode: 'primary', source: 'swarm', description: 'Builds' }],
    unread: { headSeq: 5, seenSeq: 2 },
  });
  registerHooks(ctx, deps);
  const notice = prompts.formatHeadNotice({ headSeq: 5, seenSeq: 2 });
  for (const sessionID of ['ses-owner', 'ses-peer']) {
    const role = sessionID === 'ses-owner' ? 'owner' : 'peer';
    const userMessage = { role: 'user', content: [{ type: 'text', text: 'hello' }] };
    const event = {
      sessionID,
      system: [{ type: 'text', text: 'AGENT SYSTEM' }],
      messages: [userMessage],
    };
    hooks.context(event);
    assert.equal(event.system.length, 2);
    assert.equal(event.system[0].text, 'AGENT SYSTEM');
    assert.equal(event.system[1].text, prompts.swarmSystemPrompt({ role }));
    for (const part of event.system) {
      assert.doesNotMatch(part.text, /^\[board\]/);
      assert.notEqual(part.text, notice);
    }
    const parts = event.messages.at(-1).content;
    assert.equal(parts.length, 2);
    assert.match(parts.at(-1).text, /^\[board\]/);
    assert.equal(parts.at(-1).text, notice);

    const compactEvent = {
      sessionID,
      system: [{ type: 'text', text: 'AGENT SYSTEM' }],
    };
    hooks.compaction(compactEvent);
    assert.equal(compactEvent.system.length, 2);
    assert.equal(compactEvent.system[0].text, 'AGENT SYSTEM');
    assert.equal(compactEvent.system[1].text, prompts.SWARM_COMPACTION_PROMPT);
    assert.doesNotMatch(compactEvent.system[1].text, /<swarm>/);
  }
});

test('hooksPushHeadNoticeIntoSystemWhenNoMessages', async () => {
  const { ctx, hooks } = makeHookCtx();
  const resolved = {
    'ses-peer': {
      space: 'sw-1',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
  };
  const { deps } = hookDeps({
    resolved,
    unread: { headSeq: 5, seenSeq: 2 },
  });
  registerHooks(ctx, deps);
  const event = {
    sessionID: 'ses-peer',
    system: [{ type: 'text', text: 'AGENT SYSTEM' }],
  };
  hooks.context(event);
  assert.equal(event.system.length, 3);
  assert.equal(event.system[0].text, 'AGENT SYSTEM');
  assert.equal(event.system[1].text, prompts.swarmSystemPrompt({ role: 'peer' }));
  assert.match(event.system[2].text, /^\[board\]/);
  assert.equal(event.system[2].text, prompts.formatHeadNotice({ headSeq: 5, seenSeq: 2 }));
});

test('hooksSkipClosedKilledAndNonSwarm', async () => {
  const { ctx, hooks } = makeHookCtx();
  const resolved = {
    'ses-closed': {
      space: 'sw-closed',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
    'ses-killed': {
      space: 'sw-open',
      member: { name: 'builder', addedBy: 'coordinator', killed: true, state: 'killed' },
    },
  };
  const { deps } = hookDeps({
    resolved,
    open: (space) => space === 'sw-open',
    unread: { headSeq: 5, seenSeq: 2 },
  });
  registerHooks(ctx, deps);
  for (const sessionID of ['ses-missing', 'ses-closed', 'ses-killed']) {
    const event = {
      sessionID,
      system: [{ type: 'text', text: 'AGENT SYSTEM' }],
    };
    hooks.context(event);
    assert.deepEqual(event.system, [{ type: 'text', text: 'AGENT SYSTEM' }]);

    const compact = {
      sessionID,
      system: [{ type: 'text', text: 'AGENT SYSTEM' }],
    };
    hooks.compaction(compact);
    assert.deepEqual(compact.system, [{ type: 'text', text: 'AGENT SYSTEM' }]);
  }
});

test('idleHookOnlyParksSpawnedPeers', async () => {
  const { ctx, hooks } = makeHookCtx();
  const resolved = {
    'ses-owner': {
      space: 'sw-1',
      member: { name: 'coordinator', addedBy: null, killed: false, state: 'working' },
    },
    'ses-peer': {
      space: 'sw-1',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
  };
  const { deps, parked } = hookDeps({ resolved });
  registerHooks(ctx, deps);
  await hooks['experimental.idle']({ sessionID: 'ses-owner' });
  assert.deepEqual(parked, []);
  await hooks['experimental.idle']({ sessionID: 'ses-peer' });
  assert.deepEqual(parked, [{ space: 'sw-1', name: 'builder' }]);
});

test('commandsExposeTaskStatusAndCloseDirectly', async () => {
  const commands = [];
  const ctx = {
    command: {
      transform: (callback) => {
        callback({
          add(command) {
            commands.push(command);
          },
        });
      },
    },
  };
  const calls = { ensure: 0, close: 0, swarm: [], read: 0 };
  const snapshot = {
    space: { id: 'sw-1', title: 'T', state: 'open' },
    headSeq: 10,
    members: [{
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
    }],
    primaryAgents: [{ id: 'swarm/builder', mode: 'primary', source: 'swarm', description: 'Builds' }],
  };
  const boardService = {
    resolveSession: (sessionID) => (sessionID === 'ses-1'
      ? { space: 'sw-1', member: { name: 'coordinator', addedBy: null } }
      : null),
    ensureCoordinator: async ({ sessionID }) => {
      calls.ensure += 1;
      assert.equal(sessionID, 'ses-1');
      return { space: { id: 'sw-1' } };
    },
    swarm: async (space, caller, input) => {
      calls.swarm.push(input);
      return snapshot;
    },
    readBoard: async () => {
      calls.read += 1;
      return { messages: [], headSeq: 0, lastReadSeq: 0 };
    },
    closeSpace: async () => {
      calls.close += 1;
      return { state: 'closed' };
    },
  };
  const sent = [];
  const runtime = {
    sendPrompt: async ({ sessionID, text, delivery }) => {
      sent.push({ sessionID, text, delivery });
    },
  };
  registerCommand(ctx, { boardService, runtime, prompts });

  assert.deepEqual(commands.map((command) => command.name), ['swarm', 'swarm-status', 'swarm-close']);
  const byName = Object.fromEntries(commands.map((command) => [command.name, command]));
  assert.equal(commands.some((command) => /board/i.test(command.name) || /board/i.test(command.description)), false);
  assert.equal(commands.some((command) => /plan/i.test(command.description)), false);

  await byName.swarm.execute({ sessionID: 'ses-1', prompt: { text: 'do the thing' }, delivery: 'queue' });
  assert.equal(calls.ensure, 1);
  assert.equal(sent.at(-1).text, prompts.swarmTaskPrompt({ task: 'do the thing', space: 'sw-1' }));
  assert.equal(sent.at(-1).sessionID, 'ses-1');
  assert.equal(sent.at(-1).delivery, 'queue');

  await byName.swarm.execute({ sessionID: 'ses-1', prompt: { text: '   ' }, delivery: 'steer' });
  assert.equal(calls.ensure, 1);
  assert.equal(sent.at(-1).text, prompts.swarmUsageText);

  await byName.swarm.execute({ sessionID: 'ses-1', prompt: { text: 'status' }, delivery: 'steer' });
  assert.equal(calls.ensure, 2);
  assert.equal(sent.at(-1).text, prompts.swarmTaskPrompt({ task: 'status', space: 'sw-1' }));

  await byName['swarm-status'].execute({ sessionID: 'ses-1', prompt: { text: '' }, delivery: 'steer' });
  assert.deepEqual(calls.swarm.at(-1), { action: 'status' });
  assert.equal(sent.at(-1).text, prompts.statusText(snapshot));

  await byName['swarm-status'].execute({ sessionID: 'ses-other', prompt: { text: '' }, delivery: 'steer' });
  assert.equal(sent.at(-1).text, prompts.noSwarmText);

  await byName['swarm-close'].execute({ sessionID: 'ses-1', prompt: { text: '' }, delivery: 'steer' });
  assert.equal(calls.close, 1);
  assert.equal(sent.at(-1).text, prompts.closeText);

  await byName['swarm-close'].execute({ sessionID: 'ses-other', prompt: { text: '' }, delivery: 'steer' });
  assert.equal(sent.at(-1).text, prompts.noSwarmText);
  assert.equal(calls.read, 0);
});

test('toolsDescriptionsMentionAgentNamespace', () => {
  const tools = [];
  const ctx = {
    tool: {
      transform: (callback) => {
        callback({
          add(tool) {
            tools.push(tool);
          },
        });
      },
    },
  };
  registerTools(ctx, { boardService: {}, runtime: {} });
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'post_message',
    'read_board',
    'swarm',
    'swarm_wait',
  ]);
  const swarmTool = tools.find((tool) => tool.name === 'swarm');
  const postTool = tools.find((tool) => tool.name === 'post_message');
  assert.match(swarmTool.description, /swarm\/<id>/);
  assert.match(swarmTool.description, /primary\/all/);
  assert.match(swarmTool.description, /any live peer may .*send @all/i);
  assert.match(swarmTool.description, /entire starting context/);
  assert.match(swarmTool.input.properties.agent.description, /swarm\/<id>/);
  assert.match(swarmTool.input.properties.agent.description, /primary\/all/);
  assert.match(swarmTool.input.properties.model.description, /provider\/id#variant/);
  assert.doesNotMatch(swarmTool.input.properties.model.description, /not supported/i);
  assert.equal(swarmTool.input.properties.variant.type, 'string');
  assert.match(swarmTool.input.properties.variant.description, /optional model variant/i);
  assert.match(postTool.description, /@all to wake peers/);
  assert.match(
    postTool.description,
    /Default: your home channel; channel:"main" addresses everyone\./,
  );

  for (const tool of tools) {
    assert.doesNotMatch(tool.description, /worker/i);
    assert.deepEqual(tool.options, { codemode: false, permission: tool.name });
  }
});

test('toolsDescriptionsMatchUpdatedSpec', () => {
  const tools = [];
  const ctx = {
    tool: {
      transform: (callback) => {
        callback({
          add(tool) {
            tools.push(tool);
          },
        });
      },
    },
  };
  registerTools(ctx, { boardService: {}, runtime: {} });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  assert.match(
    byName.swarm_wait.description,
    /Ends your turn immediately; put any post_message in the same response\./,
  );
  assert.match(
    byName.swarm_wait.description,
    /mentions_only \(default true\) wakes only for @you\/@group\/@all\/@#channel; set false when free\./,
  );
  assert.match(
    byName.read_board.description,
    /Oldest first\. Each message has #seq, author, time, channel, kind\. Use since to page, seqs for exact messages\./,
  );
  assert.match(
    byName.post_message.description,
    /Default: your home channel; channel:"main" addresses everyone\./,
  );
  assert.match(byName.post_message.description, /@all to wake peers/);
  assert.match(byName.swarm.input.properties.workspace.description, /workspaceLanding/);
  assert.match(byName.swarm.input.properties.workspace.description, /landing/i);
});

test('swarmToolAddIncludesWorkspaceLandingOnlyForShareOrBranch', async () => {
  const tools = [];
  const ctx = {
    tool: {
      transform: (callback) => {
        callback({
          add(tool) {
            tools.push(tool);
          },
        });
      },
    },
    permission: { assert: async () => {} },
  };
  const boardService = {
    resolveSession: () => ({ space: 'sw-1', member: { name: 'coordinator', addedBy: null } }),
    swarm: async (space, caller, input) => ({
      peers: [{ name: 'p1', workspace: input.workspace ?? 'inherit' }],
      primaryAgents: [],
    }),
  };
  registerTools(ctx, { boardService, runtime: {} });
  const swarmTool = tools.find((tool) => tool.name === 'swarm');

  const shared = await swarmTool.execute(
    { action: 'add', name: 'p1', brief: 'do', workspace: 'share' },
    { sessionID: 'ses-1' },
  );
  const sharedParsed = JSON.parse(shared.content);
  assert.equal(sharedParsed.workspaceLanding, prompts.WORKSPACE_LANDING_TEXT);
  assert.equal(shared.content.includes(prompts.WORKSPACE_LANDING_TEXT), true);

  for (const input of [
    { action: 'add', name: 'p1', brief: 'do', workspace: 'inherit' },
    { action: 'add', name: 'p1', brief: 'do' },
  ]) {
    const result = await swarmTool.execute(input, { sessionID: 'ses-1' });
    const parsed = JSON.parse(result.content);
    assert.equal(parsed.workspaceLanding, undefined);
    assert.equal(result.content.includes(prompts.WORKSPACE_LANDING_TEXT), false);
  }

  const status = await swarmTool.execute({ action: 'status' }, { sessionID: 'ses-1' });
  const statusParsed = JSON.parse(status.content);
  assert.equal(statusParsed.workspaceLanding, undefined);
  assert.equal(status.content.includes(prompts.WORKSPACE_LANDING_TEXT), false);
});

function createPluginCtx(root, events) {
  const hooks = {};
  const tools = [];
  const commands = [];
  const updates = [];
  const ctx = {
    location: { directory: root },
    agent: {
      transform: async (callback) => {
        events.push('agent.transform');
        callback({
          update(id, updater) {
            const target = { id };
            updater(target);
            updates.push(target);
          },
        });
        return { dispose: async () => {} };
      },
      list: async () => {
        events.push('agent.list');
        return {
          location: { directory: root },
          data: [
            { id: 'slaves/builder', name: 'Native Builder', description: 'Native', mode: 'all', hidden: false },
          ],
        };
      },
    },
    session: {
      hook: async (name, callback) => {
        events.push(`hook:${name}`);
        hooks[name] = callback;
        return { dispose: async () => {} };
      },
      create: async () => ({ id: 'ses-created' }),
      prompt: async () => {},
      interrupt: async () => {},
    },
    tool: {
      transform: (callback) => {
        events.push('tool.transform');
        callback({
          add(tool) {
            tools.push(tool);
          },
        });
      },
    },
    command: {
      transform: (callback) => {
        events.push('command.transform');
        callback({
          add(command) {
            commands.push(command);
          },
        });
      },
    },
    model: {
      list: async () => ({ data: [] }),
    },
  };
  return { ctx, hooks, tools, commands, updates };
}

test('pluginSetupRegistersAgentsThenWarmsAndTools', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-plugin-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = [];
  const { ctx, hooks, tools, commands, updates } = createPluginCtx(root, events);
  const plugin = createSwarmPlugin({
    rootDir: root,
    definitions: [defineSwarmAgent({ id: 'probe', name: 'Probe', description: 'Probe agent' })],
  });
  const cleanup = await plugin.setup(ctx);
  t.after(() => cleanup());

  assert.equal(events.indexOf('agent.transform') >= 0, true);
  assert.equal(events.indexOf('agent.list') >= 0, true);
  assert.equal(events.indexOf('agent.transform') < events.indexOf('agent.list'), true);
  assert.equal(events.indexOf('agent.transform') < events.indexOf('tool.transform'), true);
  assert.equal(updates.some((agent) => agent.id === 'swarm/probe' && agent.name === 'Probe'), true);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'post_message',
    'read_board',
    'swarm',
    'swarm_wait',
  ]);
  assert.deepEqual(commands.map((command) => command.name), ['swarm', 'swarm-status', 'swarm-close']);
  assert.equal(typeof hooks.context, 'function');
  assert.equal(typeof hooks.compaction, 'function');
  assert.equal(typeof hooks['experimental.idle'], 'function');

  const root2 = await mkdtemp(join(tmpdir(), 'c4f-swarm-plugin-min-'));
  t.after(() => rm(root2, { recursive: true, force: true }));
  const events2 = [];
  const minimal = createPluginCtx(root2, events2);
  delete minimal.ctx.agent;
  const plugin2 = createSwarmPlugin({ rootDir: root2, definitions: [] });
  const cleanup2 = await plugin2.setup(minimal.ctx);
  t.after(() => cleanup2());
  assert.deepEqual(minimal.tools.map((tool) => tool.name).sort(), [
    'post_message',
    'read_board',
    'swarm',
    'swarm_wait',
  ]);
  assert.deepEqual(minimal.commands.map((command) => command.name), ['swarm', 'swarm-status', 'swarm-close']);
});

test('pluginSetupDisposesEveryRegistrationHandle', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-plugin-dispose-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const disposed = [];
  const handle = (name) => ({ dispose: async () => { disposed.push(name); } });
  let toolCalls = 0;
  const ctx = {
    location: { directory: root },
    agent: {
      transform: async (callback) => {
        callback({ update() {} });
        return handle('agent');
      },
    },
    tool: {
      transform: (callback) => {
        toolCalls += 1;
        callback({ add() {} });
        return handle(`tool:${toolCalls}`);
      },
    },
    command: {
      transform: (callback) => {
        callback({ add() {} });
        return handle('command');
      },
    },
    session: {
      hook: async (name, callback) => {
        callback;
        return handle(`hook:${name}`);
      },
    },
  };

  const plugin = createSwarmPlugin({ rootDir: root, definitions: [] });
  const cleanup = await plugin.setup(ctx);
  await cleanup();
  assert.deepEqual(disposed.sort(), [
    'agent',
    'command',
    'hook:compaction',
    'hook:context',
    'hook:experimental.idle',
    'hook:experimental.step',
    'tool:1',
    'tool:2',
    'tool:3',
    'tool:4',
  ].sort());
});

test('containerWiresRegistryAndPeerRuntime', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-container-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ctx = {
    agent: {
      list: async () => ({
        location: { directory: root },
        data: [
          { id: 'slaves/builder', name: 'Native Builder', description: 'Native', mode: 'all', hidden: false },
        ],
      }),
    },
  };
  const container = createSwarmContainer({
    rootDir: root,
    ctx,
    definitions: [defineSwarmAgent({ id: 'builder', name: 'Builder', description: 'Builds' })],
  });
  t.after(() => container.backend.close());

  assert.equal(container.registry.get('builder').name, 'Builder');
  const agents = await container.runtime.listPrimaryAgents();
  assert.equal(agents.some((agent) => agent.id === 'swarm/builder' && agent.source === 'swarm'), true);
  assert.equal(agents.some((agent) => agent.id === 'swarms/builder'), false);
  assert.equal(agents.some((agent) => agent.id === 'slaves/builder' && agent.source === 'native'), true);
  assert.equal(container.runtime.peekPrimaryAgents().length, agents.length);

  const started = await container.boardService.ensureCoordinator({ sessionID: 'ses-container' });
  const result = await container.boardService.swarm(started.space.id, started.member, { action: 'status' });
  assert.equal(result.primaryAgents.some((agent) => agent.source === 'swarm'), true);
});
