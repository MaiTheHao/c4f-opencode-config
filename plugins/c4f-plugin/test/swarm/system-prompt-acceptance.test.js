import test from 'node:test';
import assert from 'node:assert/strict';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from '../../src/modules/swarm/adapters/opencode-plugin/hooks.js';
import { registerTools } from '../../src/modules/swarm/adapters/opencode-plugin/tools.js';
import { setup as pluginSetup } from '../../src/setup.js';
import { createBoundedLru } from '../../src/shared/index.js';
import * as swarmModule from '../../src/modules/swarm/index.js';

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

function makeToolsCtx() {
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
  return { tools, ctx };
}

test('acceptance: system prompt is byte-stable across turns with different unread', () => {
  const { ctx, hooks } = makeHookCtx();
  const resolved = {
    'ses-peer': {
      space: 'sw-1',
      member: { name: 'builder', addedBy: 'coordinator', killed: false, state: 'working' },
    },
  };
  let unread = { headSeq: 5, seenSeq: 2 };
  registerHooks(ctx, {
    boardService: {
      resolveSession: (sessionID) => resolved[sessionID] ?? null,
      isSpaceOpen: () => true,
    },
    wakeEngine: {
      unreadHead: () => unread,
      parkOnStop: () => ({ parked: true }),
    },
    runtime: { peekPrimaryAgents: () => [], wakeMember: async () => {} },
    prompts,
  });

  function runTurn(expectedUnread) {
    const event = {
      sessionID: 'ses-peer',
      system: [{ type: 'text', text: 'AGENT SYSTEM' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    };
    hooks.context(event);
    const parts = event.messages.at(-1).content;
    const notice = prompts.formatHeadNotice(expectedUnread);
    assert.equal(parts.at(-1).text, notice);
    assert.match(parts.at(-1).text, new RegExp(`#${expectedUnread.headSeq}`));
    for (const part of event.system) {
      assert.doesNotMatch(part.text, /^\[board\]/);
      assert.equal(part.text, part === event.system[0] ? 'AGENT SYSTEM' : prompts.swarmSystemPrompt({ role: 'peer' }));
    }
    return event;
  }

  const turn1 = runTurn({ headSeq: 5, seenSeq: 2 });
  unread = { headSeq: 7, seenSeq: 5 };
  const turn2 = runTurn({ headSeq: 7, seenSeq: 5 });

  assert.deepEqual(turn1.system, turn2.system);
  assert.deepEqual(turn1.system[0], { type: 'text', text: 'AGENT SYSTEM' });
  assert.equal(turn1.system[1].text, prompts.swarmSystemPrompt({ role: 'peer' }));
  assert.equal(turn1.system.length, 2);
  assert.equal(
    turn1.messages.at(-1).content.at(-1).text,
    prompts.formatHeadNotice({ headSeq: 5, seenSeq: 2 }),
  );
  assert.equal(
    turn2.messages.at(-1).content.at(-1).text,
    prompts.formatHeadNotice({ headSeq: 7, seenSeq: 5 }),
  );
});

test('acceptance: prompt budget and forbidden legacy tokens', () => {
  const peer = prompts.swarmSystemPrompt({ role: 'peer' });
  const owner = prompts.swarmSystemPrompt({ role: 'owner' });
  assert.equal(peer.includes(prompts.SWARM_TOOL_REFERENCE), true);
  assert.equal(owner.includes(prompts.SWARM_TOOL_REFERENCE), true);
  assert.equal(peer.length <= 3200, true, `peer length ${peer.length}`);
  assert.equal(owner.length <= 3200, true, `owner length ${owner.length}`);
  assert.equal(peer.split('[done]').length - 1, 1);
  for (const prompt of [peer, owner]) {
    assert.match(prompt, /never cherry-pick/);
    assert.doesNotMatch(prompt, /refs\/swarm/);
    assert.doesNotMatch(prompt, /branch is an isolated clone/i);
    assert.doesNotMatch(prompt, /Available agents/);
    assert.doesNotMatch(prompt, /Reference is in/i);
    assert.doesNotMatch(prompt, /action=help|action="help"/i);
    assert.doesNotMatch(prompt, /see instructions|see docs|see the docs/i);
  }
});

test('acceptance: swarm prompt is appended after host system part', () => {
  const { ctx, hooks } = makeHookCtx();
  const resolved = {
    'ses-owner': {
      space: 'sw-1',
      member: { name: 'coordinator', addedBy: null, killed: false, state: 'working' },
    },
  };
  registerHooks(ctx, {
    boardService: {
      resolveSession: (sessionID) => resolved[sessionID] ?? null,
      isSpaceOpen: () => true,
    },
    wakeEngine: { unreadHead: () => null, parkOnStop: () => ({ parked: true }) },
    runtime: { peekPrimaryAgents: () => [], wakeMember: async () => {} },
    prompts,
  });
  const event = {
    sessionID: 'ses-owner',
    system: [{ type: 'text', text: 'HOST' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  };
  hooks.context(event);
  const hostIndex = event.system.findIndex((part) => part.text === 'HOST');
  const swarmIndex = event.system.findIndex((part) => part.text === prompts.swarmSystemPrompt({ role: 'owner' }));
  assert.equal(hostIndex, 0);
  assert.equal(swarmIndex, 1);
  assert.equal(swarmIndex > hostIndex, true);
});

test('acceptance: workspace landing included for share only', async () => {
  const { tools, ctx } = makeToolsCtx();
  const boardService = {
    resolveSession: () => ({ space: 'sw-1', member: { name: 'coordinator', addedBy: null } }),
    swarm: async (space, caller, input) => ({
      peers: [{ name: 'p1', workspace: input.workspace ?? 'inherit' }],
      primaryAgents: [],
    }),
  };
  registerTools(ctx, { boardService, runtime: {} });
  const swarmTool = tools.find((tool) => tool.name === 'swarm');

  const result = await swarmTool.execute(
    { action: 'add', name: 'p1', brief: 'do', workspace: 'share' },
    { sessionID: 'ses-1' },
  );
  const parsed = JSON.parse(result.content);
  assert.equal(parsed.workspaceLanding, prompts.WORKSPACE_LANDING_TEXT);
  assert.equal(result.content.includes(prompts.WORKSPACE_LANDING_TEXT), true);

  for (const input of [
    { action: 'add', name: 'p1', brief: 'do', workspace: 'inherit' },
    { action: 'add', name: 'p1', brief: 'do' },
    { action: 'add', name: 'p1', brief: 'do', workspace: 'branch' },
    { action: 'status' },
  ]) {
    const result = await swarmTool.execute(input, { sessionID: 'ses-1' });
    const parsed = JSON.parse(result.content);
    assert.equal(parsed.workspaceLanding, undefined);
    assert.equal(result.content.includes(prompts.WORKSPACE_LANDING_TEXT), false);
  }
});

test('acceptance: peerBriefing format for single and grouped peers', () => {
  const single = prompts.peerBriefing({
    name: 'builder',
    from: 'lead',
    brief: 'Implement X',
    space: 'sw-1',
    channels: ['main'],
    seq: 4,
  });
  assert.match(single, /Channels: #main\. Default post channel: #main; use #main only for swarm-wide results\/decisions\/asks\./);
  assert.match(single, /Space: sw-1\. Brief at #4 on #main\. Finish with @lead \[done\] <summary>\./);
  assert.doesNotMatch(single, /copy \d+ of \d+/);
  assert.doesNotMatch(single, /sharding/);
  assert.doesNotMatch(single, /\[Peer 1 of 1\]/);

  const grouped = prompts.peerBriefing({
    name: 'builder-2',
    from: 'lead',
    brief: 'Implement X',
    space: 'sw-1',
    channels: ['main'],
    seq: 4,
    groupInfo: { base: 'builder', index: 2, count: 3 },
  });
  assert.match(grouped, /\(copy 2 of 3 in the @builder group/);
  assert.match(grouped, /index mod 3 == 1/);
  assert.match(grouped, /Finish with @lead \[done\] <summary>\./);
});

test('acceptance: boardWakeText renders metadata once', () => {
  const text = prompts.boardWakeText({
    seq: 4,
    channel: 'main',
    from: 'lead',
    name: 'builder',
    kind: 'POST',
    text: 'body line',
  });
  assert.equal(
    text,
    '[board] #4 POST from @lead in #main to @builder:\nbody line\n\nread_board for anything missed, then act.',
  );
  assert.match(text, /^\[board\] #4 POST from @lead in #main to @builder:\n/);
  assert.match(text, /\nbody line\n\nread_board for anything missed, then act\.$/);
  assert.equal(text.split('#4 POST from @lead in #main to @builder').length - 1, 1);
});

test('acceptance: boardWakeText clips long bodies to the wake preview budget', () => {
  assert.equal(prompts.WAKE_PREVIEW_CHARS, 600);
  const meta = {
    seq: 5,
    channel: 'main',
    from: 'lead',
    name: 'builder',
    kind: 'POST',
  };
  const exact = prompts.boardWakeText({ ...meta, text: 'b'.repeat(prompts.WAKE_PREVIEW_CHARS) });
  assert.equal(exact.includes('truncated'), false);
  assert.equal(
    exact,
    `[board] #5 POST from @lead in #main to @builder:\n${'b'.repeat(600)}\n\nread_board for anything missed, then act.`,
  );

  const longBody = 'a'.repeat(1000);
  const clipped = prompts.boardWakeText({ ...meta, text: longBody });
  assert.equal(
    clipped,
    `[board] #5 POST from @lead in #main to @builder:\n${'a'.repeat(600)}… [truncated 400 chars; call read_board for more]\n\nread_board for anything missed, then act.`,
  );
  assert.equal(clipped.includes('a'.repeat(601)), false);
  assert.equal(clipped.endsWith('\n\nread_board for anything missed, then act.'), true);
  assert.equal(clipped.includes('full text'), false);
});


test('acceptance: pipeline keeps swarm then model sections byte-identical per session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-accept-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hooks = {};
  const tools = [];
  const commands = [];
  const sent = [];
  const ctx = {
    location: { directory: root },
    options: {},
    permission: { assert: async () => {} },
    agent: { list: async () => ({ data: [] }) },
    model: { list: async () => ({ data: [] }) },
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose: async () => {} };
      },
      create: async () => ({ id: 'ses-peer-1' }),
      prompt: async (args) => { sent.push(args); },
      interrupt: async () => {},
    },
    tool: {
      transform: (callback) => {
        callback({ add(tool) { tools.push(tool); } });
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: (callback) => {
        callback({ add(command) { commands.push(command); } });
        return { dispose: async () => {} };
      },
    },
  };
  const dispose = await pluginSetup(ctx, { swarm: swarmModule });
  t.after(() => dispose());
  const context = dispose.context;

  // Model-insights contributor mock (slot 30) with a per-session snapshot LRU.
  let configText = 'MODEL CONFIG A';
  const snapshots = createBoundedLru({ max: 500 });
  context.addContributor({
    id: 'model-insights-mock',
    slot: 30,
    onContext: (event) => {
      const sessionID = event.sessionID;
      if (!snapshots.has(sessionID)) snapshots.set(sessionID, `<model_recommendations>${configText}</model_recommendations>`);
      const text = snapshots.get(sessionID);
      if (!event.system.some((part) => part.text === text)) {
        event.system.push({ type: 'text', text });
      }
    },
  });

  // Activate the owner through the real `/swarm` command.
  const start = commands.find((command) => command.name === 'swarm');
  assert.ok(start);
  await start.execute({ sessionID: 'ses-1', prompt: { text: 'plan the work' }, delivery: 'steer' });
  assert.equal(sent.length, 1);

  const modelContributor = context; // keep reference for clarity
  assert.ok(modelContributor);
  const event1 = { sessionID: 'ses-1', agent: 'primary', system: [{ type: 'text', text: 'HOST' }], messages: [] };
  await hooks.context(event1);
  const event2 = { sessionID: 'ses-1', agent: 'primary', system: [{ type: 'text', text: 'HOST' }], messages: [] };
  await hooks.context(event2);
  assert.equal(JSON.stringify(event1.system), JSON.stringify(event2.system));
  assert.equal(event1.system[0].text, 'HOST');
  assert.equal(event1.system[1].text, prompts.swarmSystemPrompt({ role: 'owner' }));
  assert.match(event1.system[2].text, /^<model_recommendations>MODEL CONFIG A<\/model_recommendations>$/);

  // Config change must not alter the existing session snapshot.
  configText = 'MODEL CONFIG B';
  const event3 = { sessionID: 'ses-1', agent: 'primary', system: [{ type: 'text', text: 'HOST' }], messages: [] };
  await hooks.context(event3);
  assert.equal(JSON.stringify(event1.system), JSON.stringify(event3.system));
});
