import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/loader.js';
import { validateConfig } from '../../src/config/schema.js';
import { renderRecommendations } from '../../src/context/render.js';
import { setup } from '../../src/setup.js';

const HEADER = '| Model | Provider | Class | Input | Output | Variants |';
const freeCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
const paidCost = [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }];

const validConfig = {
  schemaVersion: 2,
  recommendations: [
    {
      providerID: 'provider-a',
      id: 'model-a',
      costTier: 1,
      triggers: ['tests', 'analysis'],
    },
    {
      providerID: 'provider-b',
      id: 'model-b',
      variant: 'high',
      triggers: ['architecture'],
    },
  ],
};

function runtimePayload() {
  return { data: [
    { id: 'model-a', providerID: 'provider-a', enabled: true, cost: freeCost, variants: ['high', { id: 'medium' }] },
    { id: 'model-b', providerID: 'provider-b', enabled: true, cost: paidCost, variants: ['low'] },
    { id: 'disabled-model', providerID: 'provider-c', enabled: false, cost: freeCost, variants: [] },
  ] };
}

async function withTempConfig(contents, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'model-insights-plugin-'));
  const configFile = join(dir, 'model_insights.json');
  const serialized = typeof contents === 'string' ? contents : JSON.stringify(contents);
  await writeFile(configFile, serialized);
  try {
    return await fn(configFile);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function createHarness({
  options = {},
  modelList = async () => runtimePayload(),
  withHook = true,
  hookDispose,
  toolDispose,
} = {}) {
  const state = {
    modelListCalls: 0,
    hookCallbacks: [],
    hookDisposeCalls: 0,
    addedTools: [],
    toolDisposeCalls: 0,
  };

  const ctx = {
    options,
    model: {
      list: async () => {
        state.modelListCalls += 1;
        return modelList(state.modelListCalls);
      },
    },
    tool: {
      transform: async (callback) => {
        callback({ add: (tool) => state.addedTools.push(tool) });
        return {
          dispose: async () => {
            state.toolDisposeCalls += 1;
            if (toolDispose) await toolDispose();
          },
        };
      },
    },
  };

  if (withHook) {
    ctx.session = {
      hook: async (name, callback) => {
        state.hookCallbacks.push({ name, callback });
        return {
          dispose: async () => {
            state.hookDisposeCalls += 1;
            if (hookDispose) await hookDispose();
          },
        };
      },
    };
  }

  return { ctx, state };
}

test('setupInjectsContextWithoutRegistryRead', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({ options: { configFile } });
    const cleanup = await setup(ctx);
    try {
      assert.equal(state.modelListCalls, 0);
      assert.equal(state.hookCallbacks.length, 1);
      assert.equal(state.hookCallbacks[0].name, 'context');
      assert.equal(state.addedTools.length, 1);

      const expected = renderRecommendations(validateConfig(validConfig));
      assert.ok(expected.length > 0);

      const event = { system: [] };
      state.hookCallbacks[0].callback(event);
      assert.deepEqual(event.system, [{ type: 'text', text: expected }]);

      state.hookCallbacks[0].callback(event);
      assert.equal(event.system.length, 1);
      assert.deepEqual(event.system, [{ type: 'text', text: expected }]);

      const repeated = { system: [] };
      state.hookCallbacks[0].callback(repeated);
      assert.equal(repeated.system.length, 1);
      assert.deepEqual(repeated.system, [{ type: 'text', text: expected }]);
      assert.equal(state.modelListCalls, 0);
    } finally {
      await cleanup();
    }
  });
});

test('setupToolWorksAndRefreshes', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({ options: { configFile } });
    const cleanup = await setup(ctx);
    try {
      assert.equal(state.modelListCalls, 0);
      const tool = state.addedTools[0];
      assert.equal(tool.name, 'model_insights');

      const inventory = await tool.execute({});
      assert.equal(state.modelListCalls, 1);
      assert.ok(inventory.content.includes(HEADER));
      assert.match(inventory.content, /\| model-a \| provider-a \| FREE \| 0 \| 0 \| high, medium \|/);
      assert.match(inventory.content, /\| model-b \| provider-b \| PAID \| 1 \| 2 \| low \|/);
      assert.doesNotMatch(inventory.content, /disabled-model/);
      assert.match(inventory.content, /excluded 1 model\(s\) not explicitly enabled by Runtime/);

      const detail = await tool.execute({ model: 'provider-a/model-a' });
      assert.equal(state.modelListCalls, 2);
      assert.ok(detail.content.includes(HEADER));
      assert.match(detail.content, /\| model-a \| provider-a \| FREE \| 0 \| 0 \| high, medium \|/);
      assert.doesNotMatch(detail.content, /\| model-b \|/);
      assert.doesNotMatch(detail.content, /disabled-model/);
    } finally {
      await cleanup();
    }
  });
});

