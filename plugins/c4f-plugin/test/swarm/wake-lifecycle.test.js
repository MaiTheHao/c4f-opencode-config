import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../../src/modules/swarm/core/board-service.js';
import { findLatestUndeliveredCandidate } from '../../src/modules/swarm/core/board-support.js';
import {
  createCircuitBreaker,
  createDeliveryPump,
  deliverWakeWithRetry,
} from '../../src/modules/swarm/core/wake-dispatch.js';
import { createBoardLifecycle } from '../../src/modules/swarm/core/board-lifecycle.js';
import { createSwarmPlugin } from '../../src/modules/swarm/bootstrap/plugin.js';
import { registerTools } from '../../src/modules/swarm/adapters/opencode-plugin/tools.js';
import { createDiagnostics } from '../../src/shared/diagnostics.js';
import { StoreError } from '../../src/modules/swarm/contract/domain-errors.js';
import { MEMBER_STATE } from '../../src/modules/swarm/contract/constants.js';

function createSpyLimiter() {
  const calls = [];
  const counts = new Map();
  return {
    calls,
    counts,
    check(key) {
      calls.push(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return true;
    },
    resetCalls() {
      calls.length = 0;
    },
    resetCounts() {
      counts.clear();
    },
  };
}

function createFakeRuntime(records, overrides = {}) {
  return {
    async createPeerSession(input) {
      records.createPeerSession.push(input);
      return { sessionID: `ses-${input.name}`, workspacePath: input.workspacePath };
    },
    async briefPeer() {},
    async wakeMember(target) {
      records.woken.push(target.name);
    },
    async sendPrompt() {},
    async interruptTurn() {},
    async resolveModel(model) {
      if (model === undefined || model === null || model === '') return undefined;
      return { providerID: 'openai', id: String(model).replace(/^openai\//, '') };
    },
    async switchModel() {},
    async listModels() {
      return [];
    },
    async listPrimaryAgents() {
      return [];
    },
    peekPrimaryAgents() {
      return [];
    },
    async resolveAgentId(requested) {
      return requested;
    },
    ...overrides,
  };
}

function createFakeWorkspace(records) {
  return {
    async prepare(input) {
      records.prepare.push(input);
      return {
        mode: input.mode,
        path: `/tmp/ws/${input.name}`,
        branch: input.mode === 'inherit' ? null : `swarm/${input.space}/${input.name}`,
        rootDir: input.rootDir,
      };
    },
    async inspect() {
      return { dirty: false, unmerged: false, head: null };
    },
    async cleanup() {
      return { removed: true };
    },
  };
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-wake-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let nowValue = 1000;
  const clock = () => {
    nowValue += 1;
    return nowValue;
  };
  const backend = createSqliteBoardBackend({ root, clock });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend, clock });
  const records = { prepare: [], createPeerSession: [], woken: [] };
  const runtime = createFakeRuntime(records, options.runtimeOverrides);
  const rateLimiter = options.rateLimiter ?? createSpyLimiter();
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager: options.workspaceManager ?? createFakeWorkspace(records),
    rateLimiter,
    clock,
    rootDir: root,
  });
  const started = await service.ensureCoordinator({ sessionID: options.sessionID ?? 'ses-owner' });
  return { backend, wakeEngine, service, space: started.space.id, records };
}

function seedPeer(backend, space, name, options = {}) {
  const channels = options.channels ?? ['main'];
  backend.transaction(() => {
    const channelStore = backend.channels(space);
    const existing = new Map(channelStore.list().map((record) => [record.name, record]));
    for (const channel of channels) {
      if (channel !== 'main' && !existing.has(channel)) {
        channelStore.create(channel);
      }
    }
    backend.roster(space).put({
      name,
      sessionID: options.sessionID ?? `ses-${space}-${name}`,
      model: options.model ?? null,
      wakeMode: options.wakeMode ?? 'mentions',
      state: options.state ?? MEMBER_STATE.WORKING,
      waitSince: options.waitSince ?? null,
      lastReadSeq: options.lastReadSeq ?? 0,
      lastNudgedSeq: options.lastNudgedSeq ?? 0,
      killed: options.killed ?? false,
      addedBy: options.addedBy ?? 'coordinator',
      workspace: options.workspace ?? 'inherit',
      workspacePath: options.workspacePath ?? null,
    });
    for (const channel of channels) {
      channelStore.subscribe(channel, name, 0, { home: channel === 'main' });
    }
  });
}

