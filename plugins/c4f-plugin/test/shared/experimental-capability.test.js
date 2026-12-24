import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCapability,
  createLivenessTracker,
  guardedCall,
  isArrayOf,
  probeEntryApi,
  registerExperimentalHook,
  withTimeout,
} from '../../src/shared/experimental-capability.js';

function hookSetup(registrationImpl) {
  const hooks = [];
  const ctx = {
    session: {
      hook(name, callback) {
        hooks.push({ name, callback, receiver: this });
        return typeof registrationImpl === 'function'
          ? registrationImpl.call(this, name, callback)
          : registrationImpl;
      },
    },
  };
  return { ctx, hooks };
}

test('createCapability: unknown -> available, name introspection', () => {
  const capability = createCapability('experimental.step');
  assert.equal(capability.state(), 'unknown');
  assert.equal(capability.reason(), undefined);
  assert.equal(capability.name, 'experimental.step');

  assert.equal(capability.markAvailable(), 'available');
  assert.equal(capability.state(), 'available');
  assert.equal(capability.markAvailable(), 'available');
});

test('createCapability: unsupported is sticky and keeps first reason', () => {
  const capability = createCapability('experimental.step');
  capability.markUnsupported('missing');
  assert.equal(capability.state(), 'unsupported');
  assert.equal(capability.reason(), 'missing');

  capability.markUnsupported('later');
  assert.equal(capability.reason(), 'missing');

  capability.markAvailable();
  assert.equal(capability.state(), 'unsupported');
  assert.equal(capability.reason(), 'missing');
});

test('createCapability: exposes contract shape', () => {
  const capability = createCapability('x');
  assert.deepEqual(
    Object.keys(capability).sort(),
    ['markAvailable', 'markUnsupported', 'reason', 'state'],
  );
});

test('createLivenessTracker: per-session isolation', () => {
  const tracker = createLivenessTracker();
  assert.equal(tracker.seenAny(), false);
  assert.equal(tracker.seen(), false);
  assert.equal(tracker.seen('s1'), false);

  tracker.observe('s1');
  assert.equal(tracker.seenAny(), true);
  assert.equal(tracker.seen(), true);
  assert.equal(tracker.seen('s1'), true);
  assert.equal(tracker.seen('s2'), false);
});

test('createLivenessTracker: sessionless observation is global only', () => {
  const tracker = createLivenessTracker();
  tracker.observe(undefined);
  assert.equal(tracker.seenAny(), true);
  assert.equal(tracker.seen(), true);
  assert.equal(tracker.seen('s1'), false);

  tracker.observe('');
  assert.equal(tracker.seen(''), false);
  assert.equal(tracker.seenAny(), true);
});

test('createLivenessTracker: clear per session and globally', () => {
  const tracker = createLivenessTracker();
  tracker.observe('s1');
  tracker.observe('s2');

  tracker.clear('s1');
  assert.equal(tracker.seen('s1'), false);
  assert.equal(tracker.seen('s2'), true);
  assert.equal(tracker.seenAny(), true);

  tracker.clear();
  assert.equal(tracker.seen('s2'), false);
  assert.equal(tracker.seenAny(), false);
});

test('createLivenessTracker: bounded LRU caps retained sessions', () => {
  const tracker = createLivenessTracker({ maxSessions: 2 });
  assert.equal(tracker.maxSessions, 2);
  tracker.observe('s1');
  tracker.observe('s2');
  tracker.observe('s3');
  assert.equal(tracker.size, 2);
  assert.equal(tracker.seen('s1'), false, 'oldest session evicted');
  assert.equal(tracker.seen('s2'), true);
  assert.equal(tracker.seen('s3'), true);
  assert.equal(tracker.seenAny(), true);
});

test('createLivenessTracker: default cap is 2000', () => {
  const tracker = createLivenessTracker();
  assert.equal(tracker.maxSessions, 2000);
});

test('probeEntryApi: missing container or entry returns undefined', () => {
  assert.equal(probeEntryApi(undefined), undefined);
  assert.equal(probeEntryApi(null), undefined);
  assert.equal(probeEntryApi({}), undefined);
  assert.equal(probeEntryApi({ session: {} }), undefined);
  assert.equal(probeEntryApi({ session: { instructions: {} } }), undefined);
  assert.equal(probeEntryApi({ session: { instructions: { entry: null } } }), undefined);
});

