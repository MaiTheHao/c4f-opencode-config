import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnostics } from '../../src/shared/diagnostics.js';
import {
  appendSystemPartOnce,
  createContextPipeline,
} from '../../src/shared/context-pipeline.js';

function makeCtx() {
  const hooks = [];
  const ctx = {
    session: {
      hook(name, callback) {
        hooks.push({ name, callback });
        return {
          dispose: async () => {
            hooks.splice(hooks.findIndex((entry) => entry.callback === callback), 1);
          },
        };
      },
    },
  };
  return { ctx, hooks };
}

test('register creates exactly one context hook, is idempotent, and disposes once', async () => {
  const { ctx, hooks } = makeCtx();
  const pipeline = createContextPipeline(ctx);
  const first = pipeline.register();
  const second = pipeline.register();
  assert.equal(first, second);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].name, 'context');
  await first.dispose();
  await first.dispose();
  assert.equal(hooks.length, 0);
});

test('contributors run sequentially by slot then registration order even when async', async () => {
  const { ctx, hooks } = makeCtx();
  const pipeline = createContextPipeline(ctx);
  pipeline.register();
  const order = [];
  pipeline.addContributor({
    id: 'late',
    slot: 30,
    onContext: async () => {
      order.push('start:30');
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push('end:30');
    },
  });
  pipeline.addContributor({
    id: 'early',
    slot: 20,
    onContext: async () => {
      order.push('start:20');
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push('end:20');
    },
  });
  pipeline.addContributor({
    id: 'tie',
    slot: 20,
    onContext: () => {
      order.push('tie:20');
    },
  });

  await hooks[0].callback({ sessionID: 's', agent: 'main', system: [] });
  assert.deepEqual(order, ['start:20', 'end:20', 'tie:20', 'start:30', 'end:30']);
  await pipeline.dispose();
});

test('contributor errors are captured in diagnostics and later contributors still run', async () => {
  const diagnostics = createDiagnostics();
  const { ctx, hooks } = makeCtx();
  const pipeline = createContextPipeline(ctx, { diagnostics });
  pipeline.register();
  let ran = false;
  pipeline.addContributor({ id: 'broken', slot: 1, onContext: () => { throw new Error('nope'); } });
  pipeline.addContributor({ id: 'ok', slot: 2, onContext: () => { ran = true; } });

  await hooks[0].callback({ system: [] });
  assert.equal(ran, true);
  const errors = diagnostics.list({ module: 'broken' });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].phase, 'context');
  assert.match(errors[0].message, /nope/);
  await pipeline.dispose();
});

test('appendSystemPartOnce dedupes by marker and handles missing system', () => {
  const event = { system: [] };
  assert.equal(appendSystemPartOnce(event, { marker: 'M', part: { type: 'text', text: 'hello M' } }), true);
  assert.equal(appendSystemPartOnce(event, { marker: 'M', part: { type: 'text', text: 'hello M' } }), false);
  assert.equal(event.system.length, 1);
  assert.equal(appendSystemPartOnce({}, { marker: 'M', part: { type: 'text', text: 'x' } }), false);
  assert.equal(appendSystemPartOnce({ system: [] }, { marker: '', part: 'plain' }), true);
});

test('tool policies run by priority after contributors and gate event.tools', async () => {
  const { ctx, hooks } = makeCtx();
  const pipeline = createContextPipeline(ctx);
  pipeline.register();
  pipeline.setMembershipProbe((sessionID) => sessionID === 'member');
  const order = [];
  pipeline.addContributor({ id: 'c', slot: 20, onContext: () => order.push('contributor') });

  pipeline.addToolPolicy({
    id: 'model-insights',
    priority: 100,
    apply: (event, helpers) => {
      order.push('policy:100');
      if (helpers.isLeafAgent(event.agent)) helpers.deleteTool(event, 'model_insights');
    },
  });
  pipeline.setToolPolicy({
    id: 'swarm-tools',
    priority: 90,
    apply: (event, helpers) => {
      order.push('policy:90');
      if (!helpers.isMember(helpers.sessionIDOf(event))) {
        for (const name of ['swarm', 'post_message', 'read_board', 'swarm_wait']) {
          helpers.deleteTool(event, name);
        }
      }
    },
  });

  const nonMemberEvent = {
    sessionID: 'other',
    agent: 'main',
    system: [],
    tools: { swarm: {}, post_message: {}, read_board: {}, swarm_wait: {}, model_insights: {}, code_retrieval: {} },
  };
  await hooks[0].callback(nonMemberEvent);
  assert.deepEqual(order, ['contributor', 'policy:90', 'policy:100']);
  assert.deepEqual(Object.keys(nonMemberEvent.tools), ['model_insights', 'code_retrieval']);

  const leafEvent = {
    sessionID: 'member',
    agent: 'slaves/builder/worker',
    system: [],
    tools: { swarm: {}, post_message: {}, read_board: {}, swarm_wait: {}, model_insights: {}, code_retrieval: {} },
  };
  await hooks[0].callback(leafEvent);
  assert.deepEqual(Object.keys(leafEvent.tools).sort(), [
    'code_retrieval',
    'post_message',
    'read_board',
    'swarm',
    'swarm_wait',
  ]);
  await pipeline.dispose();
});

test('missing event.tools is a safe no-op with a single diagnostic', async () => {
  const diagnostics = createDiagnostics();
  const { ctx, hooks } = makeCtx();
  const pipeline = createContextPipeline(ctx, { diagnostics });
  pipeline.register();
  pipeline.addToolPolicy({ id: 'p', priority: 1, apply: () => { throw new Error('must not run'); } });

  await hooks[0].callback({ sessionID: 's', system: [] });
  await hooks[0].callback({ sessionID: 's', system: [] });
  const entries = diagnostics.list({ code: 'tools-unavailable' });
  assert.equal(entries.length, 1);
  await pipeline.dispose();
});

test('disposal is idempotent, removes contributors/policies, and missing hook is safe', async () => {
  const diagnostics = createDiagnostics();
  const pipeline = createContextPipeline({}, { diagnostics });
  const handle = pipeline.register();
  assert.equal(diagnostics.list({ code: 'hook-unavailable' }).length, 1);
  const contributor = pipeline.addContributor({ id: 'x', slot: 10, onContext: () => {} });
  await contributor.dispose();
  await contributor.dispose();
  await handle.dispose();
  await pipeline.dispose();
  assert.equal(pipeline.helpers.isLeafAgent('slaves/builder/worker'), true);
});
