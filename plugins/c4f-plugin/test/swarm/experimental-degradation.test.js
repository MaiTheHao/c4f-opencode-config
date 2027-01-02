import test from 'node:test';
import assert from 'node:assert/strict';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';
import { registerHooks } from '../../src/modules/swarm/adapters/opencode-plugin/hooks.js';
import {
  createRoleInstructions,
  ROLE_INSTRUCTION_KEY,
} from '../../src/modules/swarm/adapters/opencode-plugin/instructions.js';

function peer(overrides = {}) {
  return {
    name: 'builder',
    addedBy: 'coordinator',
    killed: false,
    state: 'working',
    ...overrides,
  };
}

function makeEntry(overrides = {}) {
  const entries = new Map();
  const calls = { list: [], put: [], remove: [] };
  const entry = {
    async list({ sessionID } = {}) {
      calls.list.push(sessionID);
      if (overrides.list) return overrides.list({ sessionID, entries, calls });
      const value = entries.get(sessionID);
      return value === undefined ? [] : [{ key: ROLE_INSTRUCTION_KEY, value }];
    },
    async put(args) {
      calls.put.push(args);
      if (overrides.put) return overrides.put({ ...args, entries, calls });
      entries.set(args.sessionID, args.value);
      return undefined;
    },
    async remove(args) {
      calls.remove.push(args);
      if (overrides.remove) return overrides.remove({ ...args, entries, calls });
      entries.delete(args.sessionID);
      return undefined;
    },
  };
  return { entry, entries, calls };
}

function makeCtx({ instructions, hookImpl } = {}) {
  const hooks = {};
  const disposed = [];
  const session = {
    hook: hookImpl ?? (async (name, callback) => {
      hooks[name] = callback;
      return { dispose: async () => { disposed.push(name); } };
    }),
  };
  if (instructions !== undefined) {
    session.instructions = { entry: instructions };
  }
  return { ctx: { session }, hooks, disposed };
}

function makeDeps({ resolved = {}, unread = null, open = true, parked = [], parkImpl } = {}) {
  return {
    boardService: {
      resolveSession: (sessionID) => resolved[sessionID] ?? null,
      isSpaceOpen: (space) => (typeof open === 'function' ? open(space) : open),
      recoverWakeFailure: async () => {},
    },
    wakeEngine: {
      unreadHead: () => (typeof unread === 'function' ? unread() : unread),
      parkOnStop: parkImpl ?? ((space, name) => {
        parked.push({ space, name });
        return { parked: true };
      }),
    },
    runtime: { peekPrimaryAgents: () => [], wakeMember: async () => {} },
    prompts,
  };
}

function contextEvent(sessionID, text = 'hello') {
  return {
    sessionID,
    system: [{ type: 'text', text: 'AGENT SYSTEM' }],
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  };
}

function noticeOf(headSeq, seenSeq) {
  return prompts.formatHeadNotice({ headSeq, seenSeq });
}

test('step registered but callback never runs keeps context fallback active per session', async () => {
  const { entry } = makeEntry();
  const { ctx, hooks } = makeCtx({ instructions: entry });
  const resolved = {
    'ses-a': { space: 'sw-1', member: peer() },
    'ses-b': { space: 'sw-1', member: peer({ name: 'reviewer' }) },
  };
  let unread = { headSeq: 5, seenSeq: 2 };
  const registration = registerHooks(ctx, makeDeps({
    resolved,
    unread: () => unread,
  }));
  await registration.ready;

  const a1 = contextEvent('ses-a');
  await hooks.context(a1);
  assert.deepEqual(a1.messages[0].content, [
    { type: 'text', text: 'hello' },
    { type: 'text', text: noticeOf(5, 2) },
  ]);

  const b1 = contextEvent('ses-b');
  await hooks.context(b1);
  assert.deepEqual(b1.messages[0].content, [
    { type: 'text', text: 'hello' },
    { type: 'text', text: noticeOf(5, 2) },
  ]);

  // The step hook actually runs for ses-a only; this proves liveness for that
  // session without touching ses-b.
  unread = { headSeq: 8, seenSeq: 5 };
  const stepA = { sessionID: 'ses-a', first: true, messages: [] };
  hooks['experimental.step'](stepA);
  assert.equal(stepA.messages.length, 1);
  assert.deepEqual(stepA.messages[0].metadata['c4f.swarm.head-notice'], {
    headSeq: 8,
    seenSeq: 5,
  });

  // ses-a no longer duplicates through the context hook.
  const a2 = contextEvent('ses-a');
  await hooks.context(a2);
  assert.deepEqual(a2.system, [{ type: 'text', text: 'AGENT SYSTEM' }]);
  assert.deepEqual(a2.messages[0].content, [{ type: 'text', text: 'hello' }]);

  // ses-b never observed step liveness and still gets the fallback.
  const b2 = contextEvent('ses-b');
  await hooks.context(b2);
  assert.deepEqual(b2.messages[0].content, [
    { type: 'text', text: 'hello' },
    { type: 'text', text: noticeOf(8, 5) },
  ]);

  await registration.dispose();
});

