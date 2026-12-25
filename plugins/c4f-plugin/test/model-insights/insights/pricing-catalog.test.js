import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCost } from '../../../src/modules/model-insights/insights/pricing.js';
import { filterCatalog, resolveModel } from '../../../src/modules/model-insights/insights/catalog.js';

const freeCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
const paidCost = [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }];

test('classifies pricing without string coercion', () => {
  assert.equal(classifyCost(freeCost), 'FREE');
  assert.equal(classifyCost(paidCost), 'PAID');
  assert.equal(classifyCost([{ input: '0', output: 0, cache: { read: 0, write: 0 } }]), 'UNPRICED');
  assert.equal(classifyCost([]), 'UNPRICED');
});

test('catalogScopeAndResolve', () => {
  const models = [
    { id: 'shared', providerID: 'provider-b', classification: 'FREE' },
    { id: 'model-b', providerID: 'provider-b', classification: 'PAID' },
    { id: 'model-c', providerID: 'provider-a', classification: 'PAID' },
    { id: 'model-a', providerID: 'provider-a', classification: 'FREE' },
    { id: 'shared', providerID: 'provider-a', classification: 'FREE' },
  ];

  assert.deepEqual(
    filterCatalog(models).map((model) => `${model.providerID}/${model.id}`),
    [
      'provider-a/model-a',
      'provider-a/model-c',
      'provider-a/shared',
      'provider-b/model-b',
      'provider-b/shared',
    ],
  );
  assert.deepEqual(
    filterCatalog(models, { scope: 'all' }).map((model) => `${model.providerID}/${model.id}`),
    [
      'provider-a/model-a',
      'provider-a/model-c',
      'provider-a/shared',
      'provider-b/model-b',
      'provider-b/shared',
    ],
  );
  assert.deepEqual(
    filterCatalog(models, { scope: 'free' }).map((model) => `${model.providerID}/${model.id}`),
    ['provider-a/model-a', 'provider-a/shared', 'provider-b/shared'],
  );
  assert.throws(
    () => filterCatalog(models, { scope: 'paid' }),
    (error) => {
      assert.match(error.message, /unknown scope/);
      assert.match(error.message, /all/);
      assert.match(error.message, /free/);
      return true;
    },
  );

  const exact = resolveModel(models, 'provider-b/model-b');
  assert.equal(exact.error, null);
  assert.equal(exact.ambiguous, false);
  assert.deepEqual(exact.matches.map((model) => `${model.providerID}/${model.id}`), ['provider-b/model-b']);

  const withVariant = resolveModel(models, 'provider-b/model-b#high');
  assert.equal(withVariant.error, null);
  assert.deepEqual(withVariant.matches, exact.matches);

  const uniqueBare = resolveModel(models, 'model-a#low');
  assert.equal(uniqueBare.error, null);
  assert.equal(uniqueBare.ambiguous, false);
  assert.deepEqual(uniqueBare.matches.map((model) => model.id), ['model-a']);

  const absent = resolveModel(models, 'missing-model');
  assert.equal(absent.error, null);
  assert.equal(absent.ambiguous, false);
  assert.deepEqual(absent.matches, []);

  const ambiguous = resolveModel(models, 'shared');
  assert.equal(ambiguous.error, null);
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.matches.length, 2);

  const ambiguousWithVariant = resolveModel(models, 'shared#high');
  assert.equal(ambiguousWithVariant.error, null);
  assert.equal(ambiguousWithVariant.ambiguous, true);
  assert.equal(ambiguousWithVariant.matches.length, 2);

  const qualified = resolveModel(models, 'provider-a/shared');
  assert.equal(qualified.error, null);
  assert.equal(qualified.ambiguous, false);
  assert.deepEqual(qualified.matches.map((model) => model.providerID), ['provider-a']);

  const caseMismatch = resolveModel(models, 'Provider-B/model-b');
  assert.equal(caseMismatch.error, null);
  assert.deepEqual(caseMismatch.matches, []);

  const empty = resolveModel(models, '   ');
  assert.equal(empty.error, 'model is required');
  assert.deepEqual(empty.matches, []);
  const invalid = resolveModel(models, '#high');
  assert.equal(invalid.error, 'model ID is invalid');
  const nonString = resolveModel(models, 42);
  assert.equal(nonString.error, 'model is required');
});
