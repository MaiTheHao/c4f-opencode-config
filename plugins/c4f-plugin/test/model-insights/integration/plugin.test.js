import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup } from '../../../src/setup.js';
import { createContextPipeline } from '../../../src/shared/context-pipeline.js';
import { createDiagnostics } from '../../../src/shared/diagnostics.js';
import { loadConfig } from '../../../src/modules/model-insights/config/loader.js';
import { validateConfig } from '../../../src/modules/model-insights/config/schema.js';
import { renderRecommendations } from '../../../src/modules/model-insights/context/render.js';
import * as modelInsightsModule from '../../../src/modules/model-insights/index.js';

const HEADER = '|Selector|Class|Input|Output|Variants|';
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
  env,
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
    ...(env ? { env } : {}),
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

test('module id, run contract, registry key and old plugin removal', async () => {
  assert.equal(modelInsightsModule.id, 'model-insights');
  assert.equal(typeof modelInsightsModule.run, 'function');

  const { registry } = await import('../../../src/modules/registry.js');
  assert.equal(registry.modelInsights.id, 'model-insights');
  assert.equal(typeof registry.modelInsights.run, 'function');

  const oldPluginDir = resolve(
    fileURLToPath(new URL('.', import.meta.url)),
    '../../../../model-insights',
  );
  assert.equal(existsSync(oldPluginDir), false, 'legacy plugins/model-insights folder must be removed');

  await withTempConfig(validConfig, async (configFile) => {
    const diagnostics = createDiagnostics({ sink: () => {} });
    const pipeline = createContextPipeline({}, { diagnostics });
    const handle = await modelInsightsModule.run({}, { configFile }, { diagnostics, context: pipeline });
    assert.equal(handle.id, 'model-insights');
    assert.equal(typeof handle.dispose, 'function');
    assert.equal(handle.options.enabled, true);
    await handle.ready;
    await handle.dispose();
    await handle.dispose(); // idempotent
  });
});

test('setup pipeline injects context for orchestrators without registry read and dedupes', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({ options: { configFile } });
    const cleanup = await setup(ctx, { modelInsights: modelInsightsModule });
    try {
      assert.equal(state.modelListCalls, 0);
      assert.equal(state.hookCallbacks.length, 1);
      assert.equal(state.hookCallbacks[0].name, 'context');
      assert.equal(state.addedTools.length, 1);
      assert.equal(state.addedTools[0].name, 'model_insights');

      const expected = renderRecommendations(validateConfig(validConfig));
      assert.ok(expected.length > 0);

      const event = { sessionID: 'sess-1', agent: 'main', system: [], tools: { model_insights: {} } };
      await state.hookCallbacks[0].callback(event);
      assert.deepEqual(event.system, [{ type: 'text', text: expected }]);
      assert.equal(Object.hasOwn(event.tools, 'model_insights'), true);

      await state.hookCallbacks[0].callback(event);
      assert.equal(event.system.length, 1);
      assert.deepEqual(event.system, [{ type: 'text', text: expected }]);

      const repeated = { sessionID: 'sess-1', agent: 'main', system: [] };
      await state.hookCallbacks[0].callback(repeated);
      assert.equal(repeated.system.length, 1);
      assert.deepEqual(repeated.system, [{ type: 'text', text: expected }]);
      assert.equal(state.modelListCalls, 0);
      await cleanup();
    } finally {
      await cleanup();
    }
  });
});

test('setup tool works with TTL cache and forced refresh', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({ options: { configFile } });
    const cleanup = await setup(ctx, { modelInsights: modelInsightsModule });
    try {
      assert.equal(state.modelListCalls, 0);
      const tool = state.addedTools[0];

      const inventory = await tool.execute({});
      assert.equal(state.modelListCalls, 1);
      assert.ok(inventory.content.includes(HEADER));
      assert.match(inventory.content, /\|provider-a\/model-a\|FREE\|0\|0\|high, medium\|/);
      assert.match(inventory.content, /\|provider-b\/model-b\|PAID\|1\|2\|low\|/);
      assert.doesNotMatch(inventory.content, /disabled-model/);
      assert.match(inventory.content, /excluded 1 model\(s\) not explicitly enabled by Runtime/);

      const detail = await tool.execute({ model: 'provider-a/model-a' });
      assert.equal(state.modelListCalls, 1, 'detail within TTL reuses cached snapshot');
      assert.ok(detail.content.includes(HEADER));
      assert.match(detail.content, /\|provider-a\/model-a\|FREE\|0\|0\|high, medium\|/);
      assert.doesNotMatch(detail.content, /\|provider-b\/model-b\|/);
      assert.doesNotMatch(detail.content, /disabled-model/);

      const forced = await tool.execute({ refresh: true });
      assert.equal(state.modelListCalls, 2, 'refresh:true forces a live registry list');
      assert.ok(forced.content.includes(HEADER));
    } finally {
      await cleanup();
    }
  });
});