test('workingMemberNudgedByAllAndChannelMention', async (t) => {
  const { backend, service, space, records } = await setup(t);
  seedPeer(backend, space, 'chanpeer', { channels: ['main', 'ops'] });
  seedPeer(backend, space, 'allpeer', { channels: ['main'] });
  // Ensure unrelated channel exists so the message is valid.
  backend.channels(space).create('other', { createdBy: 'coordinator' });

  records.woken.length = 0;
  const channelPost = await service.postMessage(space, 'coordinator', {
    text: '@#ops channel check',
  });
  assert.deepEqual(channelPost.woken, ['chanpeer']);
  assert.equal(channelPost.deliveryWarnings.length, 0);
  assert.equal(backend.roster(space).get('chanpeer').lastNudgedSeq, channelPost.seq);

  const unrelated = await service.postMessage(space, 'coordinator', {
    text: '@#other not subscribed',
  });
  assert.equal(unrelated.woken.includes('chanpeer'), false);
  assert.equal(unrelated.woken.includes('allpeer'), false);

  const consecutive = await service.postMessage(space, 'coordinator', {
    text: '@chanpeer direct duplicate',
  });
  assert.equal(consecutive.woken.includes('chanpeer'), true);
  assert.equal(consecutive.deliveryWarnings.length, 0);
  assert.equal(backend.roster(space).get('chanpeer').lastNudgedSeq, consecutive.seq);

  const allPost = await service.postMessage(space, 'coordinator', {
    text: '@all everyone move',
  });
  assert.equal(allPost.woken.includes('allpeer'), true);
  assert.equal(allPost.woken.includes('chanpeer'), true);
  assert.equal(allPost.deliveryWarnings.length, 0);
  assert.equal(backend.roster(space).get('allpeer').lastNudgedSeq, allPost.seq);
  assert.equal(backend.roster(space).get('chanpeer').lastNudgedSeq, allPost.seq);

  const allAgain = await service.postMessage(space, 'coordinator', {
    text: '@all duplicate',
  });
  assert.equal(allAgain.woken.includes('allpeer'), true);
  assert.equal(allAgain.woken.includes('chanpeer'), true);
  assert.equal(allAgain.deliveryWarnings.length, 0);
  assert.equal(backend.roster(space).get('allpeer').lastNudgedSeq, allAgain.seq);
});

test('workingPendingNudgeDoesNotSuppressNewMentions', async (t) => {
  const { backend, service, space, records } = await setup(t);
  for (let seq = 1; seq <= 5; seq += 1) {
    backend.log(space).append({
      kind: 'POST',
      from: 'seed',
      text: `historical ${seq}`,
      channel: 'main',
      time: 1000 + seq,
    });
  }
  backend.roster(space).update('coordinator', {
    lastReadSeq: 3,
    lastNudgedSeq: 4,
  });
  seedPeer(backend, space, 'requester', { sessionID: 'ses-requester' });
  seedPeer(backend, space, 'spawned', {
    sessionID: 'ses-spawned',
    addedBy: 'coordinator',
    state: MEMBER_STATE.WORKING,
    lastReadSeq: 3,
    lastNudgedSeq: 4,
  });

  records.woken.length = 0;
  const first = await service.postMessage(space, 'requester', {
    text: '@coordinator @spawned urgent first',
  });
  assert.equal(first.seq, 6);
  assert.deepEqual([...first.woken].sort(), ['coordinator', 'spawned']);
  assert.equal(first.deliveryWarnings.length, 0);
  assert.equal(backend.roster(space).get('coordinator').lastNudgedSeq, 6);
  assert.equal(backend.roster(space).get('spawned').lastNudgedSeq, 6);

  const second = await service.postMessage(space, 'requester', {
    text: '@coordinator urgent second',
  });
  assert.equal(second.seq, 7);
  assert.deepEqual(second.woken, ['coordinator']);
  assert.equal(second.deliveryWarnings.length, 0);
  assert.equal(backend.roster(space).get('coordinator').lastNudgedSeq, 7);
  assert.equal(backend.roster(space).get('spawned').lastNudgedSeq, 6);
});

