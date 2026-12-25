import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig } from '../../../src/modules/model-insights/config/schema.js';
import { loadConfig } from '../../../src/modules/model-insights/config/loader.js';
import { renderRecommendations } from '../../../src/modules/model-insights/context/render.js';
import { createContextStore } from '../../../src/modules/model-insights/context/store.js';

const v2Config = (recommendations) => ({
  schemaVersion: 2,
  recommendations,
});

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'model-insights-context-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('storeRefreshReloadsConfig', async () => {
  await withTempDir(async (dir) => {
    const baseFile = join(dir, 'base.json');
    const missingOverride = join(dir, 'missing-override.json');

    const firstRaw = v2Config([
      { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
    ]);
    await writeFile(baseFile, JSON.stringify(firstRaw));

    const store = createContextStore({
      configFile: baseFile,
      overrideFile: missingOverride,
      // A runtime ctx, if mistakenly passed, must never be used by the store.
      ctx: {
        model: {
          list() {
            throw new Error('runtime registry must not be called');
          },
        },
      },
    });
    assert.equal(store.getText(), '');
    assert.deepEqual(store.getDiagnostics(), []);
    assert.equal(store.isLoaded(), false);

    await store.refresh();
    assert.equal(store.getText(), renderRecommendations(validateConfig(firstRaw)));
    assert.deepEqual(store.getDiagnostics(), []);
    assert.equal(store.isLoaded(), true);

    const secondRaw = v2Config([
      { providerID: 'provider-b', id: 'model-b', variant: 'low', costTier: 3, triggers: ['planning'] },
    ]);
    await writeFile(baseFile, JSON.stringify(secondRaw));
    await store.refresh();

    const secondText = renderRecommendations(validateConfig(secondRaw));
    assert.equal(store.getText(), secondText);
    assert.notEqual(store.getText(), renderRecommendations(validateConfig(firstRaw)));
    assert.ok(store.getText().includes('provider-b/model-b#low — planning (tier 3)'));
    assert.deepEqual(store.getDiagnostics(), []);

    // Tolerate the `{ file }` option alias.
    const aliasStore = createContextStore({ file: baseFile, overrideFile: missingOverride });
    await aliasStore.refresh();
    assert.equal(aliasStore.getText(), secondText);
  });
});

test('storeDiagnosticsAndTimer', async () => {
  await withTempDir(async (dir) => {
    // Missing base + invalid override -> both base error and override error.
    const missingBase = join(dir, 'missing-base.json');
    const badOverride = join(dir, 'bad-override.json');
    await writeFile(badOverride, '{ not json');
    const brokenStore = createContextStore({
      file: missingBase,
      overrideFile: badOverride,
    });
    await brokenStore.refresh();
    const brokenDiagnostics = brokenStore.getDiagnostics();
    assert.ok(brokenDiagnostics.length >= 2);
    assert.ok(brokenDiagnostics.every((message) => typeof message === 'string' && message.length > 0));
    assert.ok(brokenDiagnostics.some((message) => /cannot read/.test(message)));
    assert.ok(brokenDiagnostics.some((message) => /invalid JSON/.test(message)));
    assert.equal(brokenStore.getText(), '');

    // Legacy v1 warning surfaces in diagnostics while mapped entries still render.
    const legacyFile = join(dir, 'legacy.json');
    await writeFile(legacyFile, JSON.stringify({
      schemaVersion: 1,
      models: [
        { id: 'mapped', providerID: 'provider-a', triggers: ['tests'] },
        { id: 'skipped-no-provider', triggers: ['tests'] },
      ],
    }));
    const legacyStore = createContextStore({
      file: legacyFile,
      overrideFile: join(dir, 'missing-override.json'),
    });
    await legacyStore.refresh();
    assert.deepEqual(legacyStore.getDiagnostics(), [
      'skipped 1 unmappable legacy model(s)',
    ]);
    assert.ok(legacyStore.getText().includes('provider-a/mapped — tests'));

    // start/stop are idempotent and non-positive intervals are ignored.
    assert.doesNotThrow(() => {
      legacyStore.start(0);
      legacyStore.start(-100);
      assert.equal(legacyStore.timerActive, false);
      legacyStore.start(60000);
      assert.equal(legacyStore.timerActive, true);
      legacyStore.start(60000);
      legacyStore.stop();
      assert.equal(legacyStore.timerActive, false);
      legacyStore.stop();
    });

    // Diagnostics are returned as a copy, not internal state.
    const diagnosticsCopy = legacyStore.getDiagnostics();
    diagnosticsCopy.push('mutated');
    assert.deepEqual(legacyStore.getDiagnostics(), [
      'skipped 1 unmappable legacy model(s)',
    ]);
  });
});