test('probeEntryApi: requires put and remove functions', () => {
  const make = (entry) => ({ session: { instructions: { entry } } });
  assert.equal(probeEntryApi(make({ put: () => {} })), undefined);
  assert.equal(probeEntryApi(make({ remove: () => {} })), undefined);
  assert.equal(probeEntryApi(make({ put: 'nope', remove: () => {} })), undefined);
  assert.equal(probeEntryApi(make({ put: () => {}, remove: 42 })), undefined);
});

test('probeEntryApi: returns entry when put/remove exist; list optional', () => {
  const entry = { put() {}, remove() {} };
  const result = probeEntryApi({ session: { instructions: { entry } } });
  assert.equal(result, entry);
  assert.equal(typeof result.put, 'function');
  assert.equal(typeof result.remove, 'function');
  assert.equal(result.list, undefined);

  const entryWithList = { put() {}, remove() {}, list() { return []; } };
  const resultWithList = probeEntryApi({ session: { instructions: { entry: entryWithList } } });
  assert.equal(resultWithList, entryWithList);
  assert.equal(typeof resultWithList.list, 'function');
});

test('probeEntryApi: throwing getter is swallowed', () => {
  const ctx = {
    get session() {
      throw new Error('boom');
    },
  };
  assert.equal(probeEntryApi(ctx), undefined);
});

test('guardedCall: sync success returns value and marks available', () => {
  const capability = createCapability('entry.put');
  const result = guardedCall(capability, (a, b) => a + b, 2, 3);
  assert.equal(result, 5);
  assert.equal(capability.state(), 'available');
});

test('guardedCall: sync throw latches and never invokes again', () => {
  const capability = createCapability('entry.put');
  let calls = 0;
  const result = guardedCall(capability, () => {
    calls += 1;
    throw new Error('removed');
  });
  assert.equal(result, undefined);
  assert.equal(calls, 1);
  assert.equal(capability.state(), 'unsupported');
  assert.equal(capability.reason(), 'call-threw');

  let secondCalls = 0;
  const second = guardedCall(capability, () => {
    secondCalls += 1;
    return 'ok';
  });
  assert.equal(second, undefined);
  assert.equal(secondCalls, 0);
});

test('guardedCall: async resolve returns value and marks available', async () => {
  const capability = createCapability('entry.list');
  const promise = guardedCall(capability, async () => ['a']);
  assert.equal(typeof promise.then, 'function');
  assert.deepEqual(await promise, ['a']);
  assert.equal(capability.state(), 'available');
});

test('guardedCall: async rejection resolves undefined and latches', async () => {
  const capability = createCapability('entry.remove');
  let calls = 0;
  const outcome = await guardedCall(capability, async () => {
    calls += 1;
    throw new Error('gone');
  });
  assert.equal(outcome, undefined);
  assert.equal(calls, 1);
  assert.equal(capability.state(), 'unsupported');
  assert.equal(capability.reason(), 'call-rejected');

  let secondCalls = 0;
  const second = await guardedCall(capability, async () => {
    secondCalls += 1;
    return 'ok';
  });
  assert.equal(second, undefined);
  assert.equal(secondCalls, 0);
});

test('guardedCall: non-function fn and pre-unsupported capability do not call', () => {
  const capability = createCapability('x');
  assert.equal(guardedCall(capability, null), undefined);
  assert.equal(capability.state(), 'unsupported');

  const unsupported = createCapability('y');
  unsupported.markUnsupported('already');
  let calls = 0;
  assert.equal(guardedCall(unsupported, () => { calls += 1; }), undefined);
  assert.equal(calls, 0);

  assert.equal(guardedCall(null, () => {}), undefined);
});

test('guardedCall: throwing then getter is handled safely', () => {
  const capability = createCapability('x');
  const result = guardedCall(capability, () => ({
    get then() {
      throw new Error('bad thenable');
    },
  }));
  assert.equal(result, undefined);
  assert.equal(capability.state(), 'unsupported');
});

test('isArrayOf: validates array and predicate', () => {
  assert.equal(isArrayOf(undefined, Boolean), false);
  assert.equal(isArrayOf({}, Boolean), false);
  assert.equal(isArrayOf([], Boolean), true);
  assert.equal(isArrayOf(['a', 'b'], (v) => typeof v === 'string'), true);
  assert.equal(isArrayOf(['a', 2], (v) => typeof v === 'string'), false);
});

