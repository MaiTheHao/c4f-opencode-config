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
        enum: ['status', 'models', 'title', 'add', 'kill', 'model', 'channel'],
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
    'status', 'models', 'title', 'add', 'kill', 'model', 'channel',
  ]);
  assert.deepEqual(
    byName.swarm.input.properties.workspace.enum,
    ['inherit', 'share'],
  );
  assert.deepEqual(byName.swarm.input.properties.op.enum, [
    'create', 'archive', 'subscribe', 'unsubscribe', 'list',
  ]);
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
  for (const [label, text] of [['owner', owner], ['peer', peer], ['task', task]]) {
    assert.equal(text.includes(reference), true, `${label} prompt omits SWARM_TOOL_REFERENCE`);
    assert.equal(
      text.split(reference).length - 1,
      1,
      `${label} prompt must include SWARM_TOOL_REFERENCE exactly once`,
    );
  }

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
});

test('swarmToolReferencePreservesAllLegacyDescriptionAndPropertyInformation', () => {
  const corpus = [
    prompts.SWARM_TOOL_REFERENCE,
    prompts.swarmSystemPrompt({ role: 'owner' }),
    prompts.swarmSystemPrompt({ role: 'peer' }),
  ].join('\n');

  // Every substantive fact carried by the pre-slimming tool descriptions and
  // property descriptions (a6a7be1) must remain in the reference or role prompts.
  const legacyFacts = [
    ['roster and channels', /roster and channels/i],
    ['same tools', /same tools/i],
    ['owner anchors lifecycle', /owner \(member coordinator\) anchors lifecycle/i],
    ['parent manages direct children', /parent manages its direct children/i],
    ['all swarm actions', /\bstatus\b[\s\S]*\bmodels\b[\s\S]*\btitle\b[\s\S]*\badd\b[\s\S]*\bkill\b[\s\S]*\bmodel\b[\s\S]*\bchannel\b/],
    ['any live peer may add and send @all', /Any live peer may add and send @all/i],
    ['owner-only title/close/archive', /only the owner may set title, close, or archive any channel/i],
    ['kill is permanent', /kill is permanent/i],
    ['owner may kill non-owner peers', /only the owner may kill non-owner peers/i],
    ['parent may kill direct children', /parent may kill direct children/i],
    ['never kill yourself or owner', /never kill yourself or the owner/i],
    ['do not kill finished peers by default', /Do not kill peers by default after they finish/i],
    ['keep finished peers parked to resume', /keep them parked so they can resume/i],
    ['kill only on explicit cleanup or close', /kill only when the user explicitly requests cleanup or close/i],
    ['brief posted publicly', /posts the brief publicly on the board/i],
    ['brief is entire starting context', /the brief is the new peer's entire starting context/i],
    ['roster name or base name', /name is the roster name, or base name with n\/tasks/i],
    ['numbered copies pattern', /n identical copies <name>-1\.\.<name>-<n>/i],
    ['task slices pattern', /tasks are per-peer task slices for <name>-1\.\.<name>-<len\(tasks\)>/i],
    ['tasks combined with shared brief', /combined with the shared brief/i],
    ['model provider/id#variant syntax', /provider\/id or provider\/id#variant/i],
    ['model id alone accepted', /id alone is also accepted/i],
    ['model omitted uses host default', /omit on add to use the host default model/i],
    ['model action signature', /model\{name, model, variant\?, all\?\}/i],
    ['variant optional and non-empty', /optional non-empty model variant for add or model/i],
    ['variant requires model on add', /requires model on add/i],
    ['variant rejected for other actions', /rejected for other actions/i],
    ['agent swarm definition', /swarm\/<id> definition/i],
    ['agent native primary/all id', /native OpenCode primary\/all agent id/i],
    ['agent example', /slaves\/builder/i],
    ['agent omitted uses host default', /omit agent for the host default/i],
    ['primaryAgents in responses', /primaryAgents/i],
    ['primaryAgents source native or swarm', /source native or swarm/i],
    ['primaryAgents fields', /\(id, name, mode, description, source\)/i],
    ['use listed agent id on add', /use a listed id as agent on add/i],
    ['workspace enum', /workspace: inherit\|share\./i],
    ['inherit shares caller workspace', /inherit shares the caller workspace/i],
    ['share isolated worktree path', /share is an isolated git worktree at local\/agents\/worktrees\/<space>\/<name> on branch swarm\/<space>\/<name>/i],
    ['non-git root falls back to inherit', /non-git root falls back to inherit/i],
    ['adds return workspace landing instructions', /Adds with share return workspace landing instructions in workspaceLanding/i],
    ['kill deletes share workspaces', /kill deletes share workspaces/i],
    ['make commits in own workspace', /Make commits in your own workspace/i],
    ['landing merge rule', /merging the branch into the root workspace \(fast-forward or --no-ff, never cherry-pick\)/i],
    ['channels for added peer', /channels for an added peer/i],
    ['everyone always in main', /everyone is always in main/i],
    ['first entry is home channel', /first entry is the home channel/i],
    ['channels must exist', /channels must exist/i],
    ['channel defaults per role', /default main for owner adds, caller channels for peer adds/i],
    ['kill discard_changes signature', /kill\{name, discard_changes\?\}/i],
    ['discard_changes true flag', /pass discard_changes:true/i],
    ['discard only unlanded share work', /only to intentionally cancel unlanded share work/i],
    ['discard dirty or unmerged changes', /discarding dirty or unmerged changes/i],
    ['WORKSPACE_DIRTY refusal', /WORKSPACE_DIRTY/i],
    ['all model semantics', /all operates on all live peers the caller may manage/i],
    ['all role scopes', /owner: all non-owner peers; peer: self plus descendants/i],
    ['channel ops', /op create\|archive\|subscribe\|unsubscribe\|list/i],
    ['channel name member for subscribe', /name is the member for subscribe\/unsubscribe \(default: you\)/i],
    ['channel naming rules', /Channel names are lowercase, start with a letter, up to 24 of a-z, 0-9, -; not main, all, here/i],
    ['topic for channel create', /topic is for channel create/i],
    ['title owner only', /title: short swarm title \(owner only\)/i],
    ['post_message signature', /post_message\{text, channel\?\}/i],
    ['post_message readable by every peer', /every peer can read it/i],
    ['messages tagged with agent id', /tagged with your agent id/i],
    ['post default home channel', /Default: your home channel/i],
    ['post channel main reaches everyone', /channel:"main" addresses everyone/i],
    ['post wake syntax', /@name, @group, @#channel, or @all to wake peers/i],
    ['posting does not subscribe', /Posting to a channel does not subscribe you to it/i],
    ['read_board signature', /read_board\{since\?, seqs\?, limit\?, status\?, channel\?\}/i],
    ['read messages oldest first', /read messages oldest first/i],
    ['message fields', /each has #seq, author, time, channel, kind/i],
    ['read since pages after seq', /since to page messages after that seq/i],
    ['read seqs exact ignoring since/limit', /seqs for exact messages \(ignoring since and limit\)/i],
    ['read without since gets most recent', /without since you get the most recent/i],
    ['read limit default 20', /limit default 20/i],
    ['status includes roster snapshot', /status includes the roster snapshot/i],
    ['read channel including archived', /channel reads a specific channel \(including archived\)/i],
    ['read wildcard all channels', /"\*" for every channel/i],
    ['read channel default', /default: subscribed channels plus main/i],
    ['swarm_wait signature', /swarm_wait\{since, mentions_only\?\}/i],
    ['wait sleeps until member posts', /sleep until another member posts/i],
    ['waiting costs no tokens', /waiting costs no tokens/i],
    ['wait wakes on concerning message', /wakes you as soon as a message that concerns you arrives/i],
    ['wait ends turn immediately', /Ends your turn immediately/i],
    ['wait put post_message in same response', /put any post_message in the same response/i],
    ['wait since required highest read not head', /since is required: the highest seq you actually read \(not the board head\)/i],
    ['wait zero waits for whole board', /zero waits for the whole board/i],
    ['mentions_only default true', /mentions_only \(default true\) wakes only for @you\/@group\/@all\/@#channel/i],
    ['mentions_only false wakes on channels', /set false to wake for anything posted in your channels/i],
    ['group prefix semantics from core prompt', /@<group> wakes <group>-1\.\.k/i],
    ['owner talks to user', /The user talks to you/i],
    ['owner manages non-owner peers', /kill\/model\/manage any non-owner peer/i],
    ['owner sets title archives closes', /set title, archive channels, close the space/i],
    ['owner keeps finished peers alive', /Keep \[done\] peers alive/i],
    ['owner lands work first', /land work first/i],
    ['owner does not call swarm_wait', /You do not call swarm_wait/i],
    ['owner synthesis cites board seq', /synthesis citing board #seq/i],
    ['peer assignment is first message', /Your assignment is your first message/i],
    ['peer starts immediately without ack', /Start immediately, no acknowledgement/i],
    ['peer may add helpers', /You may add helpers/i],
    ['peer manages only direct children', /kill\/model only your direct children/i],
    ['peer escalates to coordinator', /escalate to @coordinator/i],
    ['peer commits in own workspace', /Commit in your own workspace/i],
  ];

  for (const [label, pattern] of legacyFacts) {
    assert.match(corpus, pattern, `lost legacy tool information: ${label}`);
  }
  assert.doesNotMatch(corpus, /workspace: inherit\|share\|branch/i);
  assert.doesNotMatch(corpus, /branch is an isolated clone/i);
  assert.doesNotMatch(corpus, /refs\/swarm/i);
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
