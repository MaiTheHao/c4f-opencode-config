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

test('hooksSkipHeadNoticeWhenNoUserTailAndNeverMutateSystem', async () => {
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
  assert.equal(event.system.length, 2);
  assert.equal(event.system[0].text, 'AGENT SYSTEM');
  assert.equal(event.system[1].text, prompts.swarmSystemPrompt({ role: 'peer' }));
  assert.equal(event.system.some((part) => /^\[board\]/.test(part.text)), false);

  // Tail must be a user message with array content; assistant/string forms skip.
  for (const messages of [
    [{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }],
    [{ role: 'user', content: 'plain string' }],
    [{ role: 'user', content: [{ type: 'text', text: 'earlier' }] }, { role: 'assistant', content: [] }],
  ]) {
    const withMessages = {
      sessionID: 'ses-peer',
      system: [{ type: 'text', text: 'AGENT SYSTEM' }],
      messages,
    };
    hooks.context(withMessages);
    assert.equal(
      withMessages.system.some((part) => /^\[board\]/.test(part.text)),
      false,
      'notice must never be pushed into event.system',
    );
    assert.equal(
      messages.some((message) => Array.isArray(message.content)
        && message.content.some((part) => /^\[board\]/.test(part.text))),
      false,
    );
  }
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

function collectRegisteredTools(boardService = {}, runtime = {}) {
  const tools = [];
  const permissionCalls = [];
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
    permission: {
      assert: async (arg) => {
        permissionCalls.push(arg);
      },
    },
  };
  registerTools(ctx, { boardService, runtime });
  return { tools, permissionCalls };
}

const EXPECTED_TOOL_SCHEMAS = {
  swarm: {
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: ['status', 'models', 'title', 'add', 'kill', 'model', 'channel', 'task', 'inspect'],
      },
      name: { type: 'string' },
      n: { type: 'integer', minimum: 1 },
      tasks: { type: 'array', items: { type: 'string' } },
      brief: { type: 'string' },
      model: { type: 'string' },
      variant: { type: 'string' },
      agent: { type: 'string' },
      workspace: { type: 'string', enum: ['inherit', 'share'] },
      channels: { type: 'array', items: { type: 'string' } },
      discard_changes: { type: 'boolean' },
      all: { type: 'boolean' },
      op: { type: 'string', enum: ['create', 'archive', 'subscribe', 'unsubscribe', 'list'] },
      task_op: {
        type: 'string',
        enum: [
          'create', 'accept', 'list', 'get', 'claim', 'complete',
          'approve', 'reject', 'fail', 'release', 'cancel', 'land',
        ],
      },
      task: { type: 'object' },
      channel: { type: 'string' },
      topic: { type: 'string' },
      title: { type: 'string' },
    },
  },
  post_message: {
    required: ['text'],
    properties: {
      text: { type: 'string' },
      channel: { type: 'string' },
    },
  },
  read_board: {
    properties: {
      limit: { type: 'integer', minimum: 1 },
      seqs: { type: 'array', items: { type: 'integer', minimum: 0 } },
      since: { type: 'integer', minimum: 0 },
      status: { type: 'boolean' },
      channel: { type: 'string' },
    },
  },
  swarm_wait: {
    required: ['since'],
    properties: {
      since: { type: 'integer', minimum: 0 },
      mentions_only: { type: 'boolean' },
    },
  },
};

