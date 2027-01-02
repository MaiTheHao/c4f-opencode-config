import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../../src/modules/swarm/core/board-service.js';
import { MEMBER_STATE } from '../../src/modules/swarm/contract/constants.js';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';

function createLimitedSpyLimiter() {
  return {
    check() {
      return true;
    },
  };
}

function createFakeWorkspace(records) {
  return {
    async prepare(input) {
      records?.prepare?.push(input);
      return {
        mode: input.mode,
        path: `/tmp/ws/${input.name}`,
        branch: input.mode === 'inherit' ? null : `swarm/${input.space}/${input.name}`,
        rootDir: input.rootDir,
      };
    },
    async inspect(input) {
      records?.inspect?.push(input);
      return { dirty: false, unmerged: false, head: 'abc123' };
    },
    async inspectDetailed(input) {
      records?.inspectDetailed?.push(input);
      return {
        dirty: false,
        unmerged: false,
        head: 'abc123',
        aheadCount: 2,
        changedFiles: ['src/a.js', 'src/b.js'],
        diffStat: ' 2 files changed, 4 insertions(+)',
        mergeable: true,
        conflictFiles: [],
      };
    },
    async cleanup(input) {
      records?.cleanup?.push(input);
      return { removed: true };
    },
  };
}

function createFakeRuntime(records) {
  return {
    async createPeerSession(input) {
      records.createPeerSession.push(input);
      return {
        sessionID: `ses-${input.name}-${records.createPeerSession.length}`,
        workspacePath: input.workspacePath ?? `/tmp/ws/${input.name}`,
      };
    },
    async briefPeer(input) {
      records.briefPeer.push(input);
    },
    async wakeMember() {},
    async sendPrompt() {},
    async interruptTurn(sessionID) {
      records.interruptTurn.push(sessionID);
    },
    async resolveModel() {
      return undefined;
    },
    async switchModel(input) {
      records.switchModel.push(input);
    },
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
  };
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-task-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let nowValue = 1000;
  const clock = () => {
    nowValue += 1;
    return nowValue;
  };
  const backend = createSqliteBoardBackend({ root, clock, limits: options.limits });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend, clock });
  const records = {
    prepare: [],
    createPeerSession: [],
    briefPeer: [],
    switchModel: [],
    interruptTurn: [],
    cleanup: [],
    inspect: [],
    inspectDetailed: [],
  };
  const workspaceManager = options.workspaceManager ?? createFakeWorkspace(records);
  const runtime = options.runtime ?? createFakeRuntime(records);
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager,
    rateLimiter: createLimitedSpyLimiter(),
    clock,
    rootDir: root,
    limits: options.limits,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  const space = started.space.id;
  return {
    root,
    backend,
    wakeEngine,
    workspaceManager,
    runtime,
    service,
    space,
    records,
    advance(ms) {
      nowValue += ms;
    },
  };
}

function seedPeer(backend, space, name, addedBy, options = {}) {
  backend.transaction(() => {
    backend.roster(space).put({
      name,
      sessionID: options.sessionID ?? `ses-${name}`,
      model: options.model ?? null,
      state: options.state ?? MEMBER_STATE.WORKING,
      killed: options.killed ?? false,
      addedBy,
      wakeMode: 'mentions',
      workspace: options.workspace ?? 'inherit',
      workspacePath: options.workspacePath ?? null,
      lastReadSeq: options.lastReadSeq ?? 0,
      lastNudgedSeq: options.lastNudgedSeq ?? 0,
    });
    backend.channels(space).subscribe('main', name, 0, { home: true });
  });
}