test('anythingModeWakeRetriesNonMentionPost', async (t) => {
  const wakeCalls = [];
  let failNext = true;
  const { backend, service, space } = await setup(t, {
    runtimeOverrides: {
      async wakeMember(target) {
        wakeCalls.push({ ...target });
        if (failNext) {
          failNext = false;
          throw new Error('temporary wake failure');
        }
      },
    },
  });
  seedPeer(backend, space, 'waiter', {
    state: MEMBER_STATE.WAITING,
    wakeMode: 'anything',
    waitSince: 0,
  });

  const posted = await service.postMessage(space, 'coordinator', {
    text: 'plain channel update',
  });
  assert.equal(posted.woken.includes('waiter'), true);
  assert.equal(posted.deliveryWarnings.length, 0);
  assert.equal(wakeCalls.length, 2);
  assert.equal(wakeCalls[0].name, 'waiter');
  assert.equal(wakeCalls[1].name, 'waiter');
  assert.equal(wakeCalls[1].seq, posted.seq);
  assert.equal(wakeCalls[1].channel, 'main');
  assert.equal(wakeCalls[1].text, 'plain channel update');

  const member = backend.roster(space).get('waiter');
  assert.equal(member.state, MEMBER_STATE.WORKING);
  assert.equal(member.wakeMode, 'mentions');
  assert.equal(member.waitSince, null);
  assert.equal(member.lastNudgedSeq, posted.seq);
});

test('wakeRecoveryErrorFallsBackToPreviousState', async (t) => {
  const { backend, service, space } = await setup(t, {
    runtimeOverrides: {
      async wakeMember() {
        throw new Error('wake failed');
      },
    },
  });
  seedPeer(backend, space, 'waiter', {
    sessionID: 'ses-waiter',
    state: MEMBER_STATE.WAITING,
    wakeMode: 'mentions',
    waitSince: 0,
    lastReadSeq: 0,
    lastNudgedSeq: 0,
  });

  const originalTransaction = backend.transaction.bind(backend);
  let transactionCount = 0;
  backend.transaction = (fn) => {
    transactionCount += 1;
    if (transactionCount === 3) {
      throw new StoreError('PERSIST_FAILED', { cause: 'simulated recovery failure' });
    }
    return originalTransaction(fn);
  };

  const posted = await service.postMessage(space, 'coordinator', {
    text: '@waiter retry me',
  });
  assert.equal(transactionCount, 4);
  assert.equal(posted.woken.includes('waiter'), false);
  assert.equal(posted.deliveryWarnings.length, 1);
  assert.equal(posted.deliveryWarnings[0].name, 'waiter');
  assert.match(posted.deliveryWarnings[0].reason, /wake failed/);
  const restored = backend.roster(space).get('waiter');
  assert.equal(restored.state, MEMBER_STATE.WAITING);
  assert.equal(restored.wakeMode, 'mentions');
  assert.equal(restored.lastNudgedSeq, 0);
  assert.equal(restored.waitSince, 0);

  const recoveryCalls = [];
  const bothFail = await deliverWakeWithRetry({
    wakeMember: async () => {
      throw new Error('delivery failed');
    },
    recoverWakeFailure: async (sp, name, opts) => {
      recoveryCalls.push(opts);
      if (opts.allowRetry) throw new Error('recovery failed');
      throw new Error('restore failed');
    },
    space,
    name: 'waiter',
    target: { name: 'waiter' },
    seq: 1,
    fallback: { state: MEMBER_STATE.WAITING, wakeMode: 'mentions' },
  });
  assert.deepEqual(recoveryCalls.map((call) => call.allowRetry), [true, false]);
  assert.equal(bothFail.woken, false);
  assert.equal(bothFail.warning.name, 'waiter');
  assert.match(bothFail.warning.reason, /delivery failed/);
});