test('rejected or throwing experimental.step registration degrades cleanly', async () => {
  for (const mode of ['reject', 'throw']) {
    const hooks = {};
    const ctx = {
      session: {
        hook(name, callback) {
          if (name === 'experimental.step') {
            if (mode === 'throw') throw new Error('sync registration failure');
            return Promise.reject(new Error('async registration failure'));
          }
          hooks[name] = callback;
          return Promise.resolve({ dispose() {} });
        },
      },
    };
    const resolved = { 'ses-a': { space: 'sw-1', member: peer() } };
    const registration = registerHooks(ctx, makeDeps({
      resolved,
      unread: { headSeq: 5, seenSeq: 2 },
    }));
    await assert.doesNotReject(() => registration.ready);
    assert.equal(typeof hooks['experimental.step'], 'undefined');

    const event = contextEvent('ses-a');
    await hooks.context(event);
    // No instruction entry: role falls back to the system prompt.
    assert.equal(event.system.length, 2);
    assert.equal(event.system[1].text, prompts.swarmSystemPrompt({ role: 'peer' }));
    // Head notice fallback remains active.
    assert.deepEqual(event.messages[0].content.at(-1), {
      type: 'text',
      text: noticeOf(5, 2),
    });
    await assert.doesNotReject(() => registration.dispose());
  }
});

test('entry.put rejection or sync throw latches instructions and falls back to context role', async () => {
  for (const mode of ['reject', 'throw']) {
    const { entry, calls } = makeEntry();
    const originalPut = entry.put;
    entry.put = (args) => {
      calls.put.push(args);
      if (mode === 'throw') throw new Error('put exploded');
      return Promise.reject(new Error('put rejected'));
    };
    // Keep the original reference to make sure the latching path, not a
    // cached-list shortcut, is exercised.
    assert.equal(typeof originalPut, 'function');

    const { ctx, hooks } = makeCtx({ instructions: entry });
    const resolved = { 'ses-a': { space: 'sw-1', member: peer() } };
    const registration = registerHooks(ctx, makeDeps({ resolved }));
    await registration.ready;

    const first = contextEvent('ses-a');
    await hooks.context(first);
    assert.deepEqual(first.system, [
      { type: 'text', text: 'AGENT SYSTEM' },
      { type: 'text', text: prompts.swarmSystemPrompt({ role: 'peer' }) },
    ]);
    assert.equal(calls.list.length, 1);
    assert.equal(calls.put.length, 1);

    const second = contextEvent('ses-a');
    await hooks.context(second);
    assert.deepEqual(second.system, [
      { type: 'text', text: 'AGENT SYSTEM' },
      { type: 'text', text: prompts.swarmSystemPrompt({ role: 'peer' }) },
    ]);
    assert.equal(calls.list.length, 1, 'latched instructions are not listed again');
    assert.equal(calls.put.length, 1, 'latched instructions are not written again');
    await registration.dispose();
  }
});

