import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTEXT_MARKER } from '../../src/context/render.js';
import { registerModelContext } from '../../src/context/hook.js';

function captureHook(registrationFactory) {
  let callback;
  let hookName;
  const ctx = {
    session: {
      hook(name, fn) {
        hookName = name;
        callback = fn;
        return registrationFactory();
      },
    },
  };
  return {
    ctx,
    get callback() { return callback; },
    get hookName() { return hookName; },
  };
}

test('hookAppendsOnceAndSwallows', async () => {
  const text = `${CONTEXT_MARKER}\nprovider-a/model-a — tests\n</model_recommendations>`;
  let callback;
  const handle = await registerModelContext({
    session: {
      hook(name, fn) {
        assert.equal(name, 'context');
        callback = fn;
        return Promise.resolve({ dispose: async () => {} });
      },
    },
  }, { getText: () => text });
  assert.equal(typeof callback, 'function');
  assert.equal(typeof handle.dispose, 'function');

  const event = { system: [] };
  callback(event);
  assert.deepEqual(event.system, [{ type: 'text', text }]);

  // Second invocation on the same event (already contains marker) adds nothing.
  callback(event);
  assert.equal(event.system.length, 1);

  // Existing system part containing the marker suppresses injection.
  const existingEvent = {
    system: [{ type: 'text', text: `${CONTEXT_MARKER}\nother` }],
  };
  callback(existingEvent);
  assert.equal(existingEvent.system.length, 1);

  // Empty text adds nothing.
  const empty = captureHook(() => Promise.resolve({ dispose: async () => {} }));
  const emptyHandle = await registerModelContext(empty.ctx, { getText: () => '' });
  const emptyEvent = { system: [] };
  empty.callback(emptyEvent);
  assert.deepEqual(emptyEvent.system, []);
  await emptyHandle.dispose();

  // Throwing getText is swallowed; malformed events are ignored.
  const throwing = captureHook(() => Promise.resolve({ dispose: async () => {} }));
  const throwingHandle = await registerModelContext(throwing.ctx, {
    getText: () => { throw new Error('boom'); },
  });
  const untouchedEvent = { system: [] };
  assert.doesNotThrow(() => throwing.callback(untouchedEvent));
  assert.deepEqual(untouchedEvent.system, []);
  assert.doesNotThrow(() => throwing.callback(null));
  assert.doesNotThrow(() => throwing.callback({}));
  assert.doesNotThrow(() => throwing.callback({ system: 'not-an-array' }));
  await throwingHandle.dispose();

  await handle.dispose();
});

test('hookUnavailableReturnsNoop', async () => {
  const missingCtxs = [
    undefined,
    {},
    { session: {} },
    { session: { hook: 'not-a-function' } },
    { session: { hook: () => { throw new Error('sync registration failure'); } } },
    { session: { hook: () => Promise.reject(new Error('async registration failure')) } },
  ];

  for (const ctx of missingCtxs) {
    const handle = await registerModelContext(ctx, { getText: () => 'text' });
    assert.equal(typeof handle.dispose, 'function');
    assert.equal(await handle.dispose(), undefined);
  }

  // Normal disposal awaits resolution and calls underlying Registration.dispose.
  let disposed = 0;
  const normal = captureHook(() => Promise.resolve({
    dispose: async () => { disposed += 1; },
  }));
  const normalHandle = await registerModelContext(normal.ctx, { getText: () => 'text' });
  await normalHandle.dispose();
  assert.equal(disposed, 1);

  // Throwing underlying dispose is swallowed.
  const throwingDispose = captureHook(() => Promise.resolve({
    dispose: async () => { throw new Error('cleanup failed'); },
  }));
  const throwingHandle = await registerModelContext(throwingDispose.ctx, { getText: () => 'text' });
  assert.equal(await throwingHandle.dispose(), undefined);

  // Registration resolving to something without dispose is safe.
  const noDispose = captureHook(() => Promise.resolve(undefined));
  const noDisposeHandle = await registerModelContext(noDispose.ctx, { getText: () => 'text' });
  assert.equal(await noDisposeHandle.dispose(), undefined);
});
