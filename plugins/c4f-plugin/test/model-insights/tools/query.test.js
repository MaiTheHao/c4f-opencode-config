import test from 'node:test';
import assert from 'node:assert/strict';
import { registerModelInsightsTool } from '../../../src/modules/model-insights/tools/model-insights/index.js';
import { DESCRIPTION, INPUT_SCHEMA, TOOL_NAME } from '../../../src/modules/model-insights/tools/model-insights/schema.js';
import { createSnapshotStore } from '../../../src/modules/model-insights/runtime/snapshot-store.js';

function fixtureModels() {
  return [
    { id: 'model-b', providerID: 'provider-b', provider: 'provider-b', classification: 'PAID', input: 1, output: 2, variants: ['low'] },
    { id: 'model-a', providerID: 'provider-a', provider: 'provider-a', classification: 'FREE', input: 0, output: 0, variants: ['high', 'medium'] },
    { id: 'model-c', providerID: 'provider-a', provider: 'provider-a', classification: 'PAID', input: 1, output: 2, variants: [] },
    { id: 'model-d', providerID: 'provider-c', provider: 'provider-c', classification: 'FREE', input: 0, output: 0, variants: [] },
  ];
}

function makeSnapshot(overrides = {}) {
  return {
    models: fixtureModels(),
    runtimeStatus: 'loaded',
    runtimeLoadedAt: 1700000000000,
    runtimeError: null,
    unavailableModelCount: 0,
    refreshedAt: 1700000000000,
    ...overrides,
  };
}

async function registerWith({
  snapshot = () => makeSnapshot(),
  refresh = async () => {},
  getDiagnostics,
  ctx,
} = {}) {
  const added = [];
  const toolCtx = ctx ?? {
    tool: {
      transform: async (callback) => {
        callback({ add: (tool) => added.push(tool) });
        return { dispose() {} };
      },
    },
  };
  if (ctx) {
    ctx.tool = {
      transform: async (callback) => {
        callback({ add: (tool) => added.push(tool) });
        return { dispose() {} };
      },
    };
  }
  const registration = await registerModelInsightsTool({ ctx: toolCtx, snapshot, refresh, getDiagnostics });
  return { tool: added[0], added, registration };
}

const HEADER = '|Selector|Class|Input|Output|Variants|';
const SEPARATOR = '|---|---|---:|---:|---|';

function runtimePayload(count = 2) {
  const freeCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
  const data = [];
  for (let index = 0; index < count; index += 1) {
    data.push({
      id: `runtime-model-${String(index).padStart(2, '0')}`,
      providerID: 'provider-a',
      enabled: true,
      cost: freeCost,
      variants: index % 2 === 0 ? ['high'] : [],
    });
  }
  return { data };
}

test('toolSchemaIsSmallAndSlim', () => {
  const totalBytes = DESCRIPTION.length + JSON.stringify(INPUT_SCHEMA).length;
  assert.ok(totalBytes < 800);
  assert.ok(totalBytes <= 700, `description + schema should stay <= ~700 chars, got ${totalBytes}`);
  assert.equal(INPUT_SCHEMA.type, 'object');
  assert.deepEqual(Object.keys(INPUT_SCHEMA.properties).sort(), ['limit', 'model', 'refresh', 'scope']);
  assert.deepEqual(INPUT_SCHEMA.required, []);
  assert.equal(INPUT_SCHEMA.additionalProperties, false);

  assert.equal(INPUT_SCHEMA.properties.model.type, 'string');
  assert.deepEqual(INPUT_SCHEMA.properties.scope.enum, ['all', 'free']);
  assert.equal(INPUT_SCHEMA.properties.scope.default, 'all');
  assert.equal(INPUT_SCHEMA.properties.limit.type, 'integer');
  assert.equal(INPUT_SCHEMA.properties.limit.minimum, 1);
  assert.equal(INPUT_SCHEMA.properties.limit.maximum, 500);
  assert.equal(INPUT_SCHEMA.properties.limit.default, 20);
  assert.equal(INPUT_SCHEMA.properties.refresh.type, 'boolean');
  assert.equal(INPUT_SCHEMA.properties.refresh.default, false);

  for (const legacy of ['action', 'provider', 'paid_type', 'trigger', 'paidType', 'costTier', 'triggers']) {
    assert.equal(Object.hasOwn(INPUT_SCHEMA.properties, legacy), false);
  }
  assert.doesNotMatch(DESCRIPTION, /\baction\b|paid_type|trigger|CONFIGURED/i);
});