test('instructions latch on list failure or unexpected list shape', async () => {
  const cases = [
    () => Promise.reject(new Error('list down')),
    () => { throw new Error('list sync boom'); },
    () => undefined,
    () => 'not-an-array',
    () => ({ rows: [] }),
    () => [null],
    () => [{ key: ROLE_INSTRUCTION_KEY, value: 42 }],
    () => [{ key: 1, value: 'text' }],
    () => [{ key: ROLE_INSTRUCTION_KEY }],
  ];
  for (const listImpl of cases) {
    let putCalls = 0;
    const entry = {
      list: listImpl,
      async put() { putCalls += 1; },
      async remove() {},
    };
    const instructions = createRoleInstructions({ session: { instructions: { entry } } });
    assert.equal(await instructions.putRole('ses-a', 'peer'), false);
    assert.equal(instructions.available, false);
    assert.equal(putCalls, 0);
    assert.equal(await instructions.putRole('ses-a', 'peer'), false);
    assert.equal(putCalls, 0);
  }
});

test('instructions latch on remove failure', async () => {
  for (const mode of ['throw', 'reject']) {
    let removeCalls = 0;
    const entry = {
      async list() { return []; },
      async put() {},
      remove() {
        removeCalls += 1;
        if (mode === 'throw') throw new Error('remove exploded');
        return Promise.reject(new Error('remove rejected'));
      },
    };
    const instructions = createRoleInstructions({ session: { instructions: { entry } } });
    assert.equal(await instructions.removeRole('ses-a'), false);
    assert.equal(instructions.available, false);
    assert.equal(await instructions.removeRole('ses-a'), false);
    assert.equal(removeCalls, 1);
  }
});

test('instructions tolerate malformed entry method results', async () => {
  const weirdPut = createRoleInstructions({
    session: {
      instructions: {
        entry: {
          async list() { return []; },
          put() {
            return {
              get then() {
                throw new Error('bad thenable');
              },
            };
          },
          async remove() {},
        },
      },
    },
  });
  assert.equal(await weirdPut.putRole('ses-a', 'peer'), false);
  assert.equal(weirdPut.available, false);

  const plainPut = createRoleInstructions({
    session: {
      instructions: {
        entry: {
          async list() { return []; },
          put() { return { ok: true }; },
          async remove() { return true; },
        },
      },
    },
  });
  assert.equal(await plainPut.putRole('ses-a', 'peer'), true);
  assert.equal(plainPut.available, true);
});

test('instructions reuse matching list rows and isolate sessions', async () => {
  const puts = [];
  const rows = {
    'ses-a': [{ key: ROLE_INSTRUCTION_KEY, value: prompts.swarmSystemPrompt({ role: 'peer' }) }],
    'ses-b': [],
  };
  const entry = {
    async list({ sessionID }) { return rows[sessionID] ?? []; },
    async put({ sessionID, key, value }) {
      puts.push({ sessionID, key, value });
      rows[sessionID] = [{ key, value }];
    },
    async remove() {},
  };
  const instructions = createRoleInstructions({ session: { instructions: { entry } } });

  assert.equal(await instructions.putRole('ses-a', 'peer'), true);
  assert.equal(puts.length, 0);
  assert.equal(await instructions.putRole('ses-b', 'peer'), true);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].sessionID, 'ses-b');
  assert.equal(await instructions.putRole('ses-a', 'owner'), true);
  assert.equal(puts.length, 2);
  assert.equal(puts[1].value, prompts.swarmSystemPrompt({ role: 'owner' }));
});

test('instructions absent API is unavailable and never throws', async () => {
  const cases = [
    undefined,
    null,
    {},
    { session: {} },
    { session: { instructions: {} } },
    { session: { instructions: { entry: { put() {} } } } },
  ];
  for (const ctx of cases) {
    const instructions = createRoleInstructions(ctx);
    assert.equal(instructions.key, ROLE_INSTRUCTION_KEY);
    assert.equal(instructions.available, false);
    assert.equal(await instructions.putRole('ses-a', 'peer'), false);
    assert.equal(await instructions.ensureRole('ses-a', 'peer'), false);
    assert.equal(await instructions.removeRole('ses-a'), false);
  }
});