test('invalid config does not break tool and keeps diagnostics in NOTE', async () => {
  const malformed = '{ "schemaVersion": 2, "recommendations": [';
  await withTempConfig(malformed, async (configFile) => {
    const loaded = await loadConfig({ file: configFile });
    assert.ok(loaded.error);

    const { ctx, state } = createHarness({ options: { configFile } });
    const cleanup = await setup(ctx, { modelInsights: modelInsightsModule });
    try {
      assert.equal(state.hookCallbacks.length, 1);
      const event = { sessionID: 'invalid', agent: 'main', system: [] };
      await state.hookCallbacks[0].callback(event);
      assert.deepEqual(event.system, []);

      const tool = state.addedTools[0];
      const result = await tool.execute({});
      assert.equal(state.modelListCalls, 1);
      assert.ok(result.content.includes(HEADER));
      assert.match(result.content, /\|provider-a\/model-a\|FREE\|0\|0\|high, medium\|/);
      assert.ok(result.content.includes(loaded.error));
      assert.match(result.content, /_NOTE: .*\._$/);
    } finally {
      await cleanup();
    }
  });
});

test('stale runtime shows last-known rows with explicit banner', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({
      options: { configFile },
      modelList: async (call) => {
        if (call === 1) return runtimePayload();
        throw new Error('runtime offline');
      },
    });
    const cleanup = await setup(ctx, { modelInsights: modelInsightsModule });
    try {
      const callback = state.hookCallbacks[0].callback;
      const firstEvent = { sessionID: 'stale-1', agent: 'main', system: [] };
      await callback(firstEvent);
      assert.equal(firstEvent.system.length, 1);
      const injected = firstEvent.system[0].text;

      const tool = state.addedTools[0];
      const loaded = await tool.execute({});
      assert.equal(state.modelListCalls, 1);
      assert.match(loaded.content, /\|provider-a\/model-a\|/);
      assert.match(loaded.content, /\|provider-b\/model-b\|/);

      // Force refresh hits the failing registry: rows are retained + banner.
      const stale = await tool.execute({ refresh: true });
      assert.equal(state.modelListCalls, 2);
      assert.match(stale.content, /\|provider-a\/model-a\|FREE\|/);
      assert.match(stale.content, /\|provider-b\/model-b\|PAID\|/);
      assert.match(stale.content, /showing last-known model data from /);
      assert.match(stale.content, /live registry refresh failed \(runtime offline\)/);

      // Existing session's injected text is stable.
      const afterEvent = { sessionID: 'stale-1', agent: 'main', system: [] };
      await callback(afterEvent);
      assert.equal(afterEvent.system.length, 1);
      assert.equal(afterEvent.system[0].text, injected);
    } finally {
      await cleanup();
    }
  });
});

test('leaf agent gets no system block and tool is removed via setup pipeline', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({ options: { configFile } });
    const cleanup = await setup(ctx, { modelInsights: modelInsightsModule });
    try {
      assert.equal(state.hookCallbacks.length, 1, 'single context hook from pipeline');
      const event = {
        sessionID: 'leaf-1',
        agent: 'slaves/planner/analyzer',
        system: [],
        tools: { model_insights: {}, code_retrieval: {} },
      };
      await state.hookCallbacks[0].callback(event);
      assert.deepEqual(event.system, []);
      assert.equal(Object.hasOwn(event.tools, 'model_insights'), false);
      assert.equal(Object.hasOwn(event.tools, 'code_retrieval'), true);
    } finally {
      await cleanup();
    }
  });
});

