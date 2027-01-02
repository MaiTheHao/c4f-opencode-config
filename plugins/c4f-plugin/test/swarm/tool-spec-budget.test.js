import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTools } from '../../src/modules/swarm/adapters/opencode-plugin/tools.js';
import { registerHooks } from '../../src/modules/swarm/adapters/opencode-plugin/hooks.js';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';

// Baseline measured at a6a7be1 (before Worker A/B) with the handoff §4
// snippet: description.length + JSON.stringify(input).length per tool.
const BASELINE = {
  total: 6559,
  perTool: {
    swarm: 4113,
    post_message: 549,
    read_board: 898,
    swarm_wait: 999,
  },
};

// Schemas as they existed before Worker B removed property descriptions.
// Names, types, enums, bounds, items, and required lists must be unchanged.
const EXPECTED_SCHEMAS = {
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
      op: {
        type: 'string',
        enum: ['create', 'archive', 'subscribe', 'unsubscribe', 'list'],
      },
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

const POINTER_PATTERNS = [
  /Reference is in/i,
  /action\s*=\s*["']?help/i,
  /call[^.\n]{0,24}\bhelp\b/i,
  /see instructions|see the instructions/i,
  /see docs|see the docs/i,
  /look up/i,
];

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

function measureTools(tools) {
  const byName = {};
  let total = 0;
  for (const tool of tools) {
    const descriptionBytes = Buffer.byteLength(tool.description, 'utf8');
    const schemaBytes = Buffer.byteLength(JSON.stringify(tool.input), 'utf8');
    const combined = descriptionBytes + schemaBytes;
    byName[tool.name] = { descriptionBytes, schemaBytes, combined };
    total += combined;
  }
  return { byName, total };
}

function wordPattern(token) {
  return new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
}

function promptExportsUnderTest() {
  const snapshot = {
    space: { id: 'sw-1', title: 'Test swarm', state: 'open' },
    headSeq: 5,
    members: [{
      name: 'coordinator',
      addedBy: null,
      state: 'working',
      model: 'opencode-go/deepseek-v4.1-flash',
      wakeMode: 'mentions',
      lastReadSeq: 3,
      lastNudgedSeq: 2,
      idleOrWorkingMs: 1500,
      workspace: 'inherit',
      channels: ['main'],
    }],
  };
  return [
    ['SWARM_TOOL_REFERENCE', prompts.SWARM_TOOL_REFERENCE],
    ['ownerPrompt', prompts.swarmSystemPrompt({ role: 'owner' })],
    ['peerPrompt', prompts.swarmSystemPrompt({ role: 'peer' })],
    ['taskPrompt', prompts.swarmTaskPrompt({ task: 'ship it', space: 'sw-1' })],
    ['workspaceLandingText', prompts.WORKSPACE_LANDING_TEXT],
    ['compactionPrompt', prompts.SWARM_COMPACTION_PROMPT],
    ['peerBriefing', prompts.peerBriefing({
      name: 'builder',
      from: 'coordinator',
      brief: 'ship it',
      space: 'sw-1',
      channels: ['main'],
      seq: 4,
    })],
    ['boardWakeText', prompts.boardWakeText({
      swarm: { seq: 3, channel: 'main', from: 'coordinator', name: 'builder', kind: 'post' },
      text: 'hello',
    })],
    ['formatBoardNotice', prompts.formatBoardNotice({
      swarm: { seq: 3, channel: 'main', from: 'coordinator', name: 'builder', kind: 'post' },
    })],
    ['formatHeadNotice', prompts.formatHeadNotice({ headSeq: 5, seenSeq: 2 })],
    ['formatHeadNoticeEmpty', prompts.formatHeadNotice({ headSeq: 0, seenSeq: 0 })],
    ['statusText', prompts.statusText(snapshot)],
    ['swarmUsageText', prompts.swarmUsageText],
    ['noSwarmText', prompts.noSwarmText],
    ['closeText', prompts.closeText],
  ];
}

test('toolSpecBudgetStaysUnder3KBAndAtLeast55PercentSmallerThanBaseline', (t) => {
  const { tools } = collectRegisteredTools();
  assert.equal(tools.length, 4);
  const { byName, total } = measureTools(tools);

  assert.equal(
    Object.values(BASELINE.perTool).reduce((sum, value) => sum + value, 0),
    BASELINE.total,
  );
  for (const name of Object.keys(BASELINE.perTool)) {
    assert.ok(byName[name], `missing registered tool ${name}`);
    assert.ok(
      byName[name].combined <= BASELINE.perTool[name],
      `${name} spec ${byName[name].combined} bytes exceeds baseline ${BASELINE.perTool[name]}`,
    );
  }

  const reduction = 1 - (total / BASELINE.total);
  t.diagnostic(
    `tool spec budget before=${BASELINE.total} after=${total} reduction=${(reduction * 100).toFixed(2)}%`
    + ` perTool=${JSON.stringify(byName)}`,
  );
  assert.ok(total <= 3072, `total ${total} bytes exceeds 3072-byte budget`);
  assert.ok(total <= 2951, `total ${total} bytes exceeds v4 2951-byte budget`);
  assert.ok(reduction >= 0.55, `reduction ${(reduction * 100).toFixed(2)}% is below 55%`);
});

test('toolSchemasPreserveEveryPropertyEnumTypeAndRequiredField', () => {
  const { tools } = collectRegisteredTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    Object.keys(EXPECTED_SCHEMAS).sort(),
  );

  for (const tool of tools) {
    const expected = EXPECTED_SCHEMAS[tool.name];
    assert.equal(tool.input.type, 'object', `${tool.name} input must stay an object`);
    assert.deepEqual(
      Object.keys(tool.input.properties).sort(),
      Object.keys(expected.properties).sort(),
      `${tool.name} property names changed`,
    );
    assert.deepEqual(
      tool.input.properties,
      expected.properties,
      `${tool.name} property schema changed`,
    );
    assert.deepEqual(tool.input.required, expected.required, `${tool.name} required list changed`);
    for (const [propertyName, property] of Object.entries(tool.input.properties)) {
      assert.equal(
        property.description,
        undefined,
        `${tool.name}.${propertyName} must not carry a property description`,
      );
    }
    assert.deepEqual(tool.options, { codemode: false, permission: tool.name });
  }

  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.swarm.input.properties.action.enum, [
    'status', 'models', 'title', 'add', 'kill', 'model', 'channel', 'task', 'inspect',
  ]);
  assert.deepEqual(
    byName.swarm.input.properties.workspace.enum,
    ['inherit', 'share'],
  );
  assert.deepEqual(byName.swarm.input.properties.op.enum, [
    'create', 'archive', 'subscribe', 'unsubscribe', 'list',
  ]);
  assert.deepEqual(byName.swarm.input.properties.task_op.enum, [
    'create', 'accept', 'list', 'get', 'claim', 'complete',
    'approve', 'reject', 'fail', 'release', 'cancel', 'land',
  ]);
  assert.deepEqual(byName.swarm.input.properties.task, { type: 'object' });
});

