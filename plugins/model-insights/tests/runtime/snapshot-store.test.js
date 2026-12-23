import test from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotStore } from '../../src/runtime/snapshot-store.js';

const freeCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
const paidCost = [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }];

test('snapshotRefreshAndStale', async () => {
  let calls = 0;
  const ctx = {
    model: {
      list: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            data: [
              { id: 'model-b', providerID: 'provider-b', enabled: true, cost: paidCost, variants: ['high'] },
              { id: 'model-a', providerID: 'provider-a', enabled: true, cost: freeCost, variants: [{ id: 'low' }] },
              { id: 'disabled-model', providerID: 'provider-a', enabled: false, cost: freeCost, variants: [] },
            ],
          };
        }
        throw new Error('runtime offline');
      },
    },
  };

  const store = createSnapshotStore(ctx);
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
  const loadedAt = loaded.runtimeLoadedAt;

  const stale = await store.refresh();
  assert.equal(stale.runtimeStatus, 'stale');
  assert.equal(stale.runtimeError, 'runtime offline');
  assert.equal(stale.runtimeLoadedAt, loadedAt);
  assert.equal(typeof stale.refreshedAt, 'number');
  assert.equal(stale.unavailableModelCount, 1);
  assert.deepEqual(stale.models.map((model) => model.id), ['model-a', 'model-b']);
  assert.equal(store.get(), stale);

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
});