test('no default timer; optional refreshMs timer is unrefed and stops on dispose', async () => {
  await withTempDir(async (dir) => {
    const baseFile = join(dir, 'base.json');
    await writeFile(baseFile, JSON.stringify(v2Config([
      { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
    ])));

    const originalSetInterval = globalThis.setInterval;
    let intervalCalls = 0;
    let unrefCalled = false;
    globalThis.setInterval = (...args) => {
      intervalCalls += 1;
      const timer = originalSetInterval(...args);
      const originalUnref = timer.unref ? timer.unref.bind(timer) : undefined;
      timer.unref = () => {
        unrefCalled = true;
        return originalUnref ? originalUnref() : timer;
      };
      return timer;
    };
    try {
      const defaultStore = createContextStore({ file: baseFile, overrideFile: join(dir, 'missing.json') });
      assert.equal(intervalCalls, 0, 'no timer by default');
      assert.equal(defaultStore.timerActive, false);

      const timedStore = createContextStore({
        file: baseFile,
        overrideFile: join(dir, 'missing.json'),
        refreshMs: 60000,
      });
      assert.equal(intervalCalls, 1, 'refreshMs starts exactly one timer');
      assert.equal(timedStore.timerActive, true);
      assert.equal(unrefCalled, true, 'refresh timer must be unrefed');
      timedStore.dispose();
      assert.equal(timedStore.timerActive, false);
    } finally {
      globalThis.setInterval = originalSetInterval;
    }
  });
});

test('refreshIfChanged skips parsing when mtime and size are unchanged', async () => {
  await withTempDir(async (dir) => {
    const baseFile = join(dir, 'base.json');
    const first = v2Config([{ providerID: 'provider-a', id: 'model-a', triggers: ['tests'] }]);
    await writeFile(baseFile, JSON.stringify(first));

    let loadCalls = 0;
    const store = createContextStore({
      file: baseFile,
      overrideFile: join(dir, 'missing-override.json'),
    }, {
      loadConfig: async (options) => {
        loadCalls += 1;
        return loadConfig(options);
      },
    });

    const initial = await store.refreshIfChanged();
    assert.equal(initial.changed, true);
    assert.equal(loadCalls, 1);
    assert.ok(initial.text.includes('provider-a/model-a'));

    const unchanged = await store.refreshIfChanged();
    assert.equal(unchanged.changed, false);
    assert.equal(loadCalls, 1, 'unchanged stat must not parse config again');
    assert.equal(unchanged.text, initial.text);

    // Force always reloads.
    const forced = await store.refreshIfChanged({ force: true });
    assert.equal(forced.changed, true);
    assert.equal(loadCalls, 2);

    // Change the base file (different content/size); next change check reloads.
    const second = v2Config([{ providerID: 'provider-zzz', id: 'model-zzz-longer-name', triggers: ['planning'] }]);
    await writeFile(baseFile, JSON.stringify(second));
    const changed = await store.refreshIfChanged();
    assert.equal(changed.changed, true);
    assert.equal(loadCalls, 3);
    assert.ok(changed.text.includes('provider-zzz/model-zzz-longer-name'));
  });
});

test('missing override is negative-cached until its directory changes', async () => {
  await withTempDir(async (dir) => {
    const baseFile = join(dir, 'base.json');
    const overrideFile = join(dir, 'override.json');
    await writeFile(baseFile, JSON.stringify(v2Config([
      { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
    ])));

    const statCounts = new Map();
    const statSpy = async (path) => {
      statCounts.set(path, (statCounts.get(path) ?? 0) + 1);
      return stat(path);
    };
    const store = createContextStore({
      file: baseFile,
      overrideFile,
    }, { stat: statSpy });

    await store.refreshIfChanged();
    assert.equal(statCounts.get(overrideFile), 1);
    assert.ok(store.getText().includes('provider-a/model-a'));

    const second = await store.refreshIfChanged();
    assert.equal(second.changed, false);
    assert.equal(statCounts.get(overrideFile), 1, 'ENOENT override path is not restatted while dir mtime is unchanged');

    // Creating the override changes the directory mtime, invalidating the cache.
    await new Promise((resolve) => setTimeout(resolve, 15));
    await writeFile(overrideFile, JSON.stringify(v2Config([
      { providerID: 'provider-override', id: 'override-model', triggers: ['architecture'] },
    ])));
    const third = await store.refreshIfChanged();
    assert.equal(third.changed, true);
    assert.ok(third.text.includes('provider-override/override-model'));
    assert.equal(statCounts.get(overrideFile), 2);
  });
});

test('config errors keep the last good text and record diagnostics', async () => {
  await withTempDir(async (dir) => {
    const baseFile = join(dir, 'base.json');
    const first = v2Config([{ providerID: 'provider-a', id: 'model-a', triggers: ['tests'] }]);
    await writeFile(baseFile, JSON.stringify(first));

    const recorded = [];
    const diagnostics = { record: (entry) => recorded.push(entry) };
    const store = createContextStore({
      file: baseFile,
      overrideFile: join(dir, 'missing-override.json'),
      diagnostics,
    });
    await store.refreshIfChanged();
    const goodText = store.getText();
    assert.ok(goodText.includes('provider-a/model-a'));

    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(baseFile, '{ invalid json');
    const broken = await store.refreshIfChanged();
    assert.equal(broken.changed, true);
    assert.equal(broken.text, goodText, 'last good text must be kept on config error');
    assert.equal(store.getText(), goodText);
    assert.ok(store.getDiagnostics().some((message) => /invalid JSON/.test(message)));
    assert.ok(recorded.some((entry) => entry.code === 'config-error'));

    // Fixing the file restores the new text.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = v2Config([{ providerID: 'provider-b', id: 'model-b', triggers: ['planning'] }]);
    await writeFile(baseFile, JSON.stringify(second));
    const fixed = await store.refreshIfChanged();
    assert.equal(fixed.changed, true);
    assert.ok(fixed.text.includes('provider-b/model-b'));
    assert.deepEqual(store.getDiagnostics(), []);
  });
});

test('forced refresh during an inflight non-forced check still re-parses', async () => {
  await withTempDir(async (dir) => {
    const baseFile = join(dir, 'base.json');
    await writeFile(baseFile, JSON.stringify(v2Config([
      { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
    ])));

    let loadCalls = 0;
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const store = createContextStore({
      file: baseFile,
      overrideFile: join(dir, 'missing-override.json'),
    }, {
      loadConfig: async (options) => {
        loadCalls += 1;
        if (loadCalls === 1) await firstGate;
        return loadConfig(options);
      },
    });

    const first = store.refreshIfChanged();
    while (loadCalls === 0) await new Promise((resolve) => setImmediate(resolve));
    const forced = store.refreshIfChanged({ force: true });
    releaseFirst();
    const [firstResult, forcedResult] = await Promise.all([first, forced]);
    assert.equal(firstResult.changed, true);
    assert.equal(forcedResult.changed, true);
    assert.equal(loadCalls, 2, 'forced request must run its own parse after the inflight check');
  });
});
