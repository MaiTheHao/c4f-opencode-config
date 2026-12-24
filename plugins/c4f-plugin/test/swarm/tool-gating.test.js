import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContextPipeline } from '../../src/shared/context-pipeline.js';
import { createDiagnostics } from '../../src/shared/diagnostics.js';
import { createSwarmPlugin } from '../../src/modules/swarm/bootstrap/plugin.js';
import { SWARM_TOOL_NAMES } from '../../src/modules/swarm/adapters/opencode-plugin/tool-policy.js';

function allTools() {
  const map = {};
  for (const name of SWARM_TOOL_NAMES) map[name] = { description: 'x', input: {} };
  map.code_retrieval = { description: 'x', input: {} };
  map.model_insights = { description: 'x', input: {} };
  return map;
}

function makeCtx(root) {
  const tools = [];
  const commands = [];
  const ctx = {
    location: { directory: root },
    options: {},
    permission: { assert: async () => {} },
    agent: { list: async () => ({ data: [] }) },
    model: { list: async () => ({ data: [] }) },
    session: {
      hook: async () => ({ dispose: async () => {} }),
      create: async () => ({ id: 'ses-leaf-1' }),
      prompt: async () => {},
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
  return { ctx, tools, commands };
}

test('tool gating matrix through context pipeline', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-gating-hook-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mocks = makeCtx(root);
  let contextHandler = null;
  mocks.ctx.session.hook = async (name, callback) => {
    if (name === 'context') contextHandler = callback;
    return { dispose: async () => {} };
  };
  const diagnostics = createDiagnostics();
  const pipeline = createContextPipeline(mocks.ctx, { diagnostics });
  pipeline.register();
  const plugin = createSwarmPlugin({ rootDir: root, definitions: [] }, { context: pipeline, diagnostics });
  const cleanup = await plugin.setup(mocks.ctx);
  t.after(async () => {
    await cleanup();
    await pipeline.dispose();
  });
  assert.equal(typeof contextHandler, 'function');

  const start = mocks.commands.find((command) => command.name === 'swarm');
  await start.execute({ sessionID: 'ses-owner', prompt: { text: 'go' }, delivery: 'steer' });

  const nonMember = {
    sessionID: 'ses-ghost',
    agent: 'primary',
    system: [],
    tools: allTools(),
    messages: [],
  };
  await contextHandler(nonMember);
  for (const name of SWARM_TOOL_NAMES) {
    assert.equal(name in nonMember.tools, false, `non-member loses ${name}`);
  }
  assert.equal('code_retrieval' in nonMember.tools, true);
  assert.equal('model_insights' in nonMember.tools, true);

  const member = {
    sessionID: 'ses-owner',
    agent: 'primary',
    system: [],
    tools: allTools(),
    messages: [],
  };
  await contextHandler(member);
  for (const name of SWARM_TOOL_NAMES) {
    assert.equal(name in member.tools, true, `active owner keeps ${name}`);
  }

  // Leaf non-member loses all four.
  const leafNonMember = {
    sessionID: 'ses-leaf-ghost',
    agent: 'slaves/builder/worker',
    system: [],
    tools: allTools(),
    messages: [],
  };
  await contextHandler(leafNonMember);
  for (const name of SWARM_TOOL_NAMES) {
    assert.equal(name in leafNonMember.tools, false, `leaf non-member loses ${name}`);
  }

  // Add an active leaf peer; active leaf peers keep all four tools.
  const swarmTool = mocks.tools.find((tool) => tool.name === 'swarm');
  await swarmTool.execute(
    { action: 'add', name: 'leafpeer', brief: 'work' },
    { sessionID: 'ses-owner' },
  );
  const leafPeer = {
    sessionID: 'ses-leaf-1',
    agent: 'slaves/builder/worker',
    system: [],
    tools: allTools(),
    messages: [],
  };
  await contextHandler(leafPeer);
  for (const name of SWARM_TOOL_NAMES) {
    assert.equal(name in leafPeer.tools, true, `active leaf peer keeps ${name}`);
  }
});

test('missing event.tools is safe no-op with one diagnostic', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-gating-notools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mocks = makeCtx(root);
  let contextHandler = null;
  mocks.ctx.session.hook = async (name, callback) => {
    if (name === 'context') contextHandler = callback;
    return { dispose: async () => {} };
  };
  const diagnostics = createDiagnostics();
  const pipeline = createContextPipeline(mocks.ctx, { diagnostics });
  pipeline.register();
  const plugin = createSwarmPlugin({ rootDir: root, definitions: [] }, { context: pipeline, diagnostics });
  const cleanup = await plugin.setup(mocks.ctx);
  t.after(async () => {
    await cleanup();
    await pipeline.dispose();
  });

  for (let i = 0; i < 2; i += 1) {
    const event = { sessionID: 'ses-ghost', system: [], messages: [] };
    await assert.doesNotReject(() => contextHandler(event));
    assert.equal('tools' in event, false);
  }
  assert.equal(diagnostics.list({ code: 'tools-unavailable' }).length, 1);

  // Non-object tools map is equally safe.
  const weird = { sessionID: 'ses-ghost', system: [], messages: [], tools: 'nope' };
  await assert.doesNotReject(() => contextHandler(weird));
  assert.equal(weird.tools, 'nope');
  assert.equal(diagnostics.list({ code: 'tools-unavailable' }).length, 1);
});
