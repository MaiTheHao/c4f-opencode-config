import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateConfig,
  normalizeProviderID,
  normalizeModelID,
} from '../../src/config/schema.js';
import { loadConfig } from '../../src/config/loader.js';

const recommendation = (providerID, id, extra = {}) => ({
  providerID,
  id,
  triggers: ['tests'],
  ...extra,
});

const v2Config = (recommendations) => ({
  schemaVersion: 2,
  recommendations,
});

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'model-insights-config-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('validatesCompleteRecommendations', () => {
  const config = validateConfig(v2Config([
    recommendation(' Provider-A ', ' DeepSeek-V4.1-Flash ', {
      variant: 'high',
      costTier: 2,
      triggers: [' root-cause-analysis ', 'architecture'],
    }),
    recommendation('provider-b', 'model-x', { triggers: ['for-all'] }),
  ]));

  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.recommendations), true);
  assert.equal(config.schemaVersion, 2);
  assert.deepEqual(config.recommendations, [
    {
      providerID: 'Provider-A',
      id: 'DeepSeek-V4.1-Flash',
      variant: 'high',
      costTier: 2,
      triggers: ['root-cause-analysis', 'architecture'],
    },
    {
      providerID: 'provider-b',
      id: 'model-x',
      variant: null,
      costTier: null,
      triggers: ['for-all'],
    },
  ]);
  assert.equal(Object.isFrozen(config.recommendations[0]), true);
  assert.equal(Object.isFrozen(config.recommendations[0].triggers), true);
  assert.equal(Object.isFrozen(config.recommendations[1]), true);
  assert.equal(Object.isFrozen(config.recommendations[1].triggers), true);

  const empty = validateConfig(v2Config([]));
  assert.equal(Object.isFrozen(empty), true);
  assert.equal(Object.isFrozen(empty.recommendations), true);
  assert.deepEqual(empty, { schemaVersion: 2, recommendations: [] });

  assert.equal(normalizeProviderID(' Provider-A '), 'Provider-A');
  assert.equal(normalizeProviderID(42), '');
  assert.equal(normalizeModelID(' DeepSeek-V4.1-Flash#high '), 'DeepSeek-V4.1-Flash');
  assert.equal(normalizeModelID(42), '');
});

test('rejectsInvalidShapeAndOverflow', () => {
  for (const parsed of [null, [], 'config', 2]) {
    assert.throws(() => validateConfig(parsed), /expected a JSON object/);
  }
  assert.throws(
    () => validateConfig({ ...v2Config([]), extra: true }),
    /unknown property/,
  );
  assert.throws(() => validateConfig({ recommendations: [] }), /schemaVersion.*must be 2/);
  assert.throws(() => validateConfig({ schemaVersion: 3, recommendations: [] }), /must be 2/);
  assert.throws(() => validateConfig({ schemaVersion: 1.5, recommendations: [] }), /must be 2/);
  assert.throws(() => validateConfig({ schemaVersion: '2', recommendations: [] }), /must be 2/);
  assert.throws(() => validateConfig({ schemaVersion: 2 }), /recommendations.*array/);
  assert.throws(() => validateConfig({ schemaVersion: 2, recommendations: {} }), /array/);
  assert.throws(
    () => validateConfig(v2Config(Array.from({ length: 21 }, (_, index) => (
      recommendation('provider', `model-${index}`)
    )))),
    /at most 20/,
  );

  assert.throws(() => validateConfig(v2Config([null])), /must be an object/);
  assert.throws(
    () => validateConfig(v2Config([{ ...recommendation('p', 'm'), unexpected: true }])),
    /unknown property/,
  );

  const missingProvider = {
    id: 'model',
    triggers: ['tests'],
  };
  assert.throws(() => validateConfig(v2Config([missingProvider])), /providerID is required/);
  const missingId = {
    providerID: 'provider',
    triggers: ['tests'],
  };
  assert.throws(() => validateConfig(v2Config([missingId])), /id is required/);

  const badSelectors = [
    '',
    '   ',
    'bad id',
    'bad\tid',
    'bad\nid',
    'bad#id',
    'bad/id',
    'bad\u0007id',
    5,
    null,
  ];
  for (const badProviderID of badSelectors) {
    assert.throws(
      () => validateConfig(v2Config([recommendation(badProviderID, 'model')])),
      /providerID/,
    );
  }
  for (const badId of badSelectors) {
    assert.throws(
      () => validateConfig(v2Config([recommendation('provider', badId)])),
      /id/,
    );
  }
  assert.throws(
    () => validateConfig(v2Config([recommendation('p'.repeat(129), 'model')])),
    /providerID.*128/,
  );
  assert.throws(
    () => validateConfig(v2Config([recommendation('provider', 'm'.repeat(257))])),
    /id.*256/,
  );

  for (const badVariant of ['', '   ', 'high tier', 'high#v', 'high/v', 'high\nv', 'v'.repeat(65), null, 2]) {
    assert.throws(
      () => validateConfig(v2Config([recommendation('provider', 'model', { variant: badVariant })])),
      /variant/,
    );
  }

  for (const badCostTier of [0, -1, 1.5, '2', null]) {
    assert.throws(
      () => validateConfig(v2Config([recommendation('provider', 'model', { costTier: badCostTier })])),
      /costTier.*positive integer/,
    );
  }

  for (const badTriggers of [
    undefined,
    [],
    'tests',
    [''],
    ['   '],
    5,
    ['valid', 2],
    ['ARCHITECTURE'],
    ['has space'],
    ['security/review'],
    ['a,b'],
    ['tests', 'tests'],
    ['tests', ' tests '],
    Array.from({ length: 17 }, (_, index) => `tag-${index}`),
  ]) {
    const entry = { providerID: 'provider', id: 'model' };
    if (badTriggers !== undefined) entry.triggers = badTriggers;
    assert.throws(
      () => validateConfig(v2Config([entry])),
      /triggers/,
    );
  }
});