test('taskLifecycleAuthzClaimsReviewApprovalAndAutoUnblock', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator', { state: MEMBER_STATE.WAITING });
  seedPeer(backend, space, 'peer2', 'coordinator', { state: MEMBER_STATE.WAITING });

  // Owner creates a draft; peers may only create drafts and cannot accept.
  const created = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Build feature', accept: false },
  });
  const taskId = created.task.id;
  assert.equal(created.task.id, taskId);
  assert.equal(created.task.status, 'draft');
  assert.equal(created.task.createdBy, 'coordinator');

  await assert.rejects(
    service.swarm(space, 'peer1', {
      action: 'task',
      task_op: 'create',
      task: { title: 'Peer accepted', accept: true },
    }),
    (err) => err.code === 'OWNERSHIP_DENIED',
  );
  const peerDraft = await service.swarm(space, 'peer1', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Peer draft' },
  });
  assert.equal(peerDraft.task.status, 'draft');

  await assert.rejects(
    service.swarm(space, 'peer1', {
      action: 'task',
      task_op: 'accept',
      task: { id: taskId },
    }),
    (err) => err.code === 'OWNERSHIP_DENIED' && err.details?.reason === 'owner_only',
  );

  // Owner accepts -> ready; task-ready outbox entries target waiting peers.
  const accepted = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'accept',
    task: { id: taskId },
  });
  assert.equal(accepted.task.status, 'ready');
  const pendingRows = backend.deliveries(space).listByState('pending');
  assert.equal(pendingRows.length, 2);
  assert.deepEqual(
    pendingRows.map((row) => row.memberId).sort(),
    ['peer1', 'peer2'],
  );
  for (const row of pendingRows) {
    assert.equal(row.deliveryKey, `task:${taskId}:ready`);
    assert.equal(row.kind, 'task_ready');
    assert.deepEqual(row.payload, { taskId, title: 'Build feature' });
  }

  const downstream = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Downstream', depends_on: [taskId] },
  });
  assert.equal(downstream.task.status, 'pending');

  // Two peers race to claim: exactly one succeeds, the other gets TASK_CONFLICT.
  const race = await Promise.allSettled([
    service.swarm(space, 'peer1', { action: 'task', task_op: 'claim', task: { id: taskId } }),
    service.swarm(space, 'peer2', { action: 'task', task_op: 'claim', task: { id: taskId } }),
  ]);
  const fulfilled = race.filter((result) => result.status === 'fulfilled');
  const rejected = race.filter((result) => result.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'TASK_CONFLICT');
  const claimed = fulfilled[0].value.task;
  assert.equal(claimed.status, 'in_progress');
  const winner = claimed.owner;
  const loser = winner === 'peer1' ? 'peer2' : 'peer1';
  assert.ok(winner === 'peer1' || winner === 'peer2');

  // Peer completes to review; peers cannot approve.
  const review = await service.swarm(space, winner, {
    action: 'task',
    task_op: 'complete',
    task: { id: taskId, status: 'review' },
  });
  assert.equal(review.task.status, 'review');

  await assert.rejects(
    service.swarm(space, winner, {
      action: 'task',
      task_op: 'approve',
      task: { id: taskId },
    }),
    (err) => err.code === 'OWNERSHIP_DENIED' && err.details?.reason === 'owner_only',
  );

  // Owner rejects -> reopened to ready with the rejection reason recorded.
  const rejectedTask = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'reject',
    task: { id: taskId, reason: 'needs tests' },
  });
  assert.equal(rejectedTask.task.status, 'ready');
  assert.equal(rejectedTask.task.owner, null);
  assert.equal(rejectedTask.task.lastError, 'needs tests');

  // Peer re-claims and completes to review again; owner approves.
  const reclaimed = await service.swarm(space, loser, {
    action: 'task',
    task_op: 'claim',
    task: { id: taskId },
  });
  assert.equal(reclaimed.task.owner, loser);
  const reReview = await service.swarm(space, loser, {
    action: 'task',
    task_op: 'complete',
    task: { id: taskId, status: 'review' },
  });
  assert.equal(reReview.task.status, 'review');

  const approved = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'approve',
    task: { id: taskId },
  });
  assert.equal(approved.task.status, 'completed');
  assert.equal(approved.unblocked.length, 1);
  assert.equal(approved.unblocked[0].id, downstream.task.id);
  assert.equal(approved.unblocked[0].status, 'ready');
  assert.equal(backend.tasks(space).get(downstream.task.id).status, 'ready');

  const allPending = backend.deliveries(space).listByState('pending');
  assert.ok(
    allPending.some((row) => row.deliveryKey === `task:${downstream.task.id}:ready`),
    'downstream unblock enqueues a task_ready delivery',
  );

  // Service facade used by future local UIs works directly.
  const fetched = await service.tasks.get(space, 'coordinator', { id: taskId });
  assert.equal(fetched.task.status, 'completed');
});

test('upstreamFailAndCancelPropagateBlockedReasonToDependents', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator');

  const first = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Upstream' },
  });
  assert.equal(first.task.status, 'ready');
  const dependent = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Blocked by fail', depends_on: [first.task.id] },
  });
  assert.equal(dependent.task.status, 'pending');

  await service.swarm(space, 'peer1', {
    action: 'task',
    task_op: 'claim',
    task: { id: first.task.id },
  });
  const failed = await service.swarm(space, 'peer1', {
    action: 'task',
    task_op: 'fail',
    task: { id: first.task.id, reason: 'boom' },
  });
  assert.equal(failed.task.status, 'failed');
  assert.deepEqual(failed.blocked, [dependent.task.id]);
  assert.equal(
    backend.tasks(space).get(dependent.task.id).blockedReason,
    `upstream_failed:${first.task.id}`,
  );

  const cancelUpstream = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Cancel me' },
  });
  const cancelDependent = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Blocked by cancel', depends_on: [cancelUpstream.task.id] },
  });
  assert.equal(cancelDependent.task.status, 'pending');

  await assert.rejects(
    service.swarm(space, 'peer1', {
      action: 'task',
      task_op: 'cancel',
      task: { id: cancelUpstream.task.id },
    }),
    (err) => err.code === 'OWNERSHIP_DENIED' && err.details?.reason === 'owner_only',
  );

  const cancelled = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'cancel',
    task: { id: cancelUpstream.task.id, reason: 'obsolete' },
  });
  assert.equal(cancelled.task.status, 'cancelled');
  assert.deepEqual(cancelled.blocked, [cancelDependent.task.id]);
  assert.equal(
    backend.tasks(space).get(cancelDependent.task.id).blockedReason,
    `upstream_cancelled:${cancelUpstream.task.id}`,
  );
});