test('invalidConfigDoesNotBreakTool', async () => {
  const malformed = '{ "schemaVersion": 2, "recommendations": [';
  await withTempConfig(malformed, async (configFile) => {
    const loaded = await loadConfig({ file: configFile });
    assert.ok(loaded.error);

    const { ctx, state } = createHarness({ options: { configFile } });
    const cleanup = await setup(ctx);
    try {
      assert.equal(state.hookCallbacks.length, 1);
      const event = { system: [] };
      state.hookCallbacks[0].callback(event);
      assert.deepEqual(event.system, []);

      const tool = state.addedTools[0];
      const result = await tool.execute({});
      assert.equal(state.modelListCalls, 1);
      assert.ok(result.content.includes(HEADER));
      assert.match(result.content, /\| model-a \| provider-a \| FREE \| 0 \| 0 \| high, medium \|/);
      assert.ok(result.content.includes(loaded.error));
      assert.match(result.content, /_NOTE: .*\._$/);
    } finally {
      await cleanup();
    }
  });
});

test('staleRuntimeWithholdsModelRows', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({
      options: { configFile },
      modelList: async (call) => {
        if (call === 1) return runtimePayload();
        throw new Error('runtime offline');
      },
    });
    const cleanup = await setup(ctx);
    try {
      const callback = state.hookCallbacks[0].callback;
      const firstEvent = { system: [] };
      callback(firstEvent);
      assert.equal(firstEvent.system.length, 1);
      const injected = firstEvent.system[0].text;

      const tool = state.addedTools[0];
      const loaded = await tool.execute({});
      assert.equal(state.modelListCalls, 1);
      assert.match(loaded.content, /\| model-a \| provider-a \|/);
      assert.match(loaded.content, /\| model-b \| provider-b \|/);

      const stale = await tool.execute({});
      assert.equal(state.modelListCalls, 2);
      assert.match(stale.content, /\| STALE \|/);
      assert.match(stale.content, /withheld/);
      assert.doesNotMatch(stale.content, /model-a|model-b/);
      assert.doesNotMatch(stale.content, /Model \| Provider/);

      const afterEvent = { system: [] };
      callback(afterEvent);
      assert.equal(afterEvent.system.length, 1);
      assert.equal(afterEvent.system[0].text, injected);
    } finally {
      await cleanup();
    }
  });
});

test('missingHookApiFallsBackToTool', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({ options: { configFile }, withHook: false });
    const cleanup = await setup(ctx);
    try {
      assert.equal(state.hookCallbacks.length, 0);
      assert.equal(state.addedTools.length, 1);
      assert.equal(state.modelListCalls, 0);

      const result = await state.addedTools[0].execute({});
      assert.equal(state.modelListCalls, 1);
      assert.ok(result.content.includes(HEADER));
      assert.match(result.content, /\| model-a \| provider-a \|/);
    } finally {
      await cleanup();
    }
    assert.equal(state.toolDisposeCalls, 1);
  });
});

test('cleanupDisposesResources', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const normal = createHarness({ options: { configFile } });
    const normalCleanup = await setup(normal.ctx);
    await normalCleanup();
    assert.equal(normal.state.hookDisposeCalls, 1);
    assert.equal(normal.state.toolDisposeCalls, 1);

    let toolAttempted = 0;
    const hookRejecting = createHarness({
      options: { configFile },
      hookDispose: async () => { throw new Error('hook dispose failed'); },
      toolDispose: async () => { toolAttempted += 1; },
    });
    const hookCleanup = await setup(hookRejecting.ctx);
    await assert.doesNotReject(async () => { await hookCleanup(); });
    assert.equal(hookRejecting.state.hookDisposeCalls, 1);
    assert.equal(hookRejecting.state.toolDisposeCalls, 1);
    assert.equal(toolAttempted, 1);

    const toolRejecting = createHarness({
      options: { configFile },
      toolDispose: async () => { throw new Error('tool dispose failed'); },
    });
    const toolCleanup = await setup(toolRejecting.ctx);
    await assert.doesNotReject(async () => { await toolCleanup(); });
    assert.equal(toolRejecting.state.hookDisposeCalls, 1);
    assert.equal(toolRejecting.state.toolDisposeCalls, 1);
  });
});