test('missing hook API falls back to tool', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({ options: { configFile }, withHook: false });
    const cleanup = await setup(ctx, { modelInsights: modelInsightsModule });
    try {
      assert.equal(state.hookCallbacks.length, 0);
      assert.equal(state.addedTools.length, 1);
      assert.equal(state.modelListCalls, 0);

      const result = await state.addedTools[0].execute({});
      assert.equal(state.modelListCalls, 1);
      assert.ok(result.content.includes(HEADER));
      assert.match(result.content, /\|provider-a\/model-a\|/);
    } finally {
      await cleanup();
    }
    assert.equal(state.toolDisposeCalls, 1);
  });
});

test('disabled module registers no contributor, tool policy or tool', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    // Disabled via options.
    const viaOptions = createHarness({ options: { modelInsights: { enabled: false, configFile } } });
    const cleanupOptions = await setup(viaOptions.ctx, { modelInsights: modelInsightsModule });
    assert.equal(viaOptions.state.addedTools.length, 0);
    const event = { sessionID: 'dis', agent: 'main', system: [] };
    await viaOptions.state.hookCallbacks[0].callback(event);
    assert.deepEqual(event.system, []);
    await cleanupOptions();

    // Disabled via C4F_MODEL_INSIGHTS env.
    const viaEnv = createHarness({ options: { configFile }, env: { C4F_MODEL_INSIGHTS: 'off' } });
    const cleanupEnv = await setup(viaEnv.ctx, { modelInsights: modelInsightsModule });
    assert.equal(viaEnv.state.addedTools.length, 0);
    const envEvent = { sessionID: 'dis-env', agent: 'main', system: [] };
    await viaEnv.state.hookCallbacks[0].callback(envEvent);
    assert.deepEqual(envEvent.system, []);
    await cleanupEnv();

    // Direct run: no contributor/policy added, valid handle returned.
    const diagnostics = createDiagnostics({ sink: () => {} });
    const pipeline = createContextPipeline({}, { diagnostics });
    const handle = await modelInsightsModule.run(
      { env: { C4F_MODEL_INSIGHTS: 'false' } },
      {},
      { diagnostics, context: pipeline },
    );
    assert.equal(handle.id, 'model-insights');
    assert.equal(handle.options.enabled, false);
    assert.equal(typeof handle.dispose, 'function');
    await handle.dispose();
  });
});

test('cleanup disposes tool -> contributor -> store, idempotently, tolerating errors', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const order = [];
    const diagnostics = createDiagnostics({ sink: () => {} });
    const ctx = {
      model: { list: async () => runtimePayload() },
      tool: {
        transform: async (callback) => {
          callback({ add() {} });
          return {
            dispose: async () => {
              order.push('tool');
              throw new Error('tool dispose failed');
            },
          };
        },
      },
    };
    const pipeline = {
      addContributor() {
        return {
          dispose: async () => {
            order.push('contributor');
          },
        };
      },
      addToolPolicy() {
        return {
          dispose: async () => {
            order.push('policy');
          },
        };
      },
    };
    const handle = await modelInsightsModule.run(ctx, { configFile }, { diagnostics, context: pipeline });
    await handle.ready;
    const originalDispose = handle.contextStore.dispose.bind(handle.contextStore);
    handle.contextStore.dispose = () => {
      order.push('store');
      return originalDispose();
    };
    await assert.doesNotReject(async () => { await handle.dispose(); });
    assert.equal(order[0], 'tool');
    assert.equal(order[1], 'contributor');
    assert.equal(order.at(-1), 'store');
    assert.ok(diagnostics.list({ phase: 'cleanup' }).length >= 1);

    const orderSnapshot = order.slice();
    await handle.dispose();
    assert.deepEqual(order, orderSnapshot, 'dispose is idempotent');
  });
});

test('cleanup via setup is idempotent and reports hook/tool dispose errors without throwing', async () => {
  await withTempConfig(validConfig, async (configFile) => {
    const { ctx, state } = createHarness({
      options: { configFile },
      hookDispose: async () => { throw new Error('hook dispose failed'); },
      toolDispose: async () => { throw new Error('tool dispose failed'); },
    });
    const cleanup = await setup(ctx, { modelInsights: modelInsightsModule });
    await assert.doesNotReject(async () => { await cleanup(); });
    assert.equal(state.toolDisposeCalls, 1);
    assert.equal(state.hookDisposeCalls, 1);
    await assert.doesNotReject(async () => { await cleanup(); });
    assert.equal(state.toolDisposeCalls, 1);
    assert.equal(state.hookDisposeCalls, 1);
  });
});