test('stopAndBootResetPendingNudge', async (t) => {
  const { backend, service, space, wakeEngine } = await setup(t);
  for (let i = 0; i < 6; i += 1) {
    backend.log(space).append({
      kind: 'POST',
      from: 'coordinator',
      text: `message ${i + 1}`,
      channel: 'main',
      time: 1000 + i,
    });
  }
  seedPeer(backend, space, 'peer1', {
    sessionID: 'ses-peer1',
    state: MEMBER_STATE.WORKING,
    wakeMode: 'anything',
    lastReadSeq: 5,
    lastNudgedSeq: 10,
  });

  await service.markSessionStopped('ses-peer1', 'failed');
  const stopped = backend.roster(space).get('peer1');
  assert.equal(stopped.state, MEMBER_STATE.STOPPED);
  assert.equal(stopped.lastNudgedSeq, 5);
  assert.equal(stopped.wakeMode, 'mentions');
  assert.equal(stopped.waitSince, null);
  const unread = wakeEngine.unreadHead('ses-peer1');
  assert.ok(unread);
  assert.equal(unread.headSeq, 6);
  assert.equal(unread.seenSeq, 5);

  seedPeer(backend, space, 'peer2', {
    sessionID: 'ses-peer2',
    state: MEMBER_STATE.WAITING,
    wakeMode: 'anything',
    waitSince: 3,
    lastReadSeq: 5,
    lastNudgedSeq: 10,
  });
  await service.reconcileBoot();
  const booted = backend.roster(space).get('peer2');
  assert.equal(booted.state, MEMBER_STATE.STOPPED);
  assert.equal(booted.lastNudgedSeq, 5);
  assert.equal(booted.wakeMode, 'mentions');
  assert.equal(booted.waitSince, null);
  const bootUnread = wakeEngine.unreadHead('ses-peer2');
  assert.ok(bootUnread);
  assert.equal(bootUnread.seenSeq, 5);
});

test('reconcileBootSkipsMissingSpaceAndPluginSetupSurvivesFailure', async (t) => {
  const first = await setup(t);
  const originalList = first.backend.spaces.list.bind(first.backend.spaces);
  const originalGet = first.backend.spaces.get.bind(first.backend.spaces);
  first.backend.spaces.list = () => [
    ...originalList(),
    { id: 'sw-missing', state: 'open' },
  ];
  first.backend.spaces.get = (id) => {
    if (id === 'sw-missing') throw new StoreError('UNKNOWN_SPACE', { space: id });
    return originalGet(id);
  };
  const reconciled = await first.service.reconcileBoot();
  assert.equal(typeof reconciled.repaired, 'number');

  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-plugin-reconcile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = [];
  let backendListCalls = 0;
  const ctx = {
    location: { directory: root },
    tool: {
      transform: (callback) => {
        callback({
          add(tool) {
            tools.push(tool);
          },
        });
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: (callback) => {
        callback({ add() {} });
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async () => ({ dispose: async () => {} }),
    },
  };
  const diagnostics = createDiagnostics();
  const plugin = createSwarmPlugin({
    rootDir: root,
    definitions: [],
    backend: {
      spaces: {
        list: () => {
          backendListCalls += 1;
          throw new Error('reconcile boom');
        },
      },
      close: async () => {},
    },
    runtime: {
      async listPrimaryAgents() {
        return [];
      },
      peekPrimaryAgents() {
        return [];
      },
      async listModels() {
        return [];
      },
    },
    workspaceManager: {},
  }, { diagnostics });
  const cleanup = await plugin.setup(ctx);
  t.after(() => cleanup());
  // Lazy setup does not touch the backend or reconcile boot.
  assert.equal(backendListCalls, 0);
  assert.equal(diagnostics.list({ code: 'reconcile-failed' }).length, 0);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'post_message',
    'read_board',
    'swarm',
    'swarm_wait',
  ]);
  // Activation performs reconcileBoot; failure is recorded, not fatal.
  await cleanup.ensureReady();
  assert.ok(backendListCalls > 0);
  assert.equal(diagnostics.list({ code: 'reconcile-failed' }).length, 1);
});