test('isArrayOf: predicate errors, non-function predicate, and holes fail', () => {
  assert.equal(isArrayOf([1], null), false);
  assert.equal(isArrayOf([1], () => { throw new Error('boom'); }), false);
  const sparse = new Array(2);
  assert.equal(isArrayOf(sparse, (v) => typeof v === 'string'), false);
  assert.equal(isArrayOf([1, 2], (v) => v > 0), true);
});

test('registerExperimentalHook: missing container/hook is unsupported', async () => {
  const cases = [
    undefined,
    {},
    { session: {} },
    { session: { hook: 'not-a-function' } },
  ];
  for (const ctx of cases) {
    let called = false;
    const result = registerExperimentalHook(ctx, 'experimental.step', () => { called = true; });
    assert.equal(result.registered, false);
    assert.equal(result.capability.state(), 'unsupported');
    assert.equal(result.capability.reason(), 'hook-unavailable');
    assert.equal(result.alive(), false);
    await result.settled;
    await result.dispose();
    assert.equal(called, false);
  }
});

test('registerExperimentalHook: non-function callback is unsupported', () => {
  const { ctx, hooks } = hookSetup();
  const result = registerExperimentalHook(ctx, 'experimental.step', null);
  assert.equal(hooks.length, 0);
  assert.equal(result.registered, false);
  assert.equal(result.capability.state(), 'unsupported');
  assert.equal(result.capability.reason(), 'callback-not-function');
  assert.equal(result.alive(), false);
});

test('registerExperimentalHook: synchronous registration throw is unsupported', async () => {
  const ctx = {
    session: {
      hook() {
        throw new Error('sync boom');
      },
    },
  };
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {});
  assert.equal(result.registered, false);
  assert.equal(result.capability.state(), 'unsupported');
  assert.equal(result.capability.reason(), 'registration-threw');
  assert.equal(result.alive(), false);
  await result.settled;
  await result.dispose();
});

test('registerExperimentalHook: rejected registration marks unsupported + onFailure', async () => {
  let rejectRegistration;
  const registration = new Promise((_, reject) => {
    rejectRegistration = reject;
  });
  const { ctx } = hookSetup(registration);
  const failures = [];
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {}, {
    onFailure(error, info) {
      failures.push({ error, info });
    },
  });

  assert.equal(result.registered, true);
  assert.equal(result.capability.state(), 'unknown');
  assert.equal(result.alive(), false);

  const error = new Error('rejected');
  rejectRegistration(error);
  await result.settled;

  assert.equal(result.registered, false);
  assert.equal(result.capability.state(), 'unsupported');
  assert.equal(result.capability.reason(), 'registration-rejected');
  assert.equal(result.alive(), false);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].error, error);
  assert.equal(failures[0].info.name, 'experimental.step');
  await result.dispose();
});

test('registerExperimentalHook: onFailure errors are swallowed', async () => {
  const rejecting = () => Promise.reject(new Error('nope'));
  const { ctx } = hookSetup(rejecting);

  const syncThrowResult = registerExperimentalHook(ctx, 'x', () => {}, {
    onFailure() {
      throw new Error('report failed');
    },
  });
  await syncThrowResult.settled;
  assert.equal(syncThrowResult.capability.state(), 'unsupported');
  await syncThrowResult.dispose();

  const asyncRejectResult = registerExperimentalHook(ctx, 'x', () => {}, {
    onFailure() {
      return Promise.reject(new Error('async report failed'));
    },
  });
  await asyncRejectResult.settled;
  assert.equal(asyncRejectResult.capability.state(), 'unsupported');
  await asyncRejectResult.dispose();
});

test('registerExperimentalHook: resolved registration stays pending until callback runs', async () => {
  const { ctx, hooks } = hookSetup(() => Promise.resolve({ dispose() {} }));
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {});
  await result.settled;

  assert.equal(result.registered, true);
  assert.equal(result.capability.state(), 'unknown');
  assert.equal(result.alive(), false);
  assert.equal(result.alive('s1'), false);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].name, 'experimental.step');
  await result.dispose();
});

test('registerExperimentalHook: callback never runs leaves alive false', async () => {
  let disposeCalls = 0;
  const { ctx } = hookSetup(() => ({ dispose() { disposeCalls += 1; } }));
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {});
  await result.settled;

  assert.equal(result.alive(), false);
  assert.equal(result.alive('sess-a'), false);
  assert.equal(result.capability.state(), 'unknown');

  await result.dispose();
  assert.equal(disposeCalls, 1);
});