const POINTER_PHRASE_PATTERNS = [
  /Reference is in/i,
  /action\s*=\s*["']?help/i,
  /call[^.\n]{0,24}\bhelp\b/i,
  /see instructions|see the instructions|see docs|see the docs/i,
  /look up/i,
];

test('toolsDescriptionsAreShortSelfContainedAndUseful', () => {
  const { tools, permissionCalls } = collectRegisteredTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'post_message',
    'read_board',
    'swarm',
    'swarm_wait',
  ]);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0, `${tool.name} must have a description`);
    assert.ok(
      Buffer.byteLength(tool.description) <= 300,
      `${tool.name} description is ${Buffer.byteLength(tool.description)} bytes (max 300)`,
    );
    assert.doesNotMatch(tool.description, /\bworker\b/i);
    assert.deepEqual(tool.options, { codemode: false, permission: tool.name });
    for (const pattern of POINTER_PHRASE_PATTERNS) {
      assert.doesNotMatch(tool.description, pattern, `${tool.name} has pointer phrase`);
      assert.doesNotMatch(tool.description, /\bhelp\b/i, `${tool.name} mentions help`);
    }
  }
  const swarmBytes = Buffer.byteLength(byName.swarm.description);
  assert.ok(swarmBytes >= 180 && swarmBytes <= 300, `swarm description ${swarmBytes} bytes`);

  const swarmDescription = byName.swarm.description;
  for (const token of ['status', 'models', 'title', 'add', 'kill', 'model', 'channel',
    'create', 'archive', 'subscribe', 'unsubscribe', 'list']) {
    assert.match(swarmDescription, new RegExp(`\\b${token}\\b`), `swarm description missing ${token}`);
  }
  assert.match(swarmDescription, /name/);
  assert.match(swarmDescription, /brief/);
  assert.match(swarmDescription, /entire context/);
  assert.match(swarmDescription, /model\?/);

  assert.match(byName.post_message.description, /post_message\{text, channel\?\}/);
  assert.match(byName.post_message.description, /@name, @group, @#channel or @all/);
  assert.match(byName.post_message.description, /wakes peers/);

  assert.match(byName.read_board.description, /read_board\{since\?, seqs\?, limit\?, status\?, channel\?\}/);
  assert.match(byName.read_board.description, /oldest first/i);
  assert.match(byName.read_board.description, /limit defaults to 20/);

  assert.match(byName.swarm_wait.description, /swarm_wait\{since, mentions_only\?\}/);
  assert.match(byName.swarm_wait.description, /highest seq you actually read/);
  assert.match(byName.swarm_wait.description, /mentions_only defaults true/);
  assert.deepEqual(permissionCalls, []);
});

test('toolsSchemasStayMinimalAndPreserveEnumsAndRequired', () => {
  const { tools } = collectRegisteredTools();
  for (const tool of tools) {
    const expected = EXPECTED_TOOL_SCHEMAS[tool.name];
    assert.deepEqual(
      Object.keys(tool.input.properties).sort(),
      Object.keys(expected.properties).sort(),
      `${tool.name} property names changed`,
    );
    assert.deepEqual(tool.input.required, expected.required, `${tool.name} required changed`);
    assert.deepEqual(tool.input.properties, expected.properties, `${tool.name} schema changed`);
    for (const property of Object.values(tool.input.properties)) {
      assert.equal(property.description, undefined);
      assert.equal(typeof property.type, 'string');
    }
  }
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.swarm.input.properties.action.enum, [
    'status', 'models', 'title', 'add', 'kill', 'model', 'channel', 'task', 'inspect',
  ]);
  assert.deepEqual(byName.swarm.input.properties.workspace.enum, ['inherit', 'share']);
  assert.deepEqual(byName.swarm.input.properties.op.enum, [
    'create', 'archive', 'subscribe', 'unsubscribe', 'list',
  ]);
});

test('toolSpecSizeIsAtLeast55PercentSmallerThanBaselineAndUnder3KB', (t) => {
  const BASELINE_BYTES = 6559;
  const { tools } = collectRegisteredTools();
  let total = 0;
  const perTool = {};
  for (const tool of tools) {
    const descriptionBytes = Buffer.byteLength(tool.description);
    const schemaBytes = Buffer.byteLength(JSON.stringify(tool.input));
    const combined = descriptionBytes + schemaBytes;
    perTool[tool.name] = { descriptionBytes, schemaBytes, combined };
    total += combined;
  }
  const reduction = 1 - (total / BASELINE_BYTES);
  t.diagnostic(`tool spec before=${BASELINE_BYTES} after=${total} reduction=${(reduction * 100).toFixed(2)}%`);
  assert.ok(total <= 3 * 1024, `total ${total} bytes exceeds 3 KB target`);
  assert.ok(reduction >= 0.55, `reduction ${(reduction * 100).toFixed(2)}% is below 55%`);
  assert.ok(total < BASELINE_BYTES);
  for (const entry of Object.values(perTool)) {
    assert.ok(entry.combined > 0);
  }
});

