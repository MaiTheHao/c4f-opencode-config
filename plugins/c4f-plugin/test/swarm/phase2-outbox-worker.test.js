import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../../src/modules/swarm/core/board-service.js';
import {
  createCircuitBreaker,
  createDeliveryPump,
  formatTaskReadyWakeText,
} from '../../src/modules/swarm/core/wake-dispatch.js';
import { MEMBER_STATE } from '../../src/modules/swarm/contract/constants.js';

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
    async listModels() { return []; },
    async listPrimaryAgents() { return []; },
    peekPrimaryAgents() { return []; },
    async resolveAgentId(requested) { return requested; },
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
    async inspect() { return { dirty: false, unmerged: false, head: null }; },
    async cleanup() { return { removed: true }; },
  };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-outbox-worker-'));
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
  const runtime = createFakeRuntime(records);
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager: createFakeWorkspace(records),
    rateLimiter: { check() { return true; } },
    clock,
    rootDir: root,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  return { backend, wakeEngine, service, space: started.space.id, records };
}

function seedPeer(backend, space, name, options = {}) {
  backend.transaction(() => {
    backend.roster(space).put({
      name,
      sessionID: options.sessionID ?? `ses-${space}-${name}`,
      model: options.model ?? null,
      wakeMode: options.wakeMode ?? 'mentions',
      state: options.state ?? MEMBER_STATE.WAITING,
      waitSince: options.waitSince ?? null,
      lastReadSeq: options.lastReadSeq ?? 0,
      lastNudgedSeq: options.lastNudgedSeq ?? 0,
      killed: options.killed ?? false,
      addedBy: options.addedBy ?? 'coordinator',
      workspace: options.workspace ?? 'inherit',
      workspacePath: options.workspacePath ?? null,
    });
    backend.channels(space).subscribe('main', name, 0, { home: true });
  });
}

function createReadyTask(backend, space, title = 'Build feature') {
  return backend.tasks(space).create({ title, createdBy: 'coordinator' });
}

test('deliveryPump drains task_ready outbox row into actionable claim wake', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', { state: MEMBER_STATE.WAITING });
  const task = createReadyTask(backend, space, 'Ship worker');
  assert.equal(task.status, 'ready');
  const store = backend.deliveries(space);
  const row = store.enqueue({
    seq: null,
    deliveryKey: `task:${task.id}:ready`,
    memberId: 'peer1',
    kind: 'task_ready',
    payload: { taskId: task.id, title: task.title },
    now: 1,
  });
  assert.equal(row.seq, null);
  assert.equal(row.kind, 'task_ready');

  const woken = [];
  const pump = createDeliveryPump({
    backend,
    peerRuntime: {
      async wakeMember(target) { woken.push(target); },
    },
    recoverWakeFailure: service.recoverWakeFailure,
    clock: () => 100000,
  });
  const summary = await pump.drainSpace(space);
  assert.equal(summary.delivered, 1);
  assert.equal(summary.skipped, 0);
  assert.equal(woken.length, 1);
  const target = woken[0];
  assert.equal(target.name, 'peer1');
  assert.equal(target.sessionID, `ses-${space}-peer1`);
  assert.equal(target.space, space);
  assert.equal(target.seq, 0);
  assert.equal(target.channel, 'main');
  assert.equal(target.from, 'coordinator');
  assert.equal(target.delivery, 'steer');
  assert.equal(target.kind, 'task_ready');
  assert.equal(target.taskId, task.id);
  assert.equal(target.text, formatTaskReadyWakeText({
    space,
    taskId: task.id,
    title: 'Ship worker',
  }));
  assert.match(target.text, new RegExp(`^\\[task_ready\\] Task ${task.id}: Ship worker is now ready on space ${space}\\.`));
  assert.match(target.text, new RegExp(`swarm\\{action:"task", task_op:"claim", task:\\{id:"${task.id}"\\}\\}`));
  assert.equal(target.previous.name, 'peer1');

  const delivered = store.listByState('delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].deliveryKey, `task:${task.id}:ready`);
  assert.equal(delivered[0].kind, 'task_ready');
  assert.equal(store.listByState('pending').length, 0);
});

test('deliveryPump marks stale task_ready rows delivered without waking', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', { state: MEMBER_STATE.WAITING });
  seedPeer(backend, space, 'peer2', { state: MEMBER_STATE.WAITING });
  const claimedTask = createReadyTask(backend, space, 'Already claimed');
  const cancelledTask = createReadyTask(backend, space, 'Already cancelled');
  backend.tasks(space).claim(claimedTask.id, { member: 'peer2' });
  backend.tasks(space).cancel(cancelledTask.id, { actor: 'coordinator' });
  assert.equal(backend.tasks(space).get(claimedTask.id).status, 'in_progress');
  assert.equal(backend.tasks(space).get(cancelledTask.id).status, 'cancelled');

  const store = backend.deliveries(space);
  store.enqueue({
    seq: null,
    deliveryKey: `task:${claimedTask.id}:ready`,
    memberId: 'peer1',
    kind: 'task_ready',
    payload: { taskId: claimedTask.id, title: claimedTask.title },
    now: 1,
  });
  store.enqueue({
    seq: null,
    deliveryKey: `task:${cancelledTask.id}:ready`,
    memberId: 'peer2',
    kind: 'task_ready',
    payload: { taskId: cancelledTask.id, title: cancelledTask.title },
    now: 1,
  });

  const woken = [];
  const pump = createDeliveryPump({
    backend,
    peerRuntime: {
      async wakeMember(target) { woken.push(target); },
    },
    recoverWakeFailure: service.recoverWakeFailure,
    clock: () => 100000,
  });
  const summary = await pump.drainSpace(space);
  assert.equal(woken.length, 0, 'stale task_ready rows must not wake peers');
  assert.equal(summary.delivered, 0);
  assert.equal(summary.skipped, 2);
  assert.equal(summary.obsolete, 2);
  assert.equal(summary.dead, 0);
  assert.equal(store.listByState('pending').length, 0);
  assert.equal(store.listByState('dead').length, 0);
  assert.equal(store.listByState('delivered').length, 2);
});

