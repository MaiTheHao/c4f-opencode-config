import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../../../src/modules/model-insights/config/schema.js';
import {
  CONTEXT_MARKER,
  renderRecommendations,
} from '../../../src/modules/model-insights/context/render.js';

const FOOTER = 'Use the first selector matching the task; else omit model. model_insights = live availability/pricing/variants only.';

test('renderCompactFormatOrderAndVariants', () => {
  const config = validateConfig({
    schemaVersion: 2,
    recommendations: [
      {
        providerID: 'provider-a',
        id: 'model-a',
        variant: 'high',
        costTier: 2,
        triggers: ['tests', 'architecture'],
      },
      {
        providerID: 'provider-b',
        id: 'model-b',
        triggers: ['for-all'],
      },
    ],
  });

  const output = renderRecommendations(config);
  const lines = output.split('\n');

  assert.deepEqual(lines, [
    CONTEXT_MARKER,
    'provider-a/model-a#high — tests, architecture (tier 2)',
    'provider-b/model-b — for-all',
    FOOTER,
    '</model_recommendations>',
  ]);
  assert.equal(CONTEXT_MARKER, '<model_recommendations advisory, priority order>');
  assert.equal(lines[0], CONTEXT_MARKER);
  assert.equal(lines[lines.length - 1], '</model_recommendations>');
  assert.equal(lines.filter((line) => line === FOOTER).length, 1);
});

test('renderEmptyAndCap', () => {
  assert.equal(renderRecommendations({ schemaVersion: 2, recommendations: [] }), '');
  assert.equal(renderRecommendations(validateConfig({ schemaVersion: 2, recommendations: [] })), '');
  assert.equal(renderRecommendations(null), '');

  // Small config whose entries all fit: no truncation suffix.
  const small = validateConfig({
    schemaVersion: 2,
    recommendations: [
      { providerID: 'p1', id: 'm1', triggers: ['tests'] },
      { providerID: 'p2', id: 'm2', triggers: ['for-all'] },
    ],
  });
  const smallOutput = renderRecommendations(small);
  assert.doesNotMatch(smallOutput, /recommendations omitted/);
  assert.ok(smallOutput.includes(FOOTER));

  // 20 long entries exceed the cap; each individual entry fits comfortably.
  const rawEntries = Array.from({ length: 20 }, (_, index) => ({
    providerID: `provider-${String(index).padStart(2, '0')}-${'p'.repeat(80)}`,
    id: `model-${String(index).padStart(2, '0')}-${'m'.repeat(140)}`,
    variant: `v${'x'.repeat(39)}`,
    costTier: (index % 5) + 1,
    triggers: ['for-all', `tag-${index}`],
  }));
  const longConfig = validateConfig({ schemaVersion: 2, recommendations: rawEntries });
  const expectedEntries = longConfig.recommendations.map((entry) => {
    const selector = `${entry.providerID}/${entry.id}#${entry.variant}`;
    return `${selector} — ${entry.triggers.join(', ')} (tier ${entry.costTier})`;
  });

  const capped = renderRecommendations(longConfig);
  assert.ok(capped.length <= 1200, `length ${capped.length} must be <= 1200`);
  assert.equal(capped.split('\n')[0], CONTEXT_MARKER);
  assert.equal(capped.split('\n').at(-1), '</model_recommendations>');
  assert.ok(capped.includes(FOOTER));

  const suffixMatch = capped.match(/^\((\d+) recommendations omitted\)$/m);
  assert.ok(suffixMatch, 'omission suffix line must be present');
  const lines = capped.split('\n');
  const omitted = Number(suffixMatch[1]);
  const keptEntries = lines.filter((line) => line.includes(' — '));
  assert.equal(keptEntries.length, rawEntries.length - omitted);
  assert.ok(keptEntries.length > 0, 'some leading entries must be preserved');

  // Every emitted entry line is a complete line from the input, in order.
  for (let i = 0; i < keptEntries.length; i += 1) {
    assert.equal(keptEntries[i], expectedEntries[i]);
  }
  assert.ok(omitted > 0);

  // Suffix sits after kept entries and before footer/closing.
  const suffixIndex = lines.findIndex((line) => suffixMatch[0] === line);
  const footerIndex = lines.indexOf(FOOTER);
  assert.ok(suffixIndex > 1);
  assert.equal(suffixIndex, footerIndex - 1);
});