test('rolePromptsEmbedSwarmToolReferenceWithoutPointerPhrases', () => {
  const reference = prompts.SWARM_TOOL_REFERENCE;
  assert.equal(typeof reference, 'string');
  const owner = prompts.swarmSystemPrompt({ role: 'owner' });
  const peer = prompts.swarmSystemPrompt({ role: 'peer' });
  const task = prompts.swarmTaskPrompt({ task: 'ship it', space: 'sw-1' });
  assert.equal(owner.includes(reference), true);
  assert.equal(peer.includes(reference), true);
  assert.equal(task.includes(reference), false);
  for (const action of ['status', 'models', 'title', 'add', 'kill', 'model', 'channel']) {
    assert.match(reference, new RegExp(`\\b${action}\\b`));
  }
  for (const workspace of ['inherit', 'share']) {
    assert.match(reference, new RegExp(`\\b${workspace}\\b`));
  }
  assert.doesNotMatch(reference, /inherit\|share\|branch/);
  for (const op of ['create', 'archive', 'subscribe', 'unsubscribe', 'list']) {
    assert.match(reference, new RegExp(`\\b${op}\\b`));
  }
  for (const text of [reference, owner, peer, task]) {
    for (const pattern of POINTER_PHRASE_PATTERNS) {
      assert.doesNotMatch(text, pattern);
    }
    assert.doesNotMatch(text, /\bhelp\b/i);
  }
});

test('hiddenSwarmHelpReturnsReferenceWithoutWritingToBoard', async () => {
  let boardCalls = 0;
  let resolveCalls = 0;
  const boardService = {
    resolveSession: () => {
      resolveCalls += 1;
      return { space: 'sw-1', member: { name: 'coordinator', addedBy: null } };
    },
    swarm: async () => {
      boardCalls += 1;
      return { ok: true };
    },
  };
  const { tools, permissionCalls } = collectRegisteredTools(boardService);
  const swarmTool = tools.find((tool) => tool.name === 'swarm');
  const result = await swarmTool.execute({ action: 'help' }, { sessionID: 'ses-help' });
  assert.equal(result.content, prompts.SWARM_TOOL_REFERENCE);
  assert.equal(result.content.includes('Swarm tools:'), true);
  assert.equal(boardCalls, 0);
  assert.equal(resolveCalls, 0);
  assert.deepEqual(permissionCalls, []);
});

test('validationErrorsIncludeActionableUsageHints', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-hints-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ctx = {
    agent: {
      list: async () => ({ location: { directory: root }, data: [] }),
    },
  };
  const container = createSwarmContainer({ rootDir: root, ctx, definitions: [] });
  t.after(() => container.backend.close());
  const started = await container.boardService.ensureCoordinator({ sessionID: 'ses-hints' });
  const { space, member } = started;

  await assert.rejects(
    () => container.boardService.swarm(space.id, member, { action: 'bogus_SECRET' }),
    (err) => err.code === 'INVALID_ACTION'
      && /status, models, title, add, kill, model, channel/.test(err.message)
      && /swarm\{action:"status"\}/.test(err.message)
      && !err.message.includes('bogus_SECRET'),
  );
  await assert.rejects(
    () => container.boardService.swarm(space.id, member, { action: 'channel', op: 'bogus', channel: 'alerts' }),
    (err) => err.code === 'INVALID_ACTION'
      && /create, archive, subscribe, unsubscribe, list/.test(err.message)
      && /swarm\{action:"channel", op:"list"\}/.test(err.message),
  );
  await assert.rejects(
    () => container.boardService.swarm(space.id, member, { action: 'add', name: 'Bad Name', brief: 'x' }),
    (err) => err.code === 'INVALID_ID'
      && /\[a-z0-9\]\[a-z0-9_-\]\{0,23\}/.test(err.message)
      && /name:"builder"/.test(err.message),
  );
  await assert.rejects(
    () => container.boardService.swarm(space.id, member, { action: 'add', name: 'peer1', brief: 'x', workspace: 'bogus' }),
    (err) => err.code === 'INVALID_ACTION'
      && /inherit, share/.test(err.message)
      && !/branch/.test(err.message)
      && /workspace:"share"/.test(err.message),
  );
  await assert.rejects(
    () => container.boardService.swarm(space.id, member, { action: 'add', name: 'peer1', brief: 'x', workspace: 'branch' }),
    (err) => err.code === 'INVALID_ACTION'
      && /inherit, share/.test(err.message)
      && !/branch/.test(err.message),
  );
  await assert.rejects(
    () => container.boardService.swarm(space.id, member, { action: 'kill', name: 'peer1', variant: 'high' }),
    (err) => err.code === 'INVALID_ACTION'
      && /only valid on action "add" or "model"/.test(err.message),
  );
  await assert.rejects(
    () => container.boardService.postMessage(space.id, member, { text: 'hello', channel: 'Bad Channel' }),
    (err) => err.code === 'INVALID_CHANNEL'
      && /channel must be lowercase/.test(err.message)
      && /channel:"alerts"/.test(err.message),
  );
  await assert.rejects(
    () => container.boardService.postMessage(space.id, member, { text: '' }),
    (err) => err.code === 'INVALID_POST'
      && /post_message requires text/.test(err.message)
      && /post_message\{text, channel\?\}/.test(err.message),
  );
  await assert.rejects(
    () => container.boardService.swarmWait(space.id, member, {}),
    (err) => err.code === 'INVALID_WAIT'
      && /swarm_wait requires since/.test(err.message)
      && /swarm_wait\{since, mentions_only\?\}/.test(err.message),
  );
  await assert.rejects(
    () => container.boardService.readBoard(space.id, member, { limit: 0 }),
    (err) => err.code === 'INVALID_ACTION'
      && /read_board accepts/.test(err.message),
  );
});