test('malformed events and closed/non-member sessions never throw', async () => {
  const { entry } = makeEntry();
  const { ctx, hooks } = makeCtx({ instructions: entry });
  const resolved = {
    'ses-killed': { space: 'sw-1', member: peer({ killed: true, state: 'killed' }) },
    'ses-closed': { space: 'sw-closed', member: peer() },
  };
  const registration = registerHooks(ctx, makeDeps({
    resolved,
    open: (space) => space === 'sw-1',
    unread: { headSeq: 5, seenSeq: 2 },
  }));
  await registration.ready;

  const malformed = [
    undefined,
    null,
    'not-an-object',
    42,
    {},
    { sessionID: 42 },
    { sessionID: 'ses-a', system: 'not-array' },
    { sessionID: 'ses-a', messages: 'not-array' },
    { sessionID: 'ses-a', background: 'not-array' },
    { sessionID: 'ses-a', system: [], messages: [] },
  ];
  for (const event of malformed) {
    await assert.doesNotReject(async () => { await hooks.context(event); });
    await assert.doesNotReject(async () => { await hooks.compaction(event); });
    await assert.doesNotReject(async () => { hooks['experimental.step'](event); });
    await assert.doesNotReject(async () => { await hooks['experimental.idle'](event); });
  }

  for (const sessionID of ['ses-missing', 'ses-killed', 'ses-closed']) {
    const event = contextEvent(sessionID);
    await hooks.context(event);
    assert.equal(event.system.length, 1);
    assert.equal(event.messages[0].content.length, 1);

    const compact = { sessionID, system: [{ type: 'text', text: 'AGENT SYSTEM' }] };
    await hooks.compaction(compact);
    assert.equal(compact.system.length, 1);

    const step = { sessionID, first: true, messages: [] };
    hooks['experimental.step'](step);
    assert.equal(step.messages.length, 0);

    await hooks['experimental.idle']({ sessionID });
  }
  await registration.dispose();
});

test('idle degradation: never-invoked hook, non-member, malformed background and callback errors are safe', async () => {
  const { ctx, hooks } = makeCtx();
  const resolved = {
    'ses-peer': { space: 'sw-1', member: peer() },
    'ses-owner': {
      space: 'sw-1',
      member: peer({ name: 'coordinator', addedBy: null }),
    },
  };
  const parked = [];
  const registration = registerHooks(ctx, makeDeps({
    resolved,
    unread: { headSeq: 4, seenSeq: 1 },
    parked,
  }));
  await registration.ready;

  // Idle callback never invoked: context fallback still works.
  const event = contextEvent('ses-peer');
  await hooks.context(event);
  assert.equal(event.system.length, 2);
  assert.deepEqual(event.messages[0].content.at(-1), {
    type: 'text',
    text: noticeOf(4, 1),
  });

  // Malformed background is treated as no background work.
  await hooks['experimental.idle']({ sessionID: 'ses-peer', background: 'not-array' });
  assert.deepEqual(parked, [{ space: 'sw-1', name: 'builder' }]);

  // Owner is never parked.
  await hooks['experimental.idle']({ sessionID: 'ses-owner' });
  assert.equal(parked.length, 1);

  // Non-member and malformed idle events are harmless.
  await assert.doesNotReject(async () => {
    await hooks['experimental.idle']({ sessionID: 'ses-missing' });
    await hooks['experimental.idle'](null);
    await hooks['experimental.idle'](undefined);
    await hooks['experimental.idle']({ sessionID: 42 });
  });
  await registration.dispose();

  // Errors thrown by the park/wake machinery are swallowed.
  const { ctx: throwingCtx, hooks: throwingHooks } = makeCtx();
  const throwingRegistration = registerHooks(throwingCtx, makeDeps({
    resolved,
    parkImpl: () => { throw new Error('park failed'); },
  }));
  await throwingRegistration.ready;
  await assert.doesNotReject(async () => {
    await throwingHooks['experimental.idle']({ sessionID: 'ses-peer' });
  });
  await throwingRegistration.dispose();
});