test('wakeDispatchOrderIsPreservedWhenFirstDeliveryIsSlow', async (t) => {
  const order = [];
  let releaseFirst;
  let firstStartedResolve;
  const firstStarted = new Promise((resolve) => { firstStartedResolve = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const { backend, service, space } = await setup(t, {
    runtimeOverrides: {
      async wakeMember(target) {
        order.push(target.seq);
        if (target.seq === 1) {
          firstStartedResolve();
          await firstGate;
        }
      },
    },
  });
  seedPeer(backend, space, 'peer1', { sessionID: 'ses-peer1' });

  const first = service.postMessage(space, 'coordinator', { text: '@peer1 first' });
  await firstStarted;
  const second = service.postMessage(space, 'coordinator', { text: '@peer1 second' });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(order, [1], 'second wake must wait behind first dispatch');
  releaseFirst();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.seq, 1);
  assert.equal(secondResult.seq, 2);
  assert.deepEqual(order, [1, 2]);
});

test('slow workspace prepare does not block status or post_message', async (t) => {
  let releasePrepare;
  let prepareStartedResolve;
  const prepareStarted = new Promise((resolve) => { prepareStartedResolve = resolve; });
  const held = new Promise((resolve) => { releasePrepare = resolve; });
  const workspaceManager = {
    async prepare(input) {
      prepareStartedResolve();
      await held;
      return {
        mode: input.mode,
        path: `/tmp/ws/${input.name}`,
        branch: input.mode === 'inherit' ? null : `swarm/${input.space}/${input.name}`,
        rootDir: input.rootDir,
      };
    },
    async inspect() { return { dirty: false, unmerged: false, head: null }; },
    async cleanup() { return { removed: true }; },
  };
  const { service, space } = await setup(t, { workspaceManager });
  const addPromise = service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'slowpeer',
    brief: 'slow work',
    workspace: 'share',
  });
  await prepareStarted;
  const status = await service.swarm(space, 'coordinator', { action: 'status' });
  assert.equal(status.members.length, 1);
  const posted = await service.postMessage(space, 'coordinator', { text: 'still responsive' });
  assert.equal(typeof posted.seq, 'number');
  const read = await service.readBoard(space, 'coordinator', {});
  assert.equal(read.messages.some((message) => message.text === 'still responsive'), true);
  releasePrepare();
  const added = await addPromise;
  assert.equal(added.peers[0].name, 'slowpeer');
});

test('swarmWait returns interruptWarning when interruptTurn fails after park', async () => {
  const tools = [];
  const ctx = {
    tool: {
      transform: (callback) => {
        callback({ add(tool) { tools.push(tool); } });
      },
    },
    permission: { assert: async () => {} },
  };
  const boardService = {
    resolveSession: () => ({ space: 'sw-1', member: { name: 'builder', addedBy: 'coordinator' } }),
    swarmWait: async () => ({ parked: true }),
  };
  const runtime = {
    interruptTurn: async () => { throw new Error('interrupt unavailable'); },
  };
  registerTools(ctx, { boardService, runtime });
  const waitTool = tools.find((tool) => tool.name === 'swarm_wait');
  assert.ok(waitTool);
  const result = await waitTool.execute({ since: 0 }, { sessionID: 'ses-peer' });
  const parsed = JSON.parse(result.content);
  assert.equal(parsed.parked, true);
  assert.match(parsed.interruptWarning, /interrupt unavailable/);
});

test('reverse page scan finds mentions older than 50 messages', async (t) => {
  const { backend, wakeEngine, space } = await setup(t);
  backend.transaction(() => {
    for (let seq = 1; seq <= 140; seq += 1) {
      const mention = seq === 20 || seq === 70;
      backend.log(space).append({
        kind: 'POST',
        from: 'coordinator',
        text: mention ? `@peer1 ping ${seq}` : `plain ${seq}`,
        channel: 'main',
        time: 1000 + seq,
      });
    }
  });
  seedPeer(backend, space, 'peer1', {
    sessionID: 'ses-peer1',
    state: MEMBER_STATE.WORKING,
    lastReadSeq: 0,
    lastNudgedSeq: 0,
  });

  const member = backend.roster(space).get('peer1');
  const latest = findLatestUndeliveredCandidate(backend, space, member, 0, { mentionsOnly: true });
  assert.equal(latest.seq, 70);

  const stop = wakeEngine.parkOnStop(space, 'peer1');
  assert.equal(stop.parked, false);
  assert.equal(stop.target.seq, 70);
  assert.equal(stop.messages, undefined);
  assert.equal(backend.roster(space).get('peer1').lastNudgedSeq, 70);
});