test('toolDescriptionsAndPromptExportsContainNoPointerPhrasesOrHiddenHelpMentions', () => {
  const { tools } = collectRegisteredTools();
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0, `${tool.name} must have a description`);
    for (const pattern of POINTER_PATTERNS) {
      assert.doesNotMatch(
        tool.description,
        pattern,
        `${tool.name} description contains pointer phrase ${pattern}`,
      );
    }
    assert.doesNotMatch(
      tool.description,
      /\bhelp\b/i,
      `${tool.name} description mentions the hidden help action`,
    );
  }

  for (const [label, text] of promptExportsUnderTest()) {
    assert.equal(typeof text, 'string', `${label} must be a string`);
    for (const pattern of POINTER_PATTERNS) {
      assert.doesNotMatch(text, pattern, `${label} contains pointer phrase ${pattern}`);
    }
    assert.doesNotMatch(text, /\bhelp\b/i, `${label} mentions the hidden help action`);
  }
});

test('swarmToolReferenceIsExportedEmbeddedInRolePromptsAndCoversAllEnums', () => {
  const reference = prompts.SWARM_TOOL_REFERENCE;
  assert.equal(typeof reference, 'string');
  assert.ok(reference.length > 0);

  const owner = prompts.swarmSystemPrompt({ role: 'owner' });
  const peer = prompts.swarmSystemPrompt({ role: 'peer' });
  const task = prompts.swarmTaskPrompt({ task: 'ship it', space: 'sw-1' });
  for (const [label, text] of [['owner', owner], ['peer', peer]]) {
    assert.equal(text.includes(reference), true, `${label} prompt omits SWARM_TOOL_REFERENCE`);
    assert.equal(
      text.split(reference).length - 1,
      1,
      `${label} prompt must include SWARM_TOOL_REFERENCE exactly once`,
    );
  }
  assert.equal(task.includes(reference), false, 'task prompt must not re-embed the reference');

  const { tools } = collectRegisteredTools();
  const swarm = tools.find((tool) => tool.name === 'swarm');
  for (const action of swarm.input.properties.action.enum) {
    assert.match(reference, wordPattern(action), `reference missing action ${action}`);
  }
  for (const workspace of swarm.input.properties.workspace.enum) {
    assert.match(reference, wordPattern(workspace), `reference missing workspace ${workspace}`);
  }
  for (const op of swarm.input.properties.op.enum) {
    assert.match(reference, wordPattern(op), `reference missing channel op ${op}`);
  }
  for (const taskOp of swarm.input.properties.task_op.enum) {
    assert.match(reference, wordPattern(taskOp), `reference missing task_op ${taskOp}`);
  }
});