test('rejectsDuplicateSelector', () => {
  assert.throws(
    () => validateConfig(v2Config([
      recommendation('provider', 'model'),
      recommendation('provider', 'model'),
    ])),
    /duplicates selector/,
  );
  assert.throws(
    () => validateConfig(v2Config([
      recommendation('provider', 'model', { variant: 'high' }),
      recommendation('provider', 'model', { variant: 'high', triggers: ['planning'] }),
    ])),
    /duplicates selector/,
  );

  const config = validateConfig(v2Config([
    recommendation('provider', 'model'),
    recommendation('provider', 'model', { variant: 'high' }),
    recommendation('provider', 'model', { variant: 'low' }),
    recommendation('other-provider', 'model'),
  ]));
  assert.deepEqual(
    config.recommendations.map((entry) => [entry.providerID, entry.id, entry.variant]),
    [
      ['provider', 'model', null],
      ['provider', 'model', 'high'],
      ['provider', 'model', 'low'],
      ['other-provider', 'model', null],
    ],
  );
});

test('overrideReplacesAndFallsBack', async () => {
  await withTempDir(async (dir) => {
    const baseFile = join(dir, 'base.json');
    const overrideFile = join(dir, 'override.json');
    const missingOverride = join(dir, 'missing-override.json');
    await writeFile(baseFile, JSON.stringify(v2Config([
      recommendation('provider-a', 'base-model', { costTier: 1, triggers: ['tests'] }),
    ])));

    await writeFile(overrideFile, JSON.stringify(v2Config([
      recommendation('provider-b', 'override-model', { variant: 'high', costTier: 4, triggers: ['planning'] }),
    ])));

    const replaced = await loadConfig({ file: baseFile, overrideFile });
    assert.equal(replaced.source, 'override');
    assert.equal(replaced.error, null);
    assert.equal(replaced.overrideError, null);
    assert.equal(replaced.warning, null);
    assert.deepEqual(replaced.config.recommendations, [
      {
        providerID: 'provider-b',
        id: 'override-model',
        variant: 'high',
        costTier: 4,
        triggers: ['planning'],
      },
    ]);

    const absentOverride = await loadConfig({ file: baseFile, overrideFile: missingOverride });
    assert.equal(absentOverride.source, 'custom');
    assert.equal(absentOverride.error, null);
    assert.equal(absentOverride.overrideError, null);
    assert.equal(absentOverride.warning, null);
    assert.deepEqual(absentOverride.config.recommendations.map((entry) => entry.id), ['base-model']);

    const customBaseOnly = await loadConfig({ file: baseFile });
    assert.equal(customBaseOnly.source, 'custom');
    assert.equal(customBaseOnly.error, null);
    assert.equal(customBaseOnly.overrideError, null);
    assert.equal(customBaseOnly.warning, null);
    assert.deepEqual(customBaseOnly.config.recommendations.map((entry) => entry.id), ['base-model']);

    await writeFile(overrideFile, JSON.stringify(v2Config([
      { id: 'invalid-missing-provider', triggers: ['tests'] },
    ])));
    const badOverride = await loadConfig({ file: baseFile, overrideFile });
    assert.equal(badOverride.source, 'custom');
    assert.equal(badOverride.error, null);
    assert.match(badOverride.overrideError, /providerID is required/);
    assert.equal(badOverride.warning, null);
    assert.deepEqual(badOverride.config.recommendations.map((entry) => entry.id), ['base-model']);

    await writeFile(overrideFile, '{ invalid json');
    const badOverrideJson = await loadConfig({ file: baseFile, overrideFile });
    assert.equal(badOverrideJson.source, 'custom');
    assert.equal(badOverrideJson.error, null);
    assert.match(badOverrideJson.overrideError, /invalid JSON/);
    assert.deepEqual(badOverrideJson.config.recommendations.map((entry) => entry.id), ['base-model']);

    const missingBase = await loadConfig({ file: join(dir, 'missing-base.json') });
    assert.equal(missingBase.source, 'none');
    assert.match(missingBase.error, /cannot read/);
    assert.equal(missingBase.overrideError, null);
    assert.equal(missingBase.warning, null);
    assert.equal(Object.isFrozen(missingBase.config), true);
    assert.equal(Object.isFrozen(missingBase.config.recommendations), true);
    assert.deepEqual(missingBase.config, { schemaVersion: 2, recommendations: [] });

    const invalidBaseFile = join(dir, 'invalid-base.json');
    await writeFile(invalidBaseFile, JSON.stringify({ schemaVersion: 2, recommendations: [{ id: 'x' }] }));
    const invalidBase = await loadConfig({ file: invalidBaseFile, overrideFile: missingOverride });
    assert.equal(invalidBase.source, 'none');
    assert.match(invalidBase.error, /providerID is required/);
    assert.equal(invalidBase.warning, null);
    assert.deepEqual(invalidBase.config, { schemaVersion: 2, recommendations: [] });
  });
});