test('swarmToolAddIncludesWorkspaceLandingOnlyForShare', async () => {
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
    { action: 'add', name: 'p1', brief: 'do', workspace: 'branch' },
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
    permission: { assert: async () => {} },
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

test('pluginSetupIsLazyThenActivatesAgentsAndTools', async (t) => {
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

  // Setup is RAM-only: no agent transform/list, no git/SQLite work.
  assert.equal(events.includes('agent.transform'), false);
  assert.equal(events.includes('agent.list'), false);
  assert.equal(events.includes('tool.transform'), true);
  assert.equal(events.includes('command.transform'), true);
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

  // `/swarm` activates lazily: resolves shared root, registers swarm agents
  // (when definitions exist) and creates the owner space without agent scan.
  const startCommand = commands.find((command) => command.name === 'swarm');
  await startCommand.execute({
    sessionID: 'ses-owner',
    prompt: { text: 'coordinate the work' },
    delivery: 'steer',
  });
  assert.equal(events.includes('agent.transform'), true);
  assert.equal(events.includes('agent.list'), false);
  assert.equal(events.indexOf('agent.transform') > events.indexOf('tool.transform'), true);
  assert.equal(updates.some((agent) => agent.id === 'swarm/probe' && agent.name === 'Probe'), true);

  // The models action triggers the lazy primary-agent cache refresh; status
  // does not attach primaryAgents and must not rescan agents.
  const swarmTool = tools.find((tool) => tool.name === 'swarm');
  const modelsResult = await swarmTool.execute({ action: 'models' }, { sessionID: 'ses-owner' });
  const modelsParsed = JSON.parse(modelsResult.content);
  assert.equal(Array.isArray(modelsParsed.primaryAgents), true);
  const listCallsAfterModels = events.filter((event) => event === 'agent.list').length;
  assert.equal(listCallsAfterModels >= 1, true);
  const statusResult = await swarmTool.execute({ action: 'status' }, { sessionID: 'ses-owner' });
  const statusParsed = JSON.parse(statusResult.content);
  assert.equal('primaryAgents' in statusParsed, false);
  assert.equal(events.filter((event) => event === 'agent.list').length, listCallsAfterModels);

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
    permission: { assert: async () => {} },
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
  const status = await container.boardService.swarm(started.space.id, started.member, { action: 'status' });
  assert.equal('primaryAgents' in status, false);
  const models = await container.boardService.swarm(started.space.id, started.member, { action: 'models' });
  assert.equal(models.primaryAgents.some((agent) => agent.source === 'swarm'), true);
});
