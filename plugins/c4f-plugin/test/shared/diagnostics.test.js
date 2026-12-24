import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnostics } from '../../src/shared/diagnostics.js';

test('diagnostics record, list filter, snapshot, clear and cap', () => {
  let tick = 0;
  const diagnostics = createDiagnostics({ now: () => ++tick, limit: 2 });
  const first = diagnostics.record({ module: 'a', phase: 'run', code: 'x', message: 'one' });
  assert.deepEqual(first, { module: 'a', phase: 'run', code: 'x', message: 'one', at: 1 });
  diagnostics.record({ module: 'b', phase: 'cleanup', code: 'y', message: 'two' });
  diagnostics.record({ module: 'a', phase: 'cleanup', code: 'z', message: 'three' });

  assert.equal(diagnostics.list().length, 2, 'oldest entry capped');
  assert.equal(diagnostics.list({ module: 'a' }).length, 1);
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.count, 2);
  assert.equal(snapshot.total, 2);
  assert.deepEqual(snapshot.byModule, { a: 1, b: 1 });
  diagnostics.clear();
  assert.equal(diagnostics.list().length, 0);
});

test('diagnostics defaults malformed entries and never throws', () => {
  const diagnostics = createDiagnostics();
  const entry = diagnostics.record({});
  assert.equal(entry.module, 'plugin');
  assert.equal(entry.phase, 'unknown');
  assert.equal(entry.code, 'error');
  const fromError = diagnostics.record(new Error('boom'));
  assert.equal(fromError.message, 'boom');
});