test('mapsLegacyV1WithProviderAndSkipsMissing', async () => {
  const legacy = {
    schemaVersion: 1,
    models: [
      {
        id: ' deepseek-v4.1-flash ',
        providerID: ' opencode-go ',
        costTier: 2,
        triggers: ['architecture', ' tests '],
      },
      {
        id: 'missing-provider',
        triggers: ['planning'],
      },
      {
        id: 'empty-triggers',
        providerID: 'provider-b',
        triggers: [],
      },
      {
        id: ' Model-D#high ',
        providerID: 'provider-d',
        triggers: [' root-cause-analysis '],
      },
      {
        id: 'defaults',
        providerID: 'provider-e',
        triggers: ['for-all'],
      },
    ],
  };

  const mapped = validateConfig(legacy);
  assert.equal(Object.isFrozen(mapped), true);
  assert.equal(mapped.schemaVersion, 2);
  assert.deepEqual(mapped.recommendations, [
    {
      providerID: 'opencode-go',
      id: 'deepseek-v4.1-flash',
      variant: null,
      costTier: 2,
      triggers: ['architecture', 'tests'],
    },
    {
      providerID: 'provider-d',
      id: 'Model-D',
      variant: null,
      costTier: null,
      triggers: ['root-cause-analysis'],
    },
    {
      providerID: 'provider-e',
      id: 'defaults',
      variant: null,
      costTier: null,
      triggers: ['for-all'],
    },
  ]);
  assert.deepEqual(validateConfig({ schemaVersion: 1, models: [] }), {
    schemaVersion: 2,
    recommendations: [],
  });

  await withTempDir(async (dir) => {
    const legacyFile = join(dir, 'legacy.json');
    await writeFile(legacyFile, JSON.stringify(legacy));

    const fromBase = await loadConfig({ file: legacyFile });
    assert.equal(fromBase.source, 'custom');
    assert.equal(fromBase.error, null);
    assert.equal(fromBase.overrideError, null);
    assert.equal(fromBase.warning, 'skipped 2 unmappable legacy model(s)');
    assert.deepEqual(fromBase.config, mapped);

    const fromOverride = await loadConfig({ overrideFile: legacyFile });
    assert.equal(fromOverride.source, 'override');
    assert.equal(fromOverride.error, null);
    assert.equal(fromOverride.overrideError, null);
    assert.equal(fromOverride.warning, 'skipped 2 unmappable legacy model(s)');
    assert.deepEqual(fromOverride.config, mapped);

    const singleSkipFile = join(dir, 'legacy-single-skip.json');
    await writeFile(singleSkipFile, JSON.stringify({
      schemaVersion: 1,
      models: [{ id: 'no-provider', triggers: ['tests'] }],
    }));
    const singleSkip = await loadConfig({ file: singleSkipFile });
    assert.equal(singleSkip.error, null);
    assert.equal(singleSkip.warning, 'skipped 1 unmappable legacy model(s)');
    assert.deepEqual(singleSkip.config, { schemaVersion: 2, recommendations: [] });

    const noSkipFile = join(dir, 'legacy-no-skip.json');
    await writeFile(noSkipFile, JSON.stringify({
      schemaVersion: 1,
      models: [{ id: 'mapped', providerID: 'provider', triggers: ['tests'] }],
    }));
    const noSkip = await loadConfig({ file: noSkipFile });
    assert.equal(noSkip.error, null);
    assert.equal(noSkip.warning, null);
  });

  const invalidLegacyCases = [
    [{ schemaVersion: 1, models: [], extra: true }, /unknown property/],
    [{ schemaVersion: 1 }, /models.*array/],
    [{ schemaVersion: 1, models: [null] }, /must be an object/],
    [{ schemaVersion: 1, models: [{ id: 'x', triggers: ['tests'], extra: true }] }, /unknown property/],
    [{ schemaVersion: 1, models: [{ triggers: ['tests'] }] }, /id.*non-empty string/],
    [{ schemaVersion: 1, models: [{ id: 'x', providerID: '', triggers: ['tests'] }] }, /providerID/],
    [{ schemaVersion: 1, models: [{ id: 'x', providerID: 'p', triggers: ['ARCHITECTURE'] }] }, /lowercase hyphenated tag/],
    [{ schemaVersion: 1, models: [{ id: 'x', providerID: 'p', triggers: ['tests', 'tests'] }] }, /duplicate value/],
    [{ schemaVersion: 1, models: [{ id: 'x', providerID: 'p' }] }, /triggers.*array/],
    [{ schemaVersion: 1, models: [{ id: 'x', triggers: ['ARCHITECTURE'] }] }, /lowercase hyphenated tag/],
    [{ schemaVersion: 1, models: [
      { id: 'x', providerID: 'p', triggers: ['tests'] },
      { id: 'x', providerID: 'p', triggers: ['planning'] },
    ] }, /duplicates selector/],
    [{ schemaVersion: 1, models: Array.from({ length: 21 }, (_, index) => ({
      id: `model-${index}`,
      providerID: 'provider',
      triggers: ['tests'],
    })) }, /at most 20/],
  ];
  for (const [parsed, pattern] of invalidLegacyCases) {
    assert.throws(() => validateConfig(parsed), pattern);
  }
});