test('retryDeadLetters resets circuit breaker, requeues, and delivers', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', { sessionID: 'ses-retry-peer', state: MEMBER_STATE.WAITING });
  const task = createReadyTask(backend, space, 'Retryable task');
  const store = backend.deliveries(space);
  store.enqueue({
    seq: null,
    deliveryKey: `task:${task.id}:ready`,
    memberId: 'peer1',
    kind: 'task_ready',
    payload: { taskId: task.id, title: task.title },
    now: 1,
  });

  let shouldFail = true;
  const woken = [];
  const breaker = createCircuitBreaker({ threshold: 1 });
  const pump = createDeliveryPump({
    backend,
    peerRuntime: {
      async wakeMember(target) {
        woken.push(target);
        if (shouldFail) throw new Error('ECONNRESET network down');
      },
    },
    recoverWakeFailure: service.recoverWakeFailure,
    clock: () => 100000,
    circuitThreshold: 1,
    circuitBreaker: breaker,
  });

  const failed = await pump.drainSpace(space);
  assert.equal(failed.dead, 1);
  assert.equal(failed.delivered, 0);
  assert.equal(woken.length, 1);
  assert.equal(store.listByState('dead').length, 1);
  assert.equal(breaker.isOpen('ses-retry-peer'), true);

  shouldFail = false;
  const retried = await pump.retryDeadLetters(space);
  assert.equal(retried.requeued, 1);
  assert.equal(retried.delivered, 1);
  assert.equal(retried.dead, 0);
  assert.equal(breaker.isOpen('ses-retry-peer'), false);
  assert.equal(woken.length, 2);
  assert.equal(store.listByState('dead').length, 0);
  assert.equal(store.listByState('pending').length, 0);
  const delivered = store.listByState('delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].attempts, 0);
  assert.equal(delivered[0].lastError, null);
});

test('retryDeadLetters skips obsolete dead task_ready rows', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', { sessionID: 'ses-stale-dead', state: MEMBER_STATE.WAITING });
  const task = createReadyTask(backend, space, 'Stale dead task');
  const store = backend.deliveries(space);
  store.enqueue({
    seq: null,
    deliveryKey: `task:${task.id}:ready`,
    memberId: 'peer1',
    kind: 'task_ready',
    payload: { taskId: task.id, title: task.title },
    now: 1,
  });

  let shouldFail = true;
  const woken = [];
  const pump = createDeliveryPump({
    backend,
    peerRuntime: {
      async wakeMember(target) {
        woken.push(target);
        if (shouldFail) throw new Error('ECONNRESET network down');
      },
    },
    recoverWakeFailure: service.recoverWakeFailure,
    clock: () => 100000,
    circuitThreshold: 1,
    circuitBreaker: createCircuitBreaker({ threshold: 1 }),
  });

  await pump.drainSpace(space);
  assert.equal(store.listByState('dead').length, 1);
  assert.equal(woken.length, 1);

  backend.tasks(space).claim(task.id, { member: 'peer2' });
  shouldFail = false;
  const retried = await pump.retryDeadLetters(space);
  assert.equal(retried.requeued, 0);
  assert.equal(retried.skipped, 1);
  assert.equal(retried.obsolete, 1);
  assert.equal(woken.length, 1, 'obsolete dead letter must not wake');
  assert.equal(store.listByState('pending').length, 0);
  assert.equal(store.listByState('dead').length, 0);
  assert.equal(store.listByState('delivered').length, 1);
});

test('task_ready failure with seq null does not corrupt lastNudgedSeq or throw', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', {
    sessionID: 'ses-null-seq',
    state: MEMBER_STATE.WORKING,
    lastReadSeq: 3,
    lastNudgedSeq: 7,
  });
  const task = createReadyTask(backend, space, 'Null seq task');
  const store = backend.deliveries(space);
  store.enqueue({
    seq: null,
    deliveryKey: `task:${task.id}:ready`,
    memberId: 'peer1',
    kind: 'task_ready',
    payload: { taskId: task.id, title: task.title },
    now: 1,
  });

  const seenRecoverySeqs = [];
  const pump = createDeliveryPump({
    backend,
    peerRuntime: {
      async wakeMember() {
        throw new Error('ECONNRESET network down');
      },
    },
    recoverWakeFailure: async (sp, name, opts) => {
      seenRecoverySeqs.push(opts.seq);
      return service.recoverWakeFailure(sp, name, opts);
    },
    clock: () => 100000,
    maxAttempts: 1,
  });
  const summary = await pump.drainSpace(space);
  assert.equal(summary.dead, 1);
  assert.equal(summary.failed, 0);
  assert.deepEqual(seenRecoverySeqs, [null]);
  const member = backend.roster(space).get('peer1');
  assert.equal(member.lastNudgedSeq, 7);
  assert.equal(Number.isFinite(member.lastNudgedSeq), true);
  assert.equal(member.state, MEMBER_STATE.WORKING);
  const dead = store.listByState('dead');
  assert.equal(dead.length, 1);
  assert.equal(dead[0].seq, null);
  assert.equal(dead[0].attempts, 1);
});