test('swarmToolReferencePreservesCriticalBehavioralFacts', () => {
  const corpus = [
    prompts.SWARM_TOOL_REFERENCE,
    prompts.swarmSystemPrompt({ role: 'owner' }),
    prompts.swarmSystemPrompt({ role: 'peer' }),
  ].join('\n');

  const criticalFacts = [
    ['same tools for all peers', /same all peers/i],
    ['owner anchors lifecycle', /owner=member coordinator/i],
    ['parent manages children', /parent manages children/i],
    ['owner-only title/close/archive', /owner-only title\/close\/archive/i],
    ['peers may add and @all', /peers may add\/@all/i],
    ['all swarm actions', /\bstatus\b[\s\S]*\bmodels\b[\s\S]*\btitle\b[\s\S]*\badd\b[\s\S]*\bkill\b[\s\S]*\bmodel\b[\s\S]*\bchannel\b/],
    ['brief is public and entire context', /brief is public, peer's entire context/i],
    ['grouped n/tasks names', /base\+n\/tasks -> <name>-1\.\.<name>-k/],
    ['model syntax provider/id#variant', /provider\/id or provider\/id#variant/],
    ['model omitted uses host default', /omit -> host default/i],
    ['variant optional non-empty', /optional non-empty model variant for add\/model/i],
    ['variant requires model on add', /requires model on add/i],
    ['variant rejected otherwise', /rejected otherwise/i],
    ['agent swarm or native', /agent: swarm\/<id> or native primary\/all id/],
    ['primaryAgents in responses', /primaryAgents/],
    ['workspace enum inherit/share', /workspace: inherit\|share/i],
    ['workspaceLanding returned', /workspaceLanding/],
    ['share worktree path and branch', /git worktree local\/agents\/worktrees\/<space>\/<name> branch swarm\/<space>\/<name>/],
    ['non-git falls back to inherit', /non-git -> inherit/i],
    ['kill deletes share workspaces', /kill deletes share workspaces/i],
    ['commit in own workspace', /commit in own workspace/i],
    ['land only by merging, never cherry-pick', /land only by merging to root \(never cherry-pick\)/i],
    ['kill permanent', /permanent/i],
    ['owner kills non-owner peers and parent children', /owner kills non-owner peers, parent children/i],
    ['never self or owner', /never self\/owner/i],
    ['keep finished peers parked', /keep finished peers parked/i],
    ['kill only on cleanup', /kill only on cleanup/i],
    ['discard_changes semantics', /discard_changes:true cancels unlanded share work or WORKSPACE_DIRTY refuses/i],
    ['model all semantics', /model\{name, model, variant\?, all\?\}: all=live peers caller manages \(owner: non-owner peers; peer: self\+descendants\)/i],
    ['channel ops', /create\|archive\|subscribe\|unsubscribe\|list/],
    ['channel subscribe name member', /name=member/],
    ['channel naming rules', /names a-z0-9- ≤24, not main\/all\/here/i],
    ['post_message signature', /post_message\{text, channel\?\}/],
    ['post all peers read', /all read/],
    ['tagged with agent id', /tagged with your agent id/],
    ['default home channel', /default home/i],
    ['channel main reaches all', /channel:"main" reaches all/],
    ['post wake syntax', /@name\/@group\/@#channel\/@all wake/],
    ['posting does not subscribe', /posting doesn't subscribe/i],
    ['read_board signature', /read_board\{since\?, seqs\?, limit\?, status\?, channel\?\}/],
    ['read oldest first and fields', /oldest first \(#seq,author,time,channel,kind\)/],
    ['read since pages after seq', /since pages after seq/],
    ['read seqs exact', /seqs exact/],
    ['read without since most recent', /without since most recent \(limit default 20\)/],
    ['read status adds roster', /status adds roster/],
    ['read channel wildcard', /channel or "\*" \(default subscribed\+main\)/],
    ['swarm_wait signature', /swarm_wait\{since, mentions_only\?\}/],
    ['wait sleeps until another posts', /sleeps until another posts/],
    ['wait ends turn', /ends turn/],
    ['wait put post_message same response', /put post_message in same response/],
    ['wait since highest seq read not head', /since=highest seq read \(not head\)/],
    ['mentions_only default true', /mentions_only default true \(@you\/@group\/@all\/@#channel\), false=anything/],
    ['core group prefix semantics', /@<group> wakes <group>-1\.\.k/],
    ['core sleeps unless named', /Everyone sleeps unless named/],
    ['core mentions in code ignored', /mentions in code are ignored/i],
    ['core channel visibility', /You see #main and subscribed channels/],
    ['core never post unknown/archived', /never post to unknown\/archived channels/],
    ['core post concrete results', /Post concrete results, blockers, questions/],
    ['core board notice means unread', /\[board\] means unread: read_board first/],
    ['owner talks to user', /The user talks to you/],
    ['owner keeps finished peers alive', /Keep \[done\] peers alive/],
    ['owner does not call swarm_wait', /You do not call swarm_wait/],
    ['owner synthesis cites board seq', /synthesis citing board #seq/],
    ['peer assignment first message', /Your assignment is your first message/],
    ['peer starts immediately without ack', /Start immediately, no acknowledgement/],
    ['peer may add helpers', /You may add helpers/],
    ['peer manages only direct children', /kill\/model only your direct children/],
    ['peer escalates to coordinator', /escalate to @coordinator/],
    ['peer commits in own workspace', /Commit in your own workspace/],
    ['rules never sleep or poll', /Never sleep or poll \(no shell sleep, no read_board loops\)/],
    ['rules since highest seq never head', /since = the highest seq you actually read, never the board head/],
    ['rules peer done format', /post "@<assigner> \[done\] <summary>"/],
    ['rules no swarm tools for user', /Do not use swarm tools to talk to the user/],
  ];

  for (const [label, pattern] of criticalFacts) {
    assert.match(corpus, pattern, `lost critical swarm information: ${label}`);
  }
  assert.doesNotMatch(corpus, /refs\/swarm/i);
  assert.doesNotMatch(corpus, /branch is an isolated clone/i);
});

test('promptBudgetsAreSlimmedAndCriticalRulesRemain', () => {
  const reference = prompts.SWARM_TOOL_REFERENCE;
  const owner = prompts.swarmSystemPrompt({ role: 'owner' });
  const peer = prompts.swarmSystemPrompt({ role: 'peer' });
  const task = prompts.swarmTaskPrompt({ task: 'ship it', space: 'sw-1' });
  // v4 adds the task{task_op, task?} + inspect{name} lines (2 compact lines
  // covering 11 task ops, the authz matrix, and diff/mergeable precheck) to
  // SWARM_TOOL_REFERENCE, so the reference/role prompt ceilings move from
  // 1600/3200/3200 to 1850/3500/3500 while the task prompt stays <= 700.
  assert.ok(reference.length <= 1850, `SWARM_TOOL_REFERENCE ${reference.length} > 1850`);
  assert.ok(owner.length <= 3200, `owner prompt ${owner.length} > 3200`);
  assert.ok(peer.length <= 3200, `peer prompt ${peer.length} > 3200`);
  assert.ok(task.length <= 700, `task prompt ${task.length} > 700`);
  assert.equal(task.includes(reference), false);
  assert.equal(owner.includes(reference), true);
  assert.equal(peer.includes(reference), true);
  assert.equal(peer.split('[done]').length - 1, 1);
  for (const prompt of [reference, owner, peer]) {
    assert.doesNotMatch(prompt, /\bhelp\b/i);
    assert.doesNotMatch(prompt, /workspace: inherit\|share\|branch/i);
  }
});

test('hiddenSwarmHelpReturnsReferenceWithoutBoardOrPermissionWork', async () => {
  const calls = {
    resolve: 0,
    swarm: 0,
    postMessage: 0,
    readBoard: 0,
    swarmWait: 0,
  };
  const boardService = {
    resolveSession: () => {
      calls.resolve += 1;
      return { space: 'sw-1', member: { name: 'coordinator', addedBy: null } };
    },
    swarm: async () => {
      calls.swarm += 1;
      return { ok: true };
    },
    postMessage: async () => {
      calls.postMessage += 1;
      return {};
    },
    readBoard: async () => {
      calls.readBoard += 1;
      return {};
    },
    swarmWait: async () => {
      calls.swarmWait += 1;
      return {};
    },
  };
  const { tools, permissionCalls } = collectRegisteredTools(boardService);
  const swarmTool = tools.find((tool) => tool.name === 'swarm');
  assert.equal(
    swarmTool.input.properties.action.enum.includes('help'),
    false,
    'help must stay hidden from the action enum',
  );

  const result = await swarmTool.execute({ action: 'help' }, { sessionID: 'ses-help' });
  assert.deepEqual(result, { content: prompts.SWARM_TOOL_REFERENCE });
  assert.ok(result.content.includes('Swarm tools:'));
  assert.deepEqual(calls, {
    resolve: 0,
    swarm: 0,
    postMessage: 0,
    readBoard: 0,
    swarmWait: 0,
  });
  assert.deepEqual(permissionCalls, []);
});

test('contextHookDeliversReferenceWhenInstructionsEntryIsUnavailable', async () => {
  const variants = [
    ['no-instructions-namespace', () => {}],
    ['empty-instructions-namespace', (session) => { session.instructions = {}; }],
    ['instructions-without-entry', (session) => { session.instructions = { entry: undefined }; }],
    ['instructions-entry-incomplete', (session) => { session.instructions = { entry: { put() {} } }; }],
  ];

  for (const [label, configure] of variants) {
    const hooks = {};
    const session = {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose: async () => {} };
      },
    };
    configure(session);
    const ctx = { session };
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
    const registration = registerHooks(ctx, {
      boardService: {
        resolveSession: (sessionID) => resolved[sessionID] ?? null,
        isSpaceOpen: () => true,
      },
      wakeEngine: {
        unreadHead: () => null,
        parkOnStop: () => ({ parked: true }),
      },
      runtime: { peekPrimaryAgents: () => [], wakeMember: async () => {} },
      prompts,
    });
    try {
      await registration.ready;
      for (const [sessionID, role] of [['ses-peer', 'peer'], ['ses-owner', 'owner']]) {
        const event = {
          sessionID,
          system: [{ type: 'text', text: 'AGENT SYSTEM' }],
          messages: [],
        };
        await hooks.context(event);
        assert.equal(event.system.length, 2, `${label}: ${role} context injection missing`);
        assert.equal(event.system[0].text, 'AGENT SYSTEM');
        const expected = prompts.swarmSystemPrompt({ role });
        assert.equal(event.system[1].text, expected, `${label}: ${role} prompt mismatch`);
        assert.equal(
          event.system[1].text.includes(prompts.SWARM_TOOL_REFERENCE),
          true,
          `${label}: ${role} prompt missing SWARM_TOOL_REFERENCE`,
        );
        assert.equal(
          event.system[1].text.split(prompts.SWARM_TOOL_REFERENCE).length - 1,
          1,
          `${label}: ${role} prompt must include reference exactly once`,
        );
      }
    } finally {
      await registration.dispose();
    }
  }
});
