import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig } from '../../src/config/schema.js';
import { renderRecommendations } from '../../src/context/render.js';
import { createContextStore } from '../../src/context/store.js';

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

    await store.refresh();
    assert.equal(store.getText(), renderRecommendations(validateConfig(firstRaw)));
    assert.deepEqual(store.getDiagnostics(), []);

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
      legacyStore.start(60000);
      legacyStore.start(60000);
      legacyStore.stop();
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
