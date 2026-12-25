import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContextPipeline } from '../../../src/shared/context-pipeline.js';
import { createDiagnostics } from '../../../src/shared/diagnostics.js';
import { validateConfig } from '../../../src/modules/model-insights/config/schema.js';
import { renderRecommendations, CONTEXT_MARKER } from '../../../src/modules/model-insights/context/render.js';
import { createContextStore } from '../../../src/modules/model-insights/context/store.js';
import {
  MODEL_CONTEXT_SLOT,
  MODEL_TOOL_POLICY_PRIORITY,
  createModelContextContributor,
  createModelToolPolicy,
} from '../../../src/modules/model-insights/context/contributor.js';

const v2Config = (recommendations) => ({ schemaVersion: 2, recommendations });

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'model-insights-hook-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function makeStore(dir, config) {
  const base = join(dir, 'base.json');
  await writeFile(base, JSON.stringify(config));
  const store = createContextStore({ file: base, overrideFile: join(dir, 'missing-override.json') });
  await store.refreshIfChanged();
  return { store, base };
}

function makePipeline() {
  let callback;
  const ctx = {
    session: {
      hook(name, fn) {
        assert.equal(name, 'context');
        callback = fn;
        return { dispose: async () => {} };
      },
    },
  };
  const diagnostics = createDiagnostics({ sink: () => {} });
  const pipeline = createContextPipeline(ctx, { diagnostics });
  pipeline.register();
  return { pipeline, diagnostics, get callback() { return callback; } };
}

