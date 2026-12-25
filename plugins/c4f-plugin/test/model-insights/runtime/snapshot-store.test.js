import test from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotStore } from '../../../src/modules/model-insights/runtime/snapshot-store.js';

const freeCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
const paidCost = [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }];

function payload() {
  return {
    data: [
      { id: 'model-b', providerID: 'provider-b', enabled: true, cost: paidCost, variants: ['high'] },
      { id: 'model-a', providerID: 'provider-a', enabled: true, cost: freeCost, variants: [{ id: 'low' }] },
      { id: 'disabled-model', providerID: 'provider-a', enabled: false, cost: freeCost, variants: [] },
    ],
  };
}

test('snapshot initial shape, loading, TTL reuse and forced refresh', async () => {
  let calls = 0;
  let now = 1000;
  const store = createSnapshotStore({
    model: {
      list: async () => {
        calls += 1;
        return payload();
      },
    },
  }, { ttlMs: 30_000, now: () => now });
  assert.deepEqual(Object.keys(store).sort(), ['get', 'refresh']);
  assert.equal(store.start, undefined);
  assert.equal(store.stop, undefined);

  const initial = store.get();
  assert.deepEqual(Object.keys(initial).sort(), [
    'models',
    'refreshedAt',
    'runtimeError',
    'runtimeLoadedAt',
    'runtimeStatus',
    'unavailableModelCount',
  ]);
  assert.equal(initial.runtimeStatus, 'unavailable');
  assert.equal(initial.runtimeError, 'runtime registry has not been loaded');
  assert.deepEqual(initial.models, []);
  assert.equal(initial.runtimeLoadedAt, null);
  assert.equal(initial.unavailableModelCount, 0);
  assert.equal(initial.refreshedAt, null);

  const loaded = await store.refresh();
  assert.equal(calls, 1);
  assert.equal(loaded.runtimeStatus, 'loaded');
  assert.equal(loaded.runtimeError, null);
  assert.equal(typeof loaded.runtimeLoadedAt, 'number');
  assert.equal(typeof loaded.refreshedAt, 'number');
  assert.equal(loaded.unavailableModelCount, 1);
  assert.deepEqual(loaded.models.map((model) => `${model.providerID}/${model.id}`), [
    'provider-a/model-a',
    'provider-b/model-b',
  ]);
  assert.equal(loaded.models[0].classification, 'FREE');
  assert.deepEqual(loaded.models[0].variants, ['low']);
  assert.equal(loaded.models[1].classification, 'PAID');
  assert.deepEqual(loaded.models[1].variants, ['high']);

  // Within TTL the cached loaded snapshot is reused with no new list() call.
  now += 1000;
  const reused = await store.refresh();
  assert.equal(calls, 1);
  assert.equal(reused, loaded);
  assert.equal(store.get(), loaded);

  // Force bypasses the TTL cache and hits the registry again.
  const forced = await store.refresh({ force: true });
  assert.equal(calls, 2);
  assert.notEqual(forced, loaded);
  assert.equal(forced.runtimeStatus, 'loaded');
  assert.equal(forced.refreshedAt, now);

  // After the TTL expires, a non-forced refresh hits the registry again.
  now += 30_001;
  await store.refresh();
  assert.equal(calls, 3);
});

test('snapshot failure retains last-known models as stale and status transitions', async () => {
  let calls = 0;
  let now = 1000;
  const store = createSnapshotStore({
    model: {
      list: async () => {
        calls += 1;
        if (calls === 1) return payload();
        throw new Error('runtime offline');
      },
    },
  }, { ttlMs: 30_000, now: () => now });

  const loaded = await store.refresh();
  assert.equal(loaded.runtimeStatus, 'loaded');
  const loadedAt = loaded.runtimeLoadedAt;

  now += 10;
  const stale = await store.refresh({ force: true });
  assert.equal(calls, 2);
  assert.equal(stale.runtimeStatus, 'stale');
  assert.equal(stale.runtimeError, 'runtime offline');
  assert.equal(stale.runtimeLoadedAt, loadedAt);
  assert.equal(stale.refreshedAt, now);
  assert.equal(stale.unavailableModelCount, 1);
  assert.deepEqual(stale.models.map((model) => model.id), ['model-a', 'model-b']);
  assert.equal(store.get(), stale);

  // Stale is not considered fresh, so another refresh retries.
  const staleAgain = await store.refresh();
  assert.equal(calls, 3);
  assert.equal(staleAgain.runtimeStatus, 'stale');
  assert.deepEqual(staleAgain.models.map((model) => model.id), ['model-a', 'model-b']);

  const failingStore = createSnapshotStore({ model: { list: async () => { throw new Error('not ready'); } } });
  const unavailable = await failingStore.refresh();
  assert.equal(unavailable.runtimeStatus, 'unavailable');
  assert.equal(unavailable.runtimeError, 'not ready');
  assert.equal(unavailable.runtimeLoadedAt, null);
  assert.deepEqual(unavailable.models, []);
  assert.equal(unavailable.unavailableModelCount, 0);
  assert.equal(typeof unavailable.refreshedAt, 'number');

  const missingStore = createSnapshotStore({});
  const missing = await missingStore.refresh();
  assert.equal(missing.runtimeStatus, 'unavailable');
  assert.match(missing.runtimeError, /ctx\.model\.list\(\) is not available/);
});

test('snapshot single-flight and timeout', async () => {
  let concurrentCalls = 0;
  let resolveList;
  const concurrentStore = createSnapshotStore({
    model: {
      list: () => {
        concurrentCalls += 1;
        return new Promise((resolve) => { resolveList = resolve; });
      },
    },
  });
  const first = concurrentStore.refresh();
  const second = concurrentStore.refresh();
  assert.equal(first, second);
  assert.equal(concurrentCalls, 1);
  resolveList({ data: [{ id: 'model-a', providerID: 'provider-a', enabled: true, cost: freeCost, variants: [] }] });
  const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);
  assert.equal(concurrentCalls, 1);
  assert.equal(firstSnapshot.runtimeStatus, 'loaded');
  assert.equal(secondSnapshot, firstSnapshot);

  // Hung list call times out quickly instead of hanging the tool call.
  const hungStore = createSnapshotStore({
    model: { list: () => new Promise(() => {}) },
  }, { timeoutMs: 25 });
  const started = Date.now();
  const timedOut = await hungStore.refresh();
  const elapsed = Date.now() - started;
  assert.equal(timedOut.runtimeStatus, 'unavailable');
  assert.match(timedOut.runtimeError, /model registry timed out after 25ms/);
  assert.ok(elapsed < 1000, `timeout should return quickly, elapsed ${elapsed}ms`);

  // Timeout after a previous load retains rows and marks stale.
  let calls = 0;
  const retainedStore = createSnapshotStore({
    model: {
      list: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(payload());
        return new Promise(() => {});
      },
    },
  }, { timeoutMs: 20 });
  const loaded = await retainedStore.refresh();
  assert.equal(loaded.runtimeStatus, 'loaded');
  const stale = await retainedStore.refresh({ force: true });
  assert.equal(stale.runtimeStatus, 'stale');
  assert.match(stale.runtimeError, /timed out/);
  assert.deepEqual(stale.models.map((model) => model.id), ['model-a', 'model-b']);
});