test('loadsShippedDefaultV2', async () => {
  const result = await loadConfig();
  assert.equal(result.source, 'default');
  assert.equal(result.error, null);
  assert.equal(result.overrideError, null);
  assert.equal(result.warning, null);
  assert.equal(Object.isFrozen(result.config), true);
  assert.equal(Object.isFrozen(result.config.recommendations), true);
  assert.equal(result.config.schemaVersion, 2);
  assert.deepEqual(result.config.recommendations, [
    {
      providerID: 'opencode-go',
      id: 'deepseek-v4.1-flash',
      variant: null,
      costTier: 1,
      triggers: ['for-all'],
    },
  ]);
  assert.equal(Object.isFrozen(result.config.recommendations[0]), true);
  assert.equal(Object.isFrozen(result.config.recommendations[0].triggers), true);

  const exampleUrl = new URL('../../model_insights.override.example.json', import.meta.url);
  const parsedExample = JSON.parse(await readFile(exampleUrl, 'utf8'));
  const exampleConfig = validateConfig(parsedExample);
  assert.equal(exampleConfig.schemaVersion, 2);
  assert.ok(exampleConfig.recommendations.length >= 2);
  assert.ok(exampleConfig.recommendations.every((entry) => (
    typeof entry.providerID === 'string'
    && entry.providerID.length > 0
    && typeof entry.id === 'string'
    && entry.id.length > 0
    && (entry.variant === null || typeof entry.variant === 'string')
    && (entry.costTier === null || Number.isInteger(entry.costTier))
    && Array.isArray(entry.triggers)
    && entry.triggers.length > 0
  )));
  assert.ok(exampleConfig.recommendations.some((entry) => (
    entry.variant !== null || entry.costTier !== null
  )));

  const loadedExample = await loadConfig({ file: exampleUrl });
  assert.equal(loadedExample.source, 'custom');
  assert.equal(loadedExample.error, null);
  assert.equal(loadedExample.overrideError, null);
  assert.equal(loadedExample.warning, null);
  assert.deepEqual(loadedExample.config, exampleConfig);
});