test('leaf agent receives no system block and loses model_insights tool via pipeline', async () => {
  await withTempDir(async (dir) => {
    const config = v2Config([
      { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
    ]);
    const { store } = await makeStore(dir, config);
    const { pipeline, callback } = makePipeline();
    pipeline.addContributor({
      id: 'model-insights',
      slot: MODEL_CONTEXT_SLOT,
      onContext: createModelContextContributor({ contextStore: store }),
    });
    pipeline.addToolPolicy({
      id: 'model-insights-tools',
      priority: MODEL_TOOL_POLICY_PRIORITY,
      apply: createModelToolPolicy(),
    });

    const leafEvent = {
      sessionID: 'leaf-session',
      agent: 'slaves/builder/worker',
      system: [],
      tools: { model_insights: {}, code_retrieval: {} },
    };
    await callback(leafEvent);
    assert.deepEqual(leafEvent.system, []);
    assert.equal(Object.hasOwn(leafEvent.tools, 'model_insights'), false);
    assert.equal(Object.hasOwn(leafEvent.tools, 'code_retrieval'), true);

    const orchestratorEvent = {
      sessionID: 'orch-session',
      agent: 'slaves/builder',
      system: [],
      tools: { model_insights: {}, code_retrieval: {} },
    };
    await callback(orchestratorEvent);
    const expected = renderRecommendations(validateConfig(config));
    assert.deepEqual(orchestratorEvent.system, [{ type: 'text', text: expected }]);
    assert.equal(Object.hasOwn(orchestratorEvent.tools, 'model_insights'), true);

    // All nine leaf ids are gated; the object form of agent is also handled.
    for (const leaf of [
      'slaves/builder/worker', 'slaves/builder/scout', 'slaves/builder/reviewer',
      'slaves/planner/analyzer', 'slaves/planner/critic', 'slaves/planner/webscout',
      'research/sub/auditor', 'research/sub/researcher', 'research/sub/scout',
    ]) {
      const event = { sessionID: `leaf-${leaf}`, agent: { id: leaf }, system: [], tools: { model_insights: {} } };
      await callback(event);
      assert.deepEqual(event.system, [], `${leaf} must not receive a system block`);
      assert.equal(Object.hasOwn(event.tools, 'model_insights'), false, `${leaf} tool removed`);
    }
  });
});

test('marker dedupe, malformed events and session snapshots stable across config edits', async () => {
  await withTempDir(async (dir) => {
    const firstConfig = v2Config([
      { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
    ]);
    const { store, base } = await makeStore(dir, firstConfig);
    const { pipeline, callback } = makePipeline();
    pipeline.addContributor({
      id: 'model-insights',
      slot: MODEL_CONTEXT_SLOT,
      onContext: createModelContextContributor({ contextStore: store }),
    });

    const firstText = renderRecommendations(validateConfig(firstConfig));
    const event = { sessionID: 'sess-1', agent: 'main', system: [] };
    await callback(event);
    assert.deepEqual(event.system, [{ type: 'text', text: firstText }]);
    // Same event again and repeated event are marker-deduped.
    await callback(event);
    assert.equal(event.system.length, 1);
    const repeated = { sessionID: 'sess-1', agent: 'main', system: [] };
    await callback(repeated);
    assert.equal(repeated.system.length, 1);
    assert.deepEqual(repeated.system, [{ type: 'text', text: firstText }]);
    // Existing marker from another contributor suppresses injection.
    const existing = {
      sessionID: 'sess-1',
      agent: 'main',
      system: [{ type: 'text', text: `${CONTEXT_MARKER}\nother` }],
    };
    await callback(existing);
    assert.equal(existing.system.length, 1);

    // Malformed events are ignored (no throw).
    await assert.doesNotReject(async () => {
      await callback(null);
      await callback({});
      await callback({ system: 'not-an-array' });
      await callback({ agent: 'main', system: [] });
    });

    // Edit config on disk; existing session keeps the same bytes, new session gets new text.
    const secondConfig = v2Config([
      { providerID: 'provider-b', id: 'model-b', variant: 'high', triggers: ['architecture'] },
    ]);
    await writeFile(base, JSON.stringify(secondConfig));
    const existingAgain = { sessionID: 'sess-1', agent: 'main', system: [] };
    await callback(existingAgain);
    assert.deepEqual(existingAgain.system, [{ type: 'text', text: firstText }]);

    const secondText = renderRecommendations(validateConfig(secondConfig));
    assert.notEqual(secondText, firstText);
    const newSession = { sessionID: 'sess-2', agent: 'main', system: [] };
    await callback(newSession);
    assert.deepEqual(newSession.system, [{ type: 'text', text: secondText }]);

    // Snapshot LRU cap is 500 and is enforced.
    const { store: lruStore } = await makeStore(dir, firstConfig);
    assert.equal(lruStore.sessionCapacity, 500);
    for (let i = 0; i < 501; i += 1) lruStore.getSessionText(`s-${i}`);
    assert.equal(lruStore.sessionCount, 500);
    assert.equal(lruStore.peekSessionText('s-0'), undefined);
    assert.notEqual(lruStore.peekSessionText('s-500'), undefined);
  });
});

test('slot ordering puts model-insights after async slot-20 swarm contributor', async () => {
  await withTempDir(async (dir) => {
    const config = v2Config([
      { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
    ]);
    const { store } = await makeStore(dir, config);
    const { pipeline, callback } = makePipeline();
    // Register model-insights (slot 30) first, then a slow swarm mock (slot 20).
    pipeline.addContributor({
      id: 'model-insights',
      slot: MODEL_CONTEXT_SLOT,
      onContext: createModelContextContributor({ contextStore: store }),
    });
    pipeline.addContributor({
      id: 'swarm',
      slot: 20,
      onContext: async (event, helpers) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        helpers.appendSystemPartOnce(event, { marker: '<swarm>', part: { type: 'text', text: '<swarm>' } });
      },
    });

    const event = { sessionID: 'ordered', agent: 'main', system: [] };
    await callback(event);
    assert.equal(event.system.length, 2);
    assert.equal(event.system[0].text, '<swarm>');
    assert.ok(event.system[1].text.includes(CONTEXT_MARKER));
    assert.ok(event.system[1].text.includes('provider-a/model-a'));

    // Consecutive turns with unchanged config are byte-identical.
    const turn2 = { sessionID: 'ordered', agent: 'main', system: [] };
    await callback(turn2);
    assert.deepEqual(turn2.system, event.system);
  });
});