test('registerExperimentalHook: callback run marks alive globally and per session', async () => {
  const { ctx, hooks } = hookSetup(() => ({ dispose() {} }));
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {});

  assert.equal(result.alive(), false);
  const callback = hooks[0].callback;

  callback({ sessionID: 'sess-a', messages: [] });
  assert.equal(result.alive(), true);
  assert.equal(result.alive('sess-a'), true);
  assert.equal(result.alive('sess-b'), false);
  assert.equal(result.capability.state(), 'available');

  callback({ session: { id: 'sess-b' } });
  assert.equal(result.alive('sess-b'), true);
  assert.equal(result.alive('sess-a'), true);
  await result.dispose();
});

test('registerExperimentalHook: malformed events are swallowed, global only', async () => {
  const { ctx, hooks } = hookSetup();
  const result = registerExperimentalHook(ctx, 'experimental.idle', () => {});
  const callback = hooks[0].callback;

  assert.doesNotThrow(() => callback(undefined));
  assert.doesNotThrow(() => callback(null));
  assert.doesNotThrow(() => callback('not-an-object'));
  assert.doesNotThrow(() => callback({ sessionID: 42 }));
  assert.doesNotThrow(() => callback({ session: { id: null } }));

  assert.equal(result.alive(), true);
  assert.equal(result.alive('42'), false);
  assert.equal(result.capability.state(), 'available');
  await result.dispose();
});

test('registerExperimentalHook: callback sync errors are swallowed and do not mark alive', async () => {
  const { ctx, hooks } = hookSetup();
  const failures = [];
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {
    throw new Error('callback boom');
  }, {
    onFailure(error, info) {
      failures.push({ error, info });
    },
  });

  let returnValue;
  assert.doesNotThrow(() => {
    returnValue = hooks[0].callback({ sessionID: 's1' });
  });
  assert.equal(returnValue, undefined);
  assert.equal(result.alive('s1'), false);
  assert.equal(result.alive(), false);
  assert.equal(result.capability.state(), 'unknown');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].info.reason, 'callback-threw');
  await result.dispose();
});

test('registerExperimentalHook: callback async rejection is swallowed and does not mark alive', async () => {
  const { ctx, hooks } = hookSetup();
  const failures = [];
  const result = registerExperimentalHook(ctx, 'experimental.idle', async () => {
    throw new Error('async callback boom');
  }, {
    onFailure(error, info) {
      failures.push({ error, info });
    },
  });

  const returned = hooks[0].callback({ sessionID: 's1' });
  assert.equal(typeof returned.then, 'function');
  assert.equal(await returned, undefined);
  assert.equal(result.alive('s1'), false);
  assert.equal(result.capability.state(), 'unknown');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].info.reason, 'callback-rejected');
  await result.dispose();
});

test('registerExperimentalHook: false sentinel does not observe liveness (sync and async)', async () => {
  const { ctx, hooks } = hookSetup();

  const syncResult = registerExperimentalHook(ctx, 'experimental.step', () => false);
  assert.equal(hooks[0].callback({ sessionID: 's1' }), false);
  assert.equal(syncResult.alive('s1'), false);
  assert.equal(syncResult.alive(), false);
  assert.equal(syncResult.capability.state(), 'unknown');
  await syncResult.dispose();

  const asyncHooks = hookSetup();
  const asyncResult = registerExperimentalHook(asyncHooks.ctx, 'experimental.step', async () => false);
  const pending = asyncHooks.hooks[0].callback({ sessionID: 's2' });
  assert.equal(asyncResult.alive('s2'), false, 'not observed before resolution');
  assert.equal(await pending, false);
  assert.equal(asyncResult.alive('s2'), false);
  assert.equal(asyncResult.capability.state(), 'unknown');
  await asyncResult.dispose();
});

test('registerExperimentalHook: async success observes only after resolution', async () => {
  const { ctx, hooks } = hookSetup();
  let resolveCallback;
  const result = registerExperimentalHook(ctx, 'experimental.step', () => new Promise((resolve) => {
    resolveCallback = resolve;
  }));
  const pending = hooks[0].callback({ sessionID: 's1' });
  assert.equal(result.alive('s1'), false);
  assert.equal(result.capability.state(), 'unknown');
  resolveCallback(true);
  await pending;
  assert.equal(result.alive('s1'), true);
  assert.equal(result.alive(), true);
  assert.equal(result.capability.state(), 'available');
  await result.dispose();
});

