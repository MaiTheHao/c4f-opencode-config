import test from 'node:test';
import assert from 'node:assert/strict';
import { registerModelInsightsTool } from '../../src/tools/model-insights/index.js';
import { DESCRIPTION, INPUT_SCHEMA, TOOL_NAME } from '../../src/tools/model-insights/schema.js';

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

async function registerWith({ snapshot = () => makeSnapshot(), refresh = async () => {}, getDiagnostics } = {}) {
  const added = [];
  const ctx = {
    tool: {
      transform: async (callback) => {
        callback({ add: (tool) => added.push(tool) });
        return { dispose() {} };
      },
    },
  };
  const registration = await registerModelInsightsTool({ ctx, snapshot, refresh, getDiagnostics });
  return { tool: added[0], added, registration };
}

const HEADER = '| Model | Provider | Class | Input | Output | Variants |';
const SEPARATOR = '|---|---|---|---:|---:|---|';

test('toolSchemaIsSmallAndSlim', () => {
  assert.ok(DESCRIPTION.length + JSON.stringify(INPUT_SCHEMA).length < 800);
  assert.equal(INPUT_SCHEMA.type, 'object');
  assert.deepEqual(Object.keys(INPUT_SCHEMA.properties).sort(), ['limit', 'model', 'scope']);
  assert.deepEqual(INPUT_SCHEMA.required, []);
  assert.equal(INPUT_SCHEMA.additionalProperties, false);

  assert.equal(INPUT_SCHEMA.properties.model.type, 'string');
  assert.deepEqual(INPUT_SCHEMA.properties.scope.enum, ['all', 'free']);
  assert.equal(INPUT_SCHEMA.properties.scope.default, 'all');
  assert.equal(INPUT_SCHEMA.properties.limit.type, 'integer');
  assert.equal(INPUT_SCHEMA.properties.limit.minimum, 1);
  assert.equal(INPUT_SCHEMA.properties.limit.maximum, 500);
  assert.equal(INPUT_SCHEMA.properties.limit.default, 100);

  for (const legacy of ['action', 'provider', 'paid_type', 'trigger', 'paidType', 'costTier', 'triggers']) {
    assert.equal(Object.hasOwn(INPUT_SCHEMA.properties, legacy), false);
  }
  assert.doesNotMatch(DESCRIPTION, /\baction\b|paid_type|trigger|CONFIGURED/i);
});

