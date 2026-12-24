import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoundedLru, isBoundedLru } from '../../src/shared/lru.js';

test('bounded LRU evicts least-recently-used and get touches recency', () => {
  const lru = createBoundedLru({ max: 3 });
  assert.equal(isBoundedLru(lru), true);
  lru.set('a', 1);
  lru.set('b', 2);
  lru.set('c', 3);
  assert.equal(lru.get('a'), 1); // touch a; b becomes LRU
  lru.set('d', 4); // evicts b
  assert.equal(lru.has('b'), false);
  assert.equal(lru.has('a'), true);
  assert.equal(lru.has('c'), true);
  assert.equal(lru.has('d'), true);
  assert.equal(lru.size, 3);
  assert.deepEqual(lru.keys(), ['c', 'a', 'd']);
  assert.equal(lru.delete('c'), true);
  assert.equal(lru.size, 2);
  lru.clear();
  assert.equal(lru.size, 0);
});

test('bounded LRU honours TTL without touching on get extending expiry', () => {
  let now = 1000;
  const lru = createBoundedLru({ max: 10, ttlMs: 100, now: () => now });
  lru.set('a', 'value');
  now = 1050;
  assert.equal(lru.get('a'), 'value');
  now = 1100;
  assert.equal(lru.get('a'), undefined, 'expired at original deadline');
  assert.equal(lru.has('a'), false);
  assert.equal(lru.size, 0);
});

test('bounded LRU has() does not touch recency', () => {
  const lru = createBoundedLru({ max: 2 });
  lru.set('a', 1);
  lru.set('b', 2);
  assert.equal(lru.has('a'), true);
  lru.set('c', 3); // a should still be evicted
  assert.equal(lru.has('a'), false);
  assert.equal(lru.has('b'), true);
  assert.equal(lru.has('c'), true);
});