test('context fallback is independent of experimental API, dedupes by marker and re-notices on new unread', async () => {
  const hooks = {};
  const ctx = {
    session: {
      hook(name, callback) {
        if (name.startsWith('experimental.')) throw new Error('experimental API removed');
        hooks[name] = callback;
        return { dispose() {} };
      },
    },
  };
  const resolved = { 'ses-a': { space: 'sw-1', member: peer() } };
  let unread = { headSeq: 3, seenSeq: 1 };
  const registration = registerHooks(ctx, makeDeps({
    resolved,
    unread: () => unread,
  }));
  await registration.ready;
  assert.equal(typeof hooks['experimental.step'], 'undefined');
  assert.equal(typeof hooks['experimental.idle'], 'undefined');

  const event = contextEvent('ses-a');
  await hooks.context(event);
  assert.deepEqual(event.system, [
    { type: 'text', text: 'AGENT SYSTEM' },
    { type: 'text', text: prompts.swarmSystemPrompt({ role: 'peer' }) },
  ]);
  assert.deepEqual(event.messages[0].content, [
    { type: 'text', text: 'hello' },
    { type: 'text', text: noticeOf(3, 1) },
  ]);

  // Same unread marker on the next request is deduped (no stacking).
  const repeat = contextEvent('ses-a');
  await hooks.context(repeat);
  assert.deepEqual(repeat.system, event.system);
  assert.deepEqual(repeat.messages[0].content, [{ type: 'text', text: 'hello' }]);

  // A newer unread appends a fresh notice to the tail user message.
  unread = { headSeq: 5, seenSeq: 3 };
  const fresh = contextEvent('ses-a');
  await hooks.context(fresh);
  assert.deepEqual(fresh.system, event.system);
  assert.deepEqual(fresh.messages[0].content, [
    { type: 'text', text: 'hello' },
    { type: 'text', text: noticeOf(5, 3) },
  ]);
  await registration.dispose();
});

test('context fallback never pushes notices into system and skips non-user tails', async () => {
  const { ctx, hooks } = makeCtx();
  const resolved = { 'ses-a': { space: 'sw-1', member: peer() } };
  const registration = registerHooks(ctx, makeDeps({
    resolved,
    unread: { headSeq: 4, seenSeq: 1 },
  }));
  await registration.ready;

  // No messages at all: role prompt only, system untouched by transient notice.
  const empty = { sessionID: 'ses-a', system: [{ type: 'text', text: 'AGENT SYSTEM' }] };
  await hooks.context(empty);
  assert.deepEqual(empty.system, [
    { type: 'text', text: 'AGENT SYSTEM' },
    { type: 'text', text: prompts.swarmSystemPrompt({ role: 'peer' }) },
  ]);

  // Tail is not a user message with array content: skip mutation entirely.
  const assistantTail = {
    sessionID: 'ses-a',
    system: [{ type: 'text', text: 'AGENT SYSTEM' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'old' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    ],
  };
  await hooks.context(assistantTail);
  assert.equal(assistantTail.system.length, 2);
  assert.equal(assistantTail.messages[0].content.length, 1);
  assert.equal(assistantTail.messages[1].content.length, 1);

  const stringContent = {
    sessionID: 'ses-a',
    system: [{ type: 'text', text: 'AGENT SYSTEM' }],
    messages: [{ role: 'user', content: 'plain string' }],
  };
  await hooks.context(stringContent);
  assert.equal(stringContent.messages[0].content, 'plain string');
  await registration.dispose();
});

test('malformed step event returns false and does not mark liveness', async () => {
  const { ctx, hooks } = makeCtx();
  const resolved = { 'ses-a': { space: 'sw-1', member: peer() } };
  const registration = registerHooks(ctx, makeDeps({
    resolved,
    unread: { headSeq: 5, seenSeq: 2 },
  }));
  await registration.ready;

  for (const bad of [undefined, null, 'x', {}, { sessionID: 'ses-a' }, { sessionID: 'ses-a', messages: 'no' }]) {
    const outcome = hooks['experimental.step'](bad);
    assert.equal(outcome, false);
  }
  // Step was never considered live for ses-a, so context fallback still runs.
  const event = contextEvent('ses-a');
  await hooks.context(event);
  assert.deepEqual(event.messages[0].content, [
    { type: 'text', text: 'hello' },
    { type: 'text', text: noticeOf(5, 2) },
  ]);
  await registration.dispose();
});

test('instruction entry calls are bounded by timeout and fall back', async () => {
  const never = () => new Promise(() => {});
  const instructions = createRoleInstructions({
    session: {
      instructions: {
        entry: {
          list: async () => [],
          put: never,
          remove: never,
        },
      },
    },
  }, { timeoutMs: 30 });
  const started = Date.now();
  assert.equal(await instructions.putRole('ses-a', 'peer'), false);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 20 && elapsed < 1000, `timeout elapsed ${elapsed}ms`);
  assert.equal(instructions.available, false);

  // Context hook with a hanging entry still completes and falls back.
  const { ctx, hooks } = makeCtx();
  const hanging = createRoleInstructions({
    session: { instructions: { entry: { list: async () => [], put: never, remove: never } } },
  }, { timeoutMs: 25 });
  const registration = registerHooks(ctx, {
    ...makeDeps({ resolved: { 'ses-t': { space: 'sw-1', member: peer() } }, unread: null }),
    instructions: hanging,
  });
  await registration.ready;
  const event = contextEvent('ses-t');
  const hookStart = Date.now();
  await hooks.context(event);
  assert.ok(Date.now() - hookStart < 1000);
  assert.deepEqual(event.system, [
    { type: 'text', text: 'AGENT SYSTEM' },
    { type: 'text', text: prompts.swarmSystemPrompt({ role: 'peer' }) },
  ]);
  await registration.dispose();
});