test('inspectReturnsDetailedDiffAndMergeabilityAndFallsBackForMinimalMocks', async (t) => {
  const { backend, service, space, records } = await setup(t);
  seedPeer(backend, space, 'builder', 'coordinator', {
    workspace: 'share',
    workspacePath: '/tmp/ws/builder',
  });

  const inspected = await service.swarm(space, 'coordinator', {
    action: 'inspect',
    name: 'builder',
  });
  assert.equal(inspected.space, space);
  assert.equal(inspected.targets.length, 1);
  const target = inspected.targets[0];
  assert.equal(target.name, 'builder');
  assert.equal(target.workspace, 'share');
  assert.equal(target.workspacePath, '/tmp/ws/builder');
  assert.equal(target.branch, `swarm/${space}/builder`);
  assert.equal(target.aheadCount, 2);
  assert.deepEqual(target.changedFiles, ['src/a.js', 'src/b.js']);
  assert.match(target.diffStat, /2 files changed/);
  assert.equal(target.mergeable, true);
  assert.deepEqual(target.conflictFiles, []);
  assert.equal(records.inspectDetailed.length, 1);
  assert.equal(records.inspect.length, 0);

  await assert.rejects(
    service.swarm(space, 'coordinator', { action: 'inspect', name: 'ghost' }),
    (err) => err.code === 'UNKNOWN_TARGET',
  );

  // Minimal workspaceManager without inspectDetailed falls back to inspect().
  const fallback = await setup(t, {
    workspaceManager: {
      async prepare(input) {
        return {
          mode: input.mode,
          path: `/tmp/fallback/${input.name}`,
          branch: input.mode === 'inherit' ? null : `swarm/${input.space}/${input.name}`,
          rootDir: input.rootDir,
        };
      },
      async inspect() {
        return { dirty: true, unmerged: false, head: 'def456' };
      },
      async cleanup() {
        return { removed: true };
      },
    },
  });
  seedPeer(fallback.backend, fallback.space, 'builder', 'coordinator', {
    workspace: 'share',
    workspacePath: '/tmp/fallback/builder',
  });
  const fallbackResult = await fallback.service.swarm(fallback.space, 'coordinator', {
    action: 'inspect',
    name: 'builder',
  });
  assert.equal(fallbackResult.targets.length, 1);
  assert.equal(fallbackResult.targets[0].name, 'builder');
  assert.equal(fallbackResult.targets[0].dirty, true);
  assert.equal(fallbackResult.targets[0].head, 'def456');
  assert.equal(fallbackResult.targets[0].branch, `swarm/${fallback.space}/builder`);
});

test('statusIncludesTasksDeliveriesAndStallWarningsOnlyWhenApplicable', async (t) => {
  const { backend, service, space, advance } = await setup(t);

  const empty = await service.swarm(space, 'coordinator', { action: 'status' });
  assert.equal('tasks' in empty, false);
  assert.equal('deliveries' in empty, false);
  assert.equal(empty.members.find((m) => m.name === 'coordinator').stalled, false);
  const emptyText = prompts.statusText(empty);
  assert.doesNotMatch(emptyText, /\*\*Tasks\*\*/);
  assert.doesNotMatch(emptyText, /\*\*Warning\*\*/);

  seedPeer(backend, space, 'peer1', 'coordinator', { state: MEMBER_STATE.WAITING });

  const draft = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Draft work', accept: false },
  });
  const draftStatus = await service.swarm(space, 'coordinator', { action: 'status' });
  assert.equal(draftStatus.tasks.total, 1);
  assert.equal(draftStatus.tasks.draft, 1);
  assert.equal('deliveries' in draftStatus, false);
  assert.match(prompts.statusText(draftStatus), /\*\*Tasks\*\* 1 total \(draft: 1\)/);

  await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'accept',
    task: { id: draft.task.id },
  });
  const readyStatus = await service.swarm(space, 'coordinator', { action: 'status' });
  assert.equal(readyStatus.tasks.ready, 1);
  assert.equal(readyStatus.deliveries.pending, 1);
  const readyText = prompts.statusText(readyStatus);
  assert.match(readyText, /\*\*Tasks\*\* 1 total \(ready: 1\)/);
  assert.match(readyText, /\*\*Warning\*\* .*pending deliveries: 1/);

  // Advance past the 5-minute default stall threshold while the owner works.
  advance(400000);
  const stalledStatus = await service.swarm(space, 'coordinator', { action: 'status' });
  const coordinator = stalledStatus.members.find((m) => m.name === 'coordinator');
  assert.equal(coordinator.stalled, true);
  assert.equal(
    stalledStatus.members.find((m) => m.name === 'peer1').stalled,
    false,
    'waiting members are idle, not stalled',
  );
  assert.match(prompts.statusText(stalledStatus), /stalled: @coordinator/);
});