test('toolInventoryAndDetail', async () => {
  const harness = await registerWith();
  const inventory = await harness.tool.execute({});
  assert.match(inventory.content, /\| Model \| Provider \| Class \| Input \| Output \| Variants \|/);
  assert.ok(inventory.content.includes(HEADER));
  assert.ok(inventory.content.includes(SEPARATOR));
  assert.doesNotMatch(inventory.content, /Cost tier|Triggers/);
  assert.ok(inventory.content.includes('| model-a | provider-a | FREE | 0 | 0 | high, medium |'));
  assert.ok(inventory.content.includes('| model-c | provider-a | PAID | 1 | 2 | - |'));
  assert.ok(inventory.content.includes('| model-b | provider-b | PAID | 1 | 2 | low |'));
  assert.ok(inventory.content.includes('| model-d | provider-c | FREE | 0 | 0 | - |'));
  assert.ok(inventory.content.indexOf('model-a') < inventory.content.indexOf('model-c'));
  assert.ok(inventory.content.indexOf('model-c') < inventory.content.indexOf('model-b'));
  assert.ok(inventory.content.indexOf('model-b') < inventory.content.indexOf('model-d'));

  const limited = await harness.tool.execute({ limit: 2 });
  assert.ok(limited.content.includes('| model-a |'));
  assert.ok(limited.content.includes('| model-c |'));
  assert.doesNotMatch(limited.content, /\| model-b \||\| model-d \|/);

  const free = await harness.tool.execute({ scope: 'free' });
  assert.ok(free.content.includes('| model-a |'));
  assert.ok(free.content.includes('| model-d |'));
  assert.doesNotMatch(free.content, /\| model-b \||\| model-c \|/);

  const freeLimited = await harness.tool.execute({ scope: 'free', limit: 1 });
  assert.ok(freeLimited.content.includes('| model-a |'));
  assert.doesNotMatch(freeLimited.content, /\| model-d \|/);

  const detail = await harness.tool.execute({ model: 'provider-a/model-a' });
  assert.ok(detail.content.includes(HEADER));
  assert.ok(detail.content.includes('| model-a | provider-a | FREE | 0 | 0 | high, medium |'));
  assert.doesNotMatch(detail.content, /\| model-c \||\| model-b \||\| model-d \|/);

  const detailWithVariant = await harness.tool.execute({ model: 'provider-a/model-a#high' });
  assert.ok(detailWithVariant.content.includes('| model-a | provider-a | FREE | 0 | 0 | high, medium |'));
  assert.doesNotMatch(detailWithVariant.content, /\| model-c \|/);

  const notFound = await harness.tool.execute({ model: 'provider-a/missing' });
  assert.match(notFound.content, /\| NOT_FOUND \|/);
  assert.match(notFound.content, /no runtime model matched/);

  const calls = [];
  let refreshCalls = 0;
  const ordered = await registerWith({
    snapshot: () => { calls.push('snapshot'); return makeSnapshot(); },
    refresh: async () => { refreshCalls += 1; calls.push('refresh'); },
  });
  await ordered.tool.execute({ limit: 1 });
  assert.deepEqual(calls, ['refresh', 'snapshot']);
  assert.equal(refreshCalls, 1);
  await ordered.tool.execute({ limit: 1 });
  assert.deepEqual(calls, ['refresh', 'snapshot', 'refresh', 'snapshot']);
  assert.equal(refreshCalls, 2);

  const stale = await registerWith({
    snapshot: () => makeSnapshot({ runtimeStatus: 'stale', runtimeError: 'runtime offline' }),
  });
  const staleResult = await stale.tool.execute({});
  assert.match(staleResult.content, /\| STALE \|/);
  assert.match(staleResult.content, /Live availability could not be verified\. Last successful refresh: 2023-11-14T22:13:20\.000Z\./);
  assert.match(staleResult.content, /withheld/);
  assert.doesNotMatch(staleResult.content, /model-a|model-b/);
  assert.doesNotMatch(staleResult.content, /Model \| Provider/);

  const unavailable = await registerWith({
    snapshot: () => makeSnapshot({ runtimeStatus: 'unavailable', runtimeError: 'registry boom', models: [] }),
  });
  const unavailableResult = await unavailable.tool.execute({});
  assert.match(unavailableResult.content, /\| UNAVAILABLE \|/);
  assert.match(unavailableResult.content, /registry boom/);
  assert.doesNotMatch(unavailableResult.content, /model-a/);

  const withDiagnostics = await registerWith({
    snapshot: () => makeSnapshot({ unavailableModelCount: 1 }),
    getDiagnostics: () => ['config error: bad json', 'legacy skipped 2 entries'],
  });
  const diagnosed = await withDiagnostics.tool.execute({});
  assert.ok(diagnosed.content.includes(HEADER));
  assert.ok(diagnosed.content.includes('| model-a | provider-a | FREE | 0 | 0 | high, medium |'));
  assert.ok(diagnosed.content.includes('excluded 1 model(s) not explicitly enabled by Runtime'));
  assert.ok(diagnosed.content.includes('config error: bad json'));
  assert.ok(diagnosed.content.includes('legacy skipped 2 entries'));
  assert.match(diagnosed.content, /_NOTE: .*\._$/);

  const throwingDiagnostics = await registerWith({
    snapshot: () => makeSnapshot(),
    getDiagnostics: () => { throw new Error('diagnostics exploded'); },
  });
  const survived = await throwingDiagnostics.tool.execute({ scope: 'all' });
  assert.ok(survived.content.includes('| model-a |'));
  assert.doesNotMatch(survived.content, /\| ERROR \||_NOTE:/);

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
    null,
    [],
    new Date(),
  ];
  for (const input of invalidInputs) {
    const result = await invalidHarness.tool.execute(input);
    assert.match(result.content, /\| ERROR \|/);
  }
  const legacy = await invalidHarness.tool.execute({ action: 'list', paid_type: 'ALL' });
  assert.match(legacy.content, /unknown input "action"/);
  assert.equal(invalidRefreshCalls, 0);

  const emptyModel = await invalidHarness.tool.execute({ model: '' });
  assert.match(emptyModel.content, /\| ERROR \|/);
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
  assert.ok(result.content.includes('| model-a |'));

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