test('registerExperimentalHook: dispose clears tracked liveness', async () => {
  const { ctx, hooks } = hookSetup();
  const result = registerExperimentalHook(ctx, 'experimental.step', () => true);
  hooks[0].callback({ sessionID: 's1' });
  assert.equal(result.alive('s1'), true);
  await result.dispose();
  assert.equal(result.alive('s1'), false);
  assert.equal(result.alive(), false);
  assert.equal(result.isDisposed, true);
});

test('registerExperimentalHook: maxSessions bounds liveness tracker', async () => {
  const { ctx, hooks } = hookSetup();
  const result = registerExperimentalHook(ctx, 'experimental.step', () => true, { maxSessions: 2 });
  hooks[0].callback({ sessionID: 'a' });
  hooks[0].callback({ sessionID: 'b' });
  hooks[0].callback({ sessionID: 'c' });
  assert.equal(result.alive('a'), false);
  assert.equal(result.alive('b'), true);
  assert.equal(result.alive('c'), true);
  await result.dispose();
});

test('withTimeout resolves/rejects normally and clears its timer', async () => {
  assert.equal(await withTimeout(Promise.resolve('ok'), 1000, 'op'), 'ok');
  await assert.rejects(
    () => withTimeout(Promise.reject(new Error('boom')), 1000, 'op'),
    /boom/,
  );
  const started = Date.now();
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 20, 'entry call'),
    (error) => {
      assert.equal(error.code, 'TIMEOUT');
      assert.match(error.message, /entry call timed out after 20ms/);
      return true;
    },
  );
  assert.ok(Date.now() - started >= 10);
  // Resolved-before-timeout does not later produce an unhandled error.
  assert.equal(await withTimeout(Promise.resolve('fast'), 10), 'fast');
  await new Promise((resolve) => setTimeout(resolve, 25));
});

test('registerExperimentalHook: callback return value, args and this forwarded', async () => {
  const { ctx, hooks } = hookSetup();
  const receiver = { tag: 'hook-this' };
  let seenThis;
  let seenArgs;
  const result = registerExperimentalHook(ctx, 'experimental.step', function sum(a, b) {
    seenThis = this;
    seenArgs = [a, b];
    return a + b;
  });

  const returned = hooks[0].callback.call(receiver, 2, 3);
  assert.equal(returned, 5);
  assert.equal(seenThis, receiver);
  assert.deepEqual(seenArgs, [2, 3]);
  assert.equal(result.alive(), true);
  await result.dispose();
});

test('registerExperimentalHook: dispose is idempotent and awaits registration', async () => {
  let resolveRegistration;
  const registration = new Promise((resolve) => {
    resolveRegistration = resolve;
  });
  const { ctx } = hookSetup(registration);
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {});

  let disposeCalls = 0;
  const disposeHandle = {
    async dispose() {
      disposeCalls += 1;
      await Promise.resolve();
    },
  };

  const first = result.dispose();
  const second = result.dispose();
  assert.equal(first, second);
  assert.equal(result.isDisposed, true);

  resolveRegistration(disposeHandle);
  await first;
  await result.dispose();
  assert.equal(disposeCalls, 1);
});

test('registerExperimentalHook: disposal errors are swallowed', async () => {
  const { ctx } = hookSetup(() => ({
    dispose() {
      throw new Error('dispose boom');
    },
  }));
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {});
  await result.dispose();
  await result.dispose();

  const { ctx: ctxRejected } = hookSetup(() => Promise.reject(new Error('registration rejected')));
  const rejected = registerExperimentalHook(ctxRejected, 'experimental.step', () => {});
  await rejected.dispose();
  await rejected.settled;
  assert.equal(rejected.capability.state(), 'unsupported');
  assert.equal(rejected.registered, false);
});

test('registerExperimentalHook: public shape matches contract', () => {
  const { ctx } = hookSetup();
  const result = registerExperimentalHook(ctx, 'experimental.step', () => {});
  assert.deepEqual(
    Object.keys(result).sort(),
    ['alive', 'capability', 'dispose', 'registered'],
  );
  assert.equal(typeof result.settled.then, 'function');
  assert.equal(typeof result.liveness.seen, 'function');
  assert.equal(typeof result.liveness.observe, 'function');
});
