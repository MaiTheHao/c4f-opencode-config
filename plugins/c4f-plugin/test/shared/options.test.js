import test from 'node:test';
import assert from 'node:assert/strict';
import { isEnabled, positiveFinite, resolveEnv } from '../../src/shared/options.js';

test('isEnabled truth table: falsey env and input spellings', () => {
  for (const value of ['0', 'false', 'FALSE', 'off', 'Off', 'no', 'NO', ' false ']) {
    assert.equal(isEnabled({}, 'C4F_X', { C4F_X: value }), false, `env ${value}`);
    assert.equal(isEnabled({ enabled: value }, 'C4F_X', {}), false, `input ${value}`);
  }
  for (const value of ['1', 'true', 'on', 'yes', '', undefined]) {
    assert.equal(isEnabled({}, 'C4F_X', { C4F_X: value }), true, `env ${String(value)}`);
    assert.equal(isEnabled({ enabled: value }, 'C4F_X', {}), true, `input ${String(value)}`);
  }
  assert.equal(isEnabled({ enabled: false }, 'C4F_X', {}), false);
  assert.equal(isEnabled({ enabled: 0 }, 'C4F_X', {}), false);
  assert.equal(isEnabled({ enabled: true }, 'C4F_X', { C4F_X: '0' }), false, 'env disable wins');
  assert.equal(isEnabled({}, undefined, {}), true);
  assert.equal(isEnabled(undefined, 'C4F_X', {}), true);
});

test('resolveEnv and positiveFinite preserve existing behavior', () => {
  const custom = { A: '1' };
  assert.equal(resolveEnv({ env: custom }), custom);
  assert.equal(resolveEnv({}), process.env);
  assert.equal(positiveFinite(5, 10), 5);
  assert.equal(positiveFinite(0, 10), 10);
  assert.equal(positiveFinite(-1, 10), 10);
  assert.equal(positiveFinite(Number.NaN, 10), 10);
  assert.equal(positiveFinite('5', 10), 10);
});