test('registerHooks dispose is safe and idempotent across registration outcomes', async () => {
  const hooks = {};
  const disposed = [];
  const ctx = {
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose: async () => { disposed.push(name); } };
      },
    },
  };
  const registration = registerHooks(ctx, makeDeps());
  await registration.ready;
  await registration.dispose();
  await registration.dispose();
  assert.deepEqual(disposed.sort(), [
    'compaction',
    'context',
    'experimental.idle',
    'experimental.step',
  ]);

  const ctxReject = {
    session: {
      hook(name, callback) {
        if (name === 'experimental.step') {
          return Promise.reject(new Error('registration rejected'));
        }
        callback;
        return Promise.resolve({ dispose() {} });
      },
    },
  };
  const rejected = registerHooks(ctxReject, makeDeps());
  await assert.doesNotReject(() => rejected.ready);
  await assert.doesNotReject(() => rejected.dispose());
  await assert.doesNotReject(() => rejected.dispose());

  const ctxThrow = {
    session: {
      hook(name) {
        if (name === 'experimental.step') throw new Error('registration threw');
        return Promise.resolve({ dispose() {} });
      },
    },
  };
  const throwing = registerHooks(ctxThrow, makeDeps());
  await assert.doesNotReject(() => throwing.ready);
  await assert.doesNotReject(() => throwing.dispose());

  for (const badCtx of [undefined, null, {}, { session: {} }, { session: { hook: 'nope' } }]) {
    const noop = registerHooks(badCtx, makeDeps());
    await assert.doesNotReject(() => noop.ready);
    await assert.doesNotReject(() => noop.dispose());
  }
});

test('per-channel unread marker distinguishes channels with same head and seen', async () => {
  const { ctx, hooks } = makeCtx();
  const resolved = { 'ses-a': { space: 'sw-1', member: peer() } };
  let unread = { headSeq: 6, seenSeq: 5, channel: 'alerts' };
  const registration = registerHooks(ctx, makeDeps({
    resolved,
    unread: () => unread,
  }));
  await registration.ready;

  const first = contextEvent('ses-a');
  await hooks.context(first);
  assert.deepEqual(first.messages[0].content.at(-1), {
    type: 'text',
    text: noticeOf(6, 5),
  });

  // Identical head/seen on another channel is not deduped by the old marker.
  unread = { headSeq: 6, seenSeq: 5, channel: 'main' };
  const second = contextEvent('ses-a');
  await hooks.context(second);
  assert.deepEqual(second.messages[0].content.at(-1), {
    type: 'text',
    text: noticeOf(6, 5),
  });

  // Repeating the same channel marker is still deduped.
  const third = contextEvent('ses-a');
  await hooks.context(third);
  assert.deepEqual(third.messages[0].content, [{ type: 'text', text: 'hello' }]);
  await registration.dispose();
});