test('noteAppend ignores CONTROL and BRIEF for unreadHead', async (t) => {
  const { backend, wakeEngine, space } = await setup(t);
  const headsCalls = [];
  const originalLog = backend.log.bind(backend);
  backend.log = (targetSpace) => {
    const store = originalLog(targetSpace);
    const originalHeads = store.channelHeads.bind(store);
    store.channelHeads = (...args) => {
      headsCalls.push(args);
      return originalHeads(...args);
    };
    return store;
  };

  backend.log(space).append({
    kind: 'POST',
    from: 'coordinator',
    text: 'seed',
    channel: 'main',
    time: 1000,
  });
  seedPeer(backend, space, 'peer1', { sessionID: 'ses-peer1', lastReadSeq: 1 });
  assert.equal(wakeEngine.unreadHead('ses-peer1'), null);
  assert.deepEqual(headsCalls[0], [{ kinds: ['POST'] }]);

  let spaceGetCalls = 0;
  const originalGet = backend.spaces.get.bind(backend.spaces);
  backend.spaces.get = (...args) => {
    spaceGetCalls += 1;
    return originalGet(...args);
  };

  const control = backend.log(space).append({
    kind: 'CONTROL',
    from: 'coordinator',
    text: 'channel control',
    channel: 'main',
    time: 1001,
  });
  wakeEngine.noteAppend(space, control);
  const brief = backend.log(space).append({
    kind: 'BRIEF',
    from: 'coordinator',
    text: '@peer1 brief',
    channel: 'main',
    time: 1002,
  });
  wakeEngine.noteAppend(space, brief);
  assert.equal(wakeEngine.unreadHead('ses-peer1'), null);
  assert.equal(spaceGetCalls, 0);

  const post = backend.log(space).append({
    kind: 'POST',
    from: 'coordinator',
    text: 'new post',
    channel: 'main',
    time: 1003,
  });
  wakeEngine.noteAppend(space, post);
  const unread = wakeEngine.unreadHead('ses-peer1');
  assert.ok(unread);
  assert.equal(unread.headSeq, post.seq);
  assert.equal(unread.seenSeq, 1);
  assert.equal(spaceGetCalls, 0);
});