test('toolInventoryAndDetailCompactOutput', async () => {
  const harness = await registerWith();
  const inventory = await harness.tool.execute({});
  assert.ok(inventory.content.includes(HEADER));
  assert.ok(inventory.content.includes(SEPARATOR));
  assert.doesNotMatch(inventory.content, /Cost tier|Triggers/);
  assert.ok(inventory.content.includes('|provider-a/model-a|FREE|0|0|high, medium|'));
  assert.ok(inventory.content.includes('|provider-a/model-c|PAID|1|2||'));
  assert.ok(inventory.content.includes('|provider-b/model-b|PAID|1|2|low|'));
  assert.ok(inventory.content.includes('|provider-c/model-d|FREE|0|0||'));
  // No padded cells, no '-' placeholders.
  assert.doesNotMatch(inventory.content, /\| model-a \|/);
  assert.doesNotMatch(inventory.content, /\| - \|/);
  assert.ok(inventory.content.indexOf('model-a') < inventory.content.indexOf('model-c'));
  assert.ok(inventory.content.indexOf('model-c') < inventory.content.indexOf('model-b'));
  assert.ok(inventory.content.indexOf('model-b') < inventory.content.indexOf('model-d'));
  assert.doesNotMatch(inventory.content, /showing \d+ of \d+/);

  const limited = await harness.tool.execute({ limit: 2 });
  assert.ok(limited.content.includes('|provider-a/model-a|'));
  assert.ok(limited.content.includes('|provider-a/model-c|'));
  assert.doesNotMatch(limited.content, /\|provider-b\/model-b\||\|provider-c\/model-d\|/);
  assert.match(limited.content, /showing 2 of 4 model\(s\)/);

  const free = await harness.tool.execute({ scope: 'free' });
  assert.ok(free.content.includes('|provider-a/model-a|'));
  assert.ok(free.content.includes('|provider-c/model-d|'));
  assert.doesNotMatch(free.content, /\|provider-b\/model-b\||\|provider-a\/model-c\|/);

  const freeLimited = await harness.tool.execute({ scope: 'free', limit: 1 });
  assert.ok(freeLimited.content.includes('|provider-a/model-a|'));
  assert.doesNotMatch(freeLimited.content, /\|provider-c\/model-d\|/);
  assert.match(freeLimited.content, /showing 1 of 2 model\(s\)/);

  const detail = await harness.tool.execute({ model: 'provider-a/model-a' });
  assert.ok(detail.content.includes(HEADER));
  assert.ok(detail.content.includes('|provider-a/model-a|FREE|0|0|high, medium|'));
  assert.doesNotMatch(detail.content, /\|provider-a\/model-c\||\|provider-b\/model-b\||\|provider-c\/model-d\|/);

  const detailWithVariant = await harness.tool.execute({ model: 'provider-a/model-a#high' });
  assert.ok(detailWithVariant.content.includes('|provider-a/model-a|FREE|0|0|high, medium|'));
  assert.doesNotMatch(detailWithVariant.content, /\|provider-a\/model-c\|/);

  const notFound = await harness.tool.execute({ model: 'provider-a/missing' });
  assert.match(notFound.content, /\|NOT_FOUND\|/);
  assert.match(notFound.content, /no runtime model matched/);
});