test('postMessageEnqueuesWakeOutboxRowAndMarksDelivered', async (t) => {
  const { backend, service, space, records } = await setup(t);
  seedPeer(backend, space, 'peer1', { sessionID: 'ses-peer1' });
  records.woken.length = 0;
  const posted = await service.postMessage(space, 'coordinator', { text: '@peer1 hello' });
  assert.deepEqual(posted.woken, ['peer1']);
  const store = backend.deliveries(space);
  const delivered = store.listByState('delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].seq, posted.seq);
  assert.equal(delivered[0].memberId, 'peer1');
  assert.equal(delivered[0].deliveryKey, `msg:${posted.seq}`);
  assert.equal(delivered[0].payload.text, '@peer1 hello');
});

test('deliverWakeWithRetryClaimsAtomicallyPreventingDoubleDelivery', async (t) => {
  const { backend, space } = await setup(t);
  const store = backend.deliveries(space);
  store.enqueue({
    seq: 50,
    memberId: 'peer1',
    deliveryKey: 'msg:50',
    payload: { seq: 50 },
    now: 100,
  });
  let wakeCalls = 0;
  const options = {
    wakeMember: async () => { wakeCalls += 1; },
    recoverWakeFailure: async () => ({ retryTarget: null }),
    space,
    name: 'peer1',
    target: { name: 'peer1', sessionID: 'ses-atomic' },
    seq: 50,
    fallback: {},
    deliveries: store,
    deliveryKey: 'msg:50',
    lockOwner: 'worker-a',
  };
  const first = await deliverWakeWithRetry(options);
  const second = await deliverWakeWithRetry({ ...options, lockOwner: 'worker-b' });
  assert.equal(first.woken, true);
  assert.equal(second.woken, false);
  assert.equal(second.skipped, true);
  assert.equal(wakeCalls, 1);
  assert.equal(store.listByState('delivered').length, 1);
});

test('deliverWakeWithRetryUsesBoundedBackoffAndDeadLettersAfterMaxAttempts', async (t) => {
  const { backend, space } = await setup(t);
  const store = backend.deliveries(space);
  let nowValue = 1000;
  const clock = () => nowValue;
  store.enqueue({
    seq: 51,
    memberId: 'peer1',
    deliveryKey: 'msg:51',
    payload: { seq: 51 },
    now: 1000,
  });
  const common = {
    wakeMember: async () => { throw new Error('temporary network timeout'); },
    recoverWakeFailure: async () => ({ retryTarget: null }),
    space,
    name: 'peer1',
    target: { name: 'peer1', sessionID: 'ses-backoff' },
    seq: 51,
    fallback: {},
    deliveries: store,
    deliveryKey: 'msg:51',
    maxAttempts: 3,
    baseDelayMs: 100,
    circuitThreshold: 10,
    clock,
  };
  const first = await deliverWakeWithRetry(common);
  assert.equal(first.woken, false);
  let pending = store.listByState('pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempts, 1);
  assert.ok(pending[0].nextAttemptAt >= 1100, `nextAttemptAt ${pending[0].nextAttemptAt}`);
  assert.equal(store.listPending({ now: pending[0].nextAttemptAt - 1 }).length, 0);

  nowValue = pending[0].nextAttemptAt;
  const second = await deliverWakeWithRetry(common);
  assert.equal(second.woken, false);
  pending = store.listByState('pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempts, 2);
  assert.ok(pending[0].nextAttemptAt >= nowValue + 200);

  nowValue = pending[0].nextAttemptAt;
  const third = await deliverWakeWithRetry(common);
  assert.equal(third.woken, false);
  assert.equal(third.warning.dead, true);
  assert.equal(store.listByState('pending').length, 0);
  const dead = store.listByState('dead');
  assert.equal(dead.length, 1);
  assert.equal(dead[0].attempts, 3);
});

test('circuitBreakerTripsPerSessionAndDeadLettersFollowingDeliveries', async (t) => {
  const { backend, space } = await setup(t);
  const store = backend.deliveries(space);
  const breaker = createCircuitBreaker({ threshold: 3 });
  let nowValue = 2000;
  const clock = () => { nowValue += 1; return nowValue; };
  const wakeMember = async () => { throw new Error('ECONNRESET network down'); };
  const recoverWakeFailure = async () => ({ retryTarget: null });
  for (let i = 0; i < 3; i += 1) {
    const seq = 100 + i;
    store.enqueue({
      seq,
      memberId: 'peerX',
      deliveryKey: `msg:${seq}`,
      payload: { seq },
      now: nowValue,
    });
    const outcome = await deliverWakeWithRetry({
      wakeMember,
      recoverWakeFailure,
      space,
      name: 'peerX',
      target: { name: 'peerX', sessionID: 'ses-x' },
      seq,
      fallback: {},
      deliveries: store,
      deliveryKey: `msg:${seq}`,
      maxAttempts: 10,
      baseDelayMs: 10,
      circuitThreshold: 3,
      circuitBreaker: breaker,
      clock,
    });
    if (i < 2) assert.equal(outcome.warning.dead, undefined);
    else assert.equal(outcome.warning.dead, true);
  }
  assert.equal(breaker.isOpen('ses-x'), true);
  assert.equal(store.listByState('dead').length, 1);

  let wakeCalls = 0;
  store.enqueue({
    seq: 200,
    memberId: 'peerX',
    deliveryKey: 'msg:200',
    payload: { seq: 200 },
    now: nowValue,
  });
  const outcome = await deliverWakeWithRetry({
    wakeMember: async () => { wakeCalls += 1; },
    recoverWakeFailure,
    space,
    name: 'peerX',
    target: { name: 'peerX', sessionID: 'ses-x' },
    seq: 200,
    fallback: {},
    deliveries: store,
    deliveryKey: 'msg:200',
    maxAttempts: 10,
    circuitThreshold: 3,
    circuitBreaker: breaker,
    clock,
  });
  assert.equal(outcome.woken, false);
  assert.equal(outcome.warning.reason, 'circuit_open');
  assert.equal(wakeCalls, 0);
  assert.equal(store.listByState('dead').length, 2);
});

test('deliveryPumpDrainsDueRowsAndUnrefsTimer', async (t) => {
  const { backend, space } = await setup(t);
  seedPeer(backend, space, 'peer1', { sessionID: 'ses-pump-peer' });
  const store = backend.deliveries(space);
  store.enqueue({
    seq: 300,
    memberId: 'peer1',
    deliveryKey: 'msg:300',
    payload: { seq: 300, channel: 'main', from: 'coordinator', text: '@peer1 pump' },
    now: 1,
  });
  const woken = [];
  const pump = createDeliveryPump({
    backend,
    peerRuntime: { async wakeMember(target) { woken.push(target); } },
    recoverWakeFailure: async () => ({ retryTarget: null }),
    clock: () => 100000,
    circuitBreaker: createCircuitBreaker({ threshold: 3 }),
  });
  const summary = await pump.drainSpace(space);
  assert.equal(summary.delivered, 1);
  assert.equal(woken.length, 1);
  assert.equal(woken[0].name, 'peer1');
  assert.equal(store.listByState('delivered').length, 1);

  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let captured = null;
  globalThis.setInterval = (fn, ms) => {
    captured = {
      fn,
      ms,
      unrefed: false,
      cleared: false,
      unref() { this.unrefed = true; },
    };
    return captured;
  };
  globalThis.clearInterval = (timer) => {
    if (timer && typeof timer === 'object' && 'cleared' in timer) {
      timer.cleared = true;
      return;
    }
    originalClearInterval(timer);
  };
  try {
    const timed = createDeliveryPump({
      backend,
      peerRuntime: { async wakeMember() {} },
      recoverWakeFailure: async () => ({ retryTarget: null }),
      intervalMs: 1234,
    });
    timed.start();
    assert.equal(captured.ms, 1234);
    assert.equal(captured.unrefed, true);
    assert.equal(timed.running, true);
    timed.stop();
    assert.equal(captured.cleared, true);
    assert.equal(timed.running, false);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test('reconcileBootResetsDeliveriesReleasesTasksAndDrainsCleanup', async (t) => {
  const { backend, wakeEngine, space } = await setup(t);
  seedPeer(backend, space, 'stopped-peer', { sessionID: 'ses-stopped' });
  seedPeer(backend, space, 'gone-peer', {
    sessionID: 'ses-gone',
    killed: true,
    state: MEMBER_STATE.KILLED,
  });
  seedPeer(backend, space, 'fail-peer', {
    sessionID: 'ses-fail',
    killed: true,
    state: MEMBER_STATE.KILLED,
  });
  backend.roster(space).update('gone-peer', {
    cleanupState: 'pending',
    workspace: 'share',
    workspacePath: '/tmp/ws/gone',
  });
  backend.roster(space).update('fail-peer', {
    cleanupState: 'failed',
    cleanupError: 'old failure',
    workspace: 'share',
    workspacePath: '/tmp/ws/fail',
  });

  const taskStore = backend.tasks(space);
  const task = taskStore.create({ title: 'owned work', createdBy: 'coordinator' });
  const claimed = taskStore.claim(task.id, { member: 'stopped-peer' });
  assert.equal(claimed.status, 'in_progress');

  const store = backend.deliveries(space);
  store.enqueue({
    seq: 1,
    memberId: 'stopped-peer',
    deliveryKey: 'msg:999',
    payload: { seq: 999 },
    now: 1,
  });
  const locked = store.claimOne('msg:999', { now: 1, lockOwner: 'crashed-process' });
  assert.ok(locked);
  assert.equal(store.listByState('in_flight').length, 1);

  const cleaned = [];
  const workspaceManager = {
    async cleanup(input) {
      cleaned.push(input);
      if (input.name === 'fail-peer') throw new Error('cleanup boom');
      return { removed: true };
    },
  };
  const lifecycle = createBoardLifecycle({
    backend,
    wakeEngine,
    now: () => 5000,
    root: '/tmp/root',
    enqueue: async (_key, fn) => fn(),
    workspaceManager,
  });
  const result = await lifecycle.reconcileBoot();
  assert.ok(result.repaired >= 1);
  assert.equal(result.resetDeliveries, 1);
  assert.equal(result.releasedTasks, 1);
  assert.equal(result.cleanedWorkspaces, 1);

  const stopped = backend.roster(space).get('stopped-peer');
  assert.equal(stopped.state, MEMBER_STATE.STOPPED);
  assert.equal(backend.tasks(space).get(task.id).status, 'ready');
  assert.equal(backend.tasks(space).get(task.id).owner, null);
  assert.equal(store.listByState('in_flight').length, 0);
  assert.equal(store.listByState('pending').length, 1);
  assert.equal(backend.roster(space).get('gone-peer').cleanupState, 'done');
  const failed = backend.roster(space).get('fail-peer');
  assert.equal(failed.cleanupState, 'failed');
  assert.match(failed.cleanupError, /cleanup boom/);
  assert.equal(cleaned.length, 2);
});