test('default limit is 20 with truncation note; compact output saves >=25% bytes/row', async () => {
  function largeModels(count) {
    return Array.from({ length: count }, (_, index) => ({
      id: `model-${String(index).padStart(3, '0')}`,
      providerID: `provider-${String(index % 5).padStart(2, '0')}`,
      provider: `provider-${String(index % 5).padStart(2, '0')}`,
      classification: index % 2 === 0 ? 'FREE' : 'PAID',
      input: index % 2,
      output: index % 3,
      variants: index % 5 === 0 ? ['high', 'medium'] : [],
    }));
  }

  const twentyFive = await registerWith({ snapshot: () => makeSnapshot({ models: largeModels(25) }) });
  const defaultInventory = await twentyFive.tool.execute({});
  assert.ok(defaultInventory.content.includes(HEADER));
  const dataRows = defaultInventory.content.split('\n').filter((line) => line.startsWith('|provider-'));
  assert.equal(dataRows.length, 20, 'default limit is 20 rows');
  assert.match(defaultInventory.content, /showing 20 of 25 model\(s\)/);
  // Sorted by provider then model: first 20 rows cover the first 4 providers.
  assert.ok(defaultInventory.content.includes('|provider-03/model-018|'));
  assert.doesNotMatch(defaultInventory.content, /\|provider-04\//);

  const all = await twentyFive.tool.execute({ limit: 500 });
  assert.equal(all.content.split('\n').filter((line) => line.startsWith('|provider-')).length, 25);
  assert.doesNotMatch(all.content, /showing \d+ of \d+/);

  // Baseline was the padded 6-column table with '-' placeholders.
  function baselineOutput(models) {
    const header = '| Model | Provider | Class | Input | Output | Variants |';
    const separator = '|---|---|---|---:|---:|---|';
    const rows = models.map((model) => {
      const price = (value) => typeof value === 'number' && Number.isFinite(value) ? value : '-';
      const variants = Array.isArray(model.variants) && model.variants.length
        ? model.variants.join(', ')
        : '-';
      return `| ${model.id} | ${model.provider} | ${model.classification} | ${price(model.input)} | ${price(model.output)} | ${variants} |`;
    });
    return [header, separator, ...rows].join('\n');
  }
  const models = largeModels(25);
  const baselineBytes = Buffer.byteLength(baselineOutput(models), 'utf8');
  const compactBytes = Buffer.byteLength(all.content, 'utf8');
  assert.ok(
    compactBytes / 25 <= (baselineBytes / 25) * 0.75,
    `compact bytes/row ${(compactBytes / 25).toFixed(1)} must be >=25% smaller than baseline ${(baselineBytes / 25).toFixed(1)}`,
  );

  // 500-model fixture at default limit 20 stays small.
  const fiveHundred = await registerWith({ snapshot: () => makeSnapshot({ models: largeModels(500) }) });
  const default500 = await fiveHundred.tool.execute({});
  assert.ok(
    Buffer.byteLength(default500.content, 'utf8') <= 1800,
    `500-model default inventory should stay small, got ${Buffer.byteLength(default500.content, 'utf8')} bytes`,
  );
  assert.match(default500.content, /showing 20 of 500 model\(s\)/);
});

test('TTL reuses snapshot; refresh:true forces one list call', async () => {
  let listCalls = 0;
  const runtimeCtx = {
    model: {
      list: async () => {
        listCalls += 1;
        return runtimePayload(3);
      },
    },
  };
  const snapshotStore = createSnapshotStore(runtimeCtx, { ttlMs: 30_000, timeoutMs: 500 });
  const added = [];
  const ctx = {
    tool: {
      transform: async (callback) => {
        callback({ add: (tool) => added.push(tool) });
        return { dispose() {} };
      },
    },
  };
  await registerModelInsightsTool({
    ctx,
    snapshot: snapshotStore.get,
    refresh: snapshotStore.refresh,
  });
  const tool = added[0];

  const first = await tool.execute({});
  assert.equal(listCalls, 1);
  assert.ok(first.content.includes('|provider-a/runtime-model-00|FREE|0|0|high|'));

  const second = await tool.execute({});
  assert.equal(listCalls, 1, 'second call within TTL must not call ctx.model.list again');
  assert.equal(second.content, first.content);

  const detail = await tool.execute({ model: 'provider-a/runtime-model-01' });
  assert.equal(listCalls, 1, 'detail within TTL reuses snapshot');
  assert.ok(detail.content.includes('|provider-a/runtime-model-01|FREE|0|0||'));

  const forced = await tool.execute({ refresh: true });
  assert.equal(listCalls, 2, 'refresh:true forces a live registry refresh');
  assert.ok(forced.content.includes(HEADER));
});

test('refresh/status ordering and stale rows with banner', async () => {
  const calls = [];
  const refreshArgs = [];
  let refreshCalls = 0;
  const ordered = await registerWith({
    snapshot: () => { calls.push('snapshot'); return makeSnapshot(); },
    refresh: async (options) => {
      refreshCalls += 1;
      refreshArgs.push(options);
      calls.push('refresh');
    },
  });
  await ordered.tool.execute({ limit: 1 });
  assert.deepEqual(calls, ['refresh', 'snapshot']);
  assert.equal(refreshCalls, 1);
  assert.deepEqual(refreshArgs, [{ force: false }]);
  await ordered.tool.execute({ limit: 1 });
  assert.deepEqual(calls, ['refresh', 'snapshot', 'refresh', 'snapshot']);
  assert.equal(refreshCalls, 2);
  assert.deepEqual(refreshArgs, [{ force: false }, { force: false }]);
  await ordered.tool.execute({ limit: 1, refresh: true });
  assert.deepEqual(refreshArgs.at(-1), { force: true });

  const stale = await registerWith({
    snapshot: () => makeSnapshot({
      runtimeStatus: 'stale',
      runtimeError: 'runtime offline',
      runtimeLoadedAt: 1700000000000,
    }),
  });
  const staleResult = await stale.tool.execute({});
  assert.ok(staleResult.content.includes(HEADER));
  assert.ok(staleResult.content.includes('|provider-a/model-a|FREE|0|0|high, medium|'));
  assert.ok(staleResult.content.includes('|provider-b/model-b|PAID|1|2|low|'));
  assert.match(staleResult.content, /live registry refresh failed \(runtime offline\)/);
  assert.match(staleResult.content, /showing last-known model data from 2023-11-14T22:13:20\.000Z/);
  assert.doesNotMatch(staleResult.content, /\|STALE\|/);

  // Stale with no cached models falls back to the withheld status table.
  const staleEmpty = await registerWith({
    snapshot: () => makeSnapshot({ runtimeStatus: 'stale', runtimeError: 'runtime offline', models: [] }),
  });
  const staleEmptyResult = await staleEmpty.tool.execute({});
  assert.match(staleEmptyResult.content, /\|STALE\|/);
  assert.match(staleEmptyResult.content, /withheld/);
  assert.doesNotMatch(staleEmptyResult.content, /model-a|model-b/);

  const unavailable = await registerWith({
    snapshot: () => makeSnapshot({ runtimeStatus: 'unavailable', runtimeError: 'registry boom', models: [] }),
  });
  const unavailableResult = await unavailable.tool.execute({});
  assert.match(unavailableResult.content, /\|UNAVAILABLE\|/);
  assert.match(unavailableResult.content, /registry boom/);
  assert.doesNotMatch(unavailableResult.content, /model-a/);

  const withDiagnostics = await registerWith({
    snapshot: () => makeSnapshot({ unavailableModelCount: 1 }),
    getDiagnostics: () => ['config error: bad json', 'legacy skipped 2 entries'],
  });
  const diagnosed = await withDiagnostics.tool.execute({});
  assert.ok(diagnosed.content.includes(HEADER));
  assert.ok(diagnosed.content.includes('|provider-a/model-a|FREE|0|0|high, medium|'));
  assert.ok(diagnosed.content.includes('excluded 1 model(s) not explicitly enabled by Runtime'));
  assert.ok(diagnosed.content.includes('config error: bad json'));
  assert.ok(diagnosed.content.includes('legacy skipped 2 entries'));
  assert.match(diagnosed.content, /_NOTE: .*\._$/);

  const throwingDiagnostics = await registerWith({
    snapshot: () => makeSnapshot(),
    getDiagnostics: () => { throw new Error('diagnostics exploded'); },
  });
  const survived = await throwingDiagnostics.tool.execute({ scope: 'all' });
  assert.ok(survived.content.includes('|provider-a/model-a|'));
  assert.doesNotMatch(survived.content, /\|ERROR\||_NOTE:/);
});

test('leaf agent calls are blocked at execute (defense in depth)', async () => {
  let refreshCalls = 0;
  const blocked = await registerWith({
    refresh: async () => { refreshCalls += 1; },
  });
  const leafResult = await blocked.tool.execute({}, { agent: 'slaves/builder/worker' });
  assert.match(leafResult.content, /\|ERROR\|/);
  assert.match(leafResult.content, /tool unavailable for leaf agent/);
  assert.equal(refreshCalls, 0, 'leaf call is refused before refresh');
  const objectLeaf = await blocked.tool.execute({}, { agent: { id: 'research/sub/scout' } });
  assert.match(objectLeaf.content, /\|ERROR\|/);
  assert.match(objectLeaf.content, /tool unavailable for leaf agent/);
  assert.equal(refreshCalls, 0);

  const allowed = await blocked.tool.execute({}, { agent: 'slaves/builder' });
  assert.ok(allowed.content.includes(HEADER));
  assert.equal(refreshCalls, 1);

  let invalidRefreshCalls = 0;
  const invalidHarness = await registerWith({
    refresh: async () => { invalidRefreshCalls += 1; },
  });
  const invalidInputs = [
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
    { scope: 'paid' },
    { action: 'list', paid_type: 'ALL' },
    { provider: 'provider-a' },
    { trigger: 'tests' },
    { model: 123 },
    { refresh: 'yes' },
    { refresh: 1 },
    null,
    [],
    new Date(),
  ];
  for (const input of invalidInputs) {
    const result = await invalidHarness.tool.execute(input);
    assert.match(result.content, /\|ERROR\|/);
  }
  const legacy = await invalidHarness.tool.execute({ action: 'list', paid_type: 'ALL' });
  assert.match(legacy.content, /unknown input "action"/);
  assert.equal(invalidRefreshCalls, 0);

  const emptyModel = await invalidHarness.tool.execute({ model: '' });
  assert.match(emptyModel.content, /\|ERROR\|/);
  assert.match(emptyModel.content, /model is required/);
  assert.doesNotMatch(emptyModel.content, /_NOTE:/);
  assert.equal(invalidRefreshCalls, 1);
});

test('toolRegistrationAndFallback', async () => {
  const added = [];
  let disposed = 0;
  const ctx = {
    tool: {
      transform: async (callback) => {
        callback({ add: (tool) => added.push(tool) });
        return { dispose: async () => { disposed += 1; } };
      },
    },
  };
  const registration = await registerModelInsightsTool({
    ctx,
    snapshot: () => makeSnapshot(),
    refresh: async () => {},
  });
  assert.ok(registration);
  assert.equal(added.length, 1);
  assert.equal(added[0].name, TOOL_NAME);
  assert.deepEqual(added[0].options, { codemode: false });
  assert.equal(added[0].description, DESCRIPTION);
  assert.equal(added[0].input, INPUT_SCHEMA);
  const result = await added[0].execute({});
  assert.ok(result.content.includes('|provider-a/model-a|'));

  await registration.dispose();
  assert.equal(disposed, 1);

  let functionCleanup = 0;
  const functionRegistration = await registerModelInsightsTool({
    ctx: {
      tool: {
        transform: (callback) => {
          callback({ add() {} });
          return async () => { functionCleanup += 1; };
        },
      },
    },
    snapshot: () => makeSnapshot(),
    refresh: async () => {},
  });
  await functionRegistration.dispose();
  assert.equal(functionCleanup, 1);

  const baseOptions = { snapshot: () => makeSnapshot(), refresh: async () => {} };
  assert.equal(await registerModelInsightsTool({ ctx: {}, ...baseOptions }), undefined);
  assert.equal(await registerModelInsightsTool({ ctx: { tool: {} }, ...baseOptions }), undefined);
  assert.equal(await registerModelInsightsTool({ ctx: { tool: { transform: 'nope' } }, ...baseOptions }), undefined);
  assert.equal(await registerModelInsightsTool({ ...baseOptions }), undefined);
  assert.equal(await registerModelInsightsTool(), undefined);
});
