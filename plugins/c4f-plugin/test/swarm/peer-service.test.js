import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../../src/modules/swarm/core/board-service.js';
import { BusError } from '../../src/modules/swarm/contract/domain-errors.js';
import { MEMBER_STATE } from '../../src/modules/swarm/contract/constants.js';

function createSpyLimiter({ limited = [] } = {}) {
  const calls = [];
  const counts = new Map();
  const limitedSet = new Set(limited);
  return {
    calls,
    counts,
    limited: limitedSet,
    check(key) {
      calls.push(key);
      if (limitedSet.has(key)) {
        throw new BusError('RATE_LIMITED', { retryAfterMs: 1000 });
      }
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
    async inspect() {
      return { dirty: false, unmerged: false, head: null };
    },
    async cleanup() {
      return { removed: true };
    },
  };
}

function createFakeRuntime(records, overrides = {}) {
  const knownAgents = new Map([
    ['swarm/builder', 'swarm/builder'],
    ['slaves/builder', 'slaves/builder'],
  ]);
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
    async interruptTurn() {},
    async listModels() {
      return [];
    },
    async listPrimaryAgents() {
      return [
        { id: 'swarm/builder', name: 'Builder', description: 'Builds', mode: 'primary', hidden: false, source: 'swarm' },
        { id: 'slaves/builder', name: 'Native Builder', description: 'Native', mode: 'all', hidden: false, source: 'native' },
      ];
    },
    peekPrimaryAgents() {
      return [];
    },
    async resolveAgentId(requested) {
      const value = typeof requested === 'string' ? requested.trim() : '';
      if (!value || !knownAgents.has(value)) {
        throw new BusError('INVALID_ACTION', { field: 'agent', agent: requested });
      }
      return knownAgents.get(value);
    },
    ...overrides,
  };
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let nowValue = 1000;
  const clock = () => {
    nowValue += 1;
    return nowValue;
  };
  const backend = createSqliteBoardBackend({ root, clock, limits: options.limits });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend, clock });
  const records = { prepare: [], createPeerSession: [], briefPeer: [] };
  const workspaceManager = options.workspaceManager ?? createFakeWorkspace(records);
  const runtime = options.runtime ?? createFakeRuntime(records, options.runtimeOverrides);
  const rateLimiter = options.rateLimiter ?? createSpyLimiter();
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager,
    rateLimiter,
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
    rateLimiter,
    service,
    space,
    records,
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

async function expectCode(promise, code, detailsCheck) {
  await assert.rejects(promise, (err) => {
    if (err?.code !== code) return false;
    if (detailsCheck) return detailsCheck(err);
    return true;
  });
}

test('ownerAndParentAuthorityMatrix', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'parent', 'coordinator');
  seedPeer(backend, space, 'kid', 'parent');
  seedPeer(backend, space, 'grandkid', 'kid');
  seedPeer(backend, space, 'sibling', 'coordinator');

  // Any live peer may add; owner add defaults to ['main'].
  const ownerAdd = await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'owneradd',
    brief: 'owner add',
  });
  assert.equal(ownerAdd.peers.length, 1);
  assert.deepEqual(ownerAdd.peers[0].channels, ['main']);
  assert.deepEqual(
    backend.channels(space).listForMember('owneradd').map((sub) => sub.channel),
    ['main'],
  );
  const parentAdd = await service.swarm(space, 'parent', {
    action: 'add',
    name: 'child2',
    brief: 'child add',
  });
  assert.equal(parentAdd.peers.length, 1);
  assert.equal(backend.roster(space).get('child2').addedBy, 'parent');

  // Title owner only.
  await service.swarm(space, 'coordinator', { action: 'title', title: 'Swarm' });
  await expectCode(
    service.swarm(space, 'parent', { action: 'title', title: 'Nope' }),
    'OWNERSHIP_DENIED',
    (err) => err.details?.reason === 'owner_only',
  );

  // Model single-target matrix.
  const modeledDirect = await service.swarm(space, 'parent', {
    action: 'model',
    name: 'kid',
    model: 'openai/gpt-5',
  });
  assert.deepEqual(modeledDirect.updated, ['kid']);
  await expectCode(
    service.swarm(space, 'parent', { action: 'model', name: 'grandkid', model: 'openai/gpt-5' }),
    'OWNERSHIP_DENIED',
  );
  await expectCode(
    service.swarm(space, 'parent', { action: 'model', name: 'sibling', model: 'openai/gpt-5' }),
    'OWNERSHIP_DENIED',
  );
  await expectCode(
    service.swarm(space, 'parent', { action: 'model', name: 'coordinator', model: 'openai/gpt-5' }),
    'OWNERSHIP_DENIED',
  );
  await expectCode(
    service.swarm(space, 'coordinator', { action: 'model', name: 'coordinator', model: 'openai/gpt-5' }),
    'OWNERSHIP_DENIED',
  );
  const modeledSelf = await service.swarm(space, 'parent', {
    action: 'model',
    name: 'parent',
    model: 'openai/gpt-5',
  });
  assert.deepEqual(modeledSelf.updated, ['parent']);
  const modeledOwner = await service.swarm(space, 'coordinator', {
    action: 'model',
    name: 'sibling',
    model: 'openai/gpt-5',
  });
  assert.deepEqual(modeledOwner.updated, ['sibling']);

  // Channel create/subscribe/unsubscribe matrix.
  await service.swarm(space, 'parent', { action: 'channel', op: 'create', channel: 'ops' });
  await service.swarm(space, 'parent', { action: 'channel', op: 'subscribe', channel: 'ops', name: 'parent' });
  await service.swarm(space, 'parent', { action: 'channel', op: 'subscribe', channel: 'ops', name: 'kid' });
  await expectCode(
    service.swarm(space, 'parent', { action: 'channel', op: 'subscribe', channel: 'ops', name: 'grandkid' }),
    'OWNERSHIP_DENIED',
  );
  await expectCode(
    service.swarm(space, 'parent', { action: 'channel', op: 'subscribe', channel: 'ops', name: 'sibling' }),
    'OWNERSHIP_DENIED',
  );
  await service.swarm(space, 'coordinator', { action: 'channel', op: 'subscribe', channel: 'ops', name: 'sibling' });
  await service.swarm(space, 'parent', { action: 'channel', op: 'unsubscribe', channel: 'ops', name: 'kid' });
  await expectCode(
    service.swarm(space, 'kid', { action: 'channel', op: 'unsubscribe', channel: 'ops', name: 'parent' }),
    'OWNERSHIP_DENIED',
  );
  await service.swarm(space, 'coordinator', { action: 'channel', op: 'unsubscribe', channel: 'ops', name: 'sibling' });

  // Channel archive: creator or owner; system channel only owner.
  await service.swarm(space, 'parent', { action: 'channel', op: 'create', channel: 'byparent' });
  await expectCode(
    service.swarm(space, 'sibling', { action: 'channel', op: 'archive', channel: 'byparent' }),
    'OWNERSHIP_DENIED',
  );
  await service.swarm(space, 'parent', { action: 'channel', op: 'archive', channel: 'byparent' });
  await service.swarm(space, 'parent', { action: 'channel', op: 'create', channel: 'ownerarch' });
  await service.swarm(space, 'coordinator', { action: 'channel', op: 'archive', channel: 'ownerarch' });
  backend.transaction(() => {
    backend.channels(space).create('syschan', { createdBy: null });
  });
  await expectCode(
    service.swarm(space, 'parent', { action: 'channel', op: 'archive', channel: 'syschan' }),
    'OWNERSHIP_DENIED',
  );
  await service.swarm(space, 'coordinator', { action: 'channel', op: 'archive', channel: 'syschan' });

  // Kill matrix.
  await expectCode(
    service.swarm(space, 'parent', { action: 'kill', name: 'grandkid' }),
    'OWNERSHIP_DENIED',
  );
  await expectCode(
    service.swarm(space, 'parent', { action: 'kill', name: 'sibling' }),
    'OWNERSHIP_DENIED',
  );
  await expectCode(
    service.swarm(space, 'parent', { action: 'kill', name: 'parent' }),
    'FORBIDDEN',
    (err) => err.details?.reason === 'self',
  );
  await expectCode(
    service.swarm(space, 'parent', { action: 'kill', name: 'coordinator' }),
    'FORBIDDEN',
    (err) => err.details?.reason === 'coordinator',
  );
  await expectCode(
    service.swarm(space, 'coordinator', { action: 'kill', name: 'coordinator' }),
    'FORBIDDEN',
    (err) => err.details?.reason === 'coordinator',
  );
  const killedChild = await service.swarm(space, 'parent', { action: 'kill', name: 'kid' });
  assert.deepEqual(killedChild.killed, ['kid']);
  const killedSibling = await service.swarm(space, 'coordinator', { action: 'kill', name: 'sibling' });
  assert.deepEqual(killedSibling.killed, ['sibling']);
});

test('modelAllScopes', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator');
  seedPeer(backend, space, 'child', 'peer1');
  seedPeer(backend, space, 'grandchild', 'child');
  seedPeer(backend, space, 'sibling', 'coordinator');

  const peerAll = await service.swarm(space, 'peer1', {
    action: 'model',
    all: true,
    model: 'openai/gpt-5',
  });
  assert.deepEqual([...peerAll.updated].sort(), ['child', 'grandchild', 'peer1']);
  assert.equal(backend.roster(space).get('coordinator').model, null);
  assert.equal(backend.roster(space).get('sibling').model, null);
  assert.equal(backend.roster(space).get('grandchild').model, 'openai/gpt-5');

  const ownerAll = await service.swarm(space, 'coordinator', {
    action: 'model',
    all: true,
    model: 'openai/gpt-4.1',
  });
  assert.deepEqual([...ownerAll.updated].sort(), ['child', 'grandchild', 'peer1', 'sibling']);
  assert.equal(backend.roster(space).get('coordinator').model, null);
  assert.equal(backend.roster(space).get('sibling').model, 'openai/gpt-4.1');
});

test('closeGuardAndOwnerOnly', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator');
  await expectCode(
    service.closeSpace(space, 'peer1'),
    'OWNERSHIP_DENIED',
    (err) => err.details?.reason === 'owner_only',
  );
  await assert.rejects(
    () => service.closeSpace(space, 'coordinator'),
    (err) => err.code === 'FORBIDDEN' && /Kill all live peers before closing the space/.test(err.message),
  );
  await service.swarm(space, 'coordinator', { action: 'kill', name: 'peer1' });
  const closed = await service.closeSpace(space, 'coordinator');
  assert.equal(closed.state, 'closed');
});

test('swarmWaitOwnerDeniedPeerAllowed', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator');
  await assert.rejects(
    () => service.swarmWait(space, 'coordinator', { since: 0 }),
    (err) => err.code === 'FORBIDDEN' && /Answer the user directly/.test(err.message),
  );
  const parked = await service.swarmWait(space, 'peer1', { since: 0 });
  assert.equal(parked.parked, true);
});

test('killReturnsOrphanedHelpersWithoutCascade', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'parent', 'coordinator', { state: MEMBER_STATE.STOPPED });
  seedPeer(backend, space, 'kid', 'parent', { state: MEMBER_STATE.STOPPED });
  const result = await service.swarm(space, 'coordinator', { action: 'kill', name: 'parent' });
  assert.deepEqual(result.killed, ['parent']);
  assert.deepEqual(result.orphanedHelpers, ['kid']);
  const kid = backend.roster(space).get('kid');
  assert.equal(kid.killed, false);

  const posted = await service.postMessage(space, 'kid', { text: '@parent status?' });
  assert.equal(posted.warnings.some((warning) => (
    warning.mention === 'parent'
    && warning.reason === 'killed'
    && warning.escalatedTo === 'coordinator'
  )), true);

  const killedKid = await service.swarm(space, 'coordinator', { action: 'kill', name: 'kid' });
  assert.deepEqual(killedKid.killed, ['kid']);
});

test('swarmAddResolvesAgentBeforePrepare', async (t) => {
  const { backend, service, space, records } = await setup(t);
  await expectCode(
    service.swarm(space, 'coordinator', {
      action: 'add',
      name: 'badone',
      brief: 'bad agent',
      agent: 'does/not-exist',
    }),
    'INVALID_ACTION',
    (err) => err.details?.field === 'agent',
  );
  assert.equal(records.prepare.length, 0);
  assert.equal(records.createPeerSession.length, 0);
  assert.equal(backend.roster(space).get('badone'), null);

  const added = await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'builder',
    brief: 'build it',
    agent: 'swarm/builder',
  });
  assert.equal('workers' in added, false);
  assert.equal(Array.isArray(added.peers), true);
  assert.equal(added.peers.length, 1);
  assert.equal(added.peers[0].agent, 'swarm/builder');
  assert.equal(records.createPeerSession.length, 1);
  assert.equal(records.createPeerSession[0].agent, 'swarm/builder');
  assert.equal(records.briefPeer.length, 1);
  assert.equal(records.briefPeer[0].from, 'coordinator');
  const member = backend.roster(space).get('builder');
  assert.equal('role' in member, false);
  assert.equal(member.addedBy, 'coordinator');
  const brief = backend.log(space).readFiltered({ channels: ['main'] }).find((message) => message.kind === 'BRIEF');
  assert.equal(brief.from, 'coordinator');
});

test('postWakesTargetsWithSteerDelivery', async (t) => {
  const wakeCalls = [];
  const { backend, service, space } = await setup(t, {
    runtimeOverrides: {
      wakeMember: async (target) => {
        wakeCalls.push(target);
      },
    },
  });
  seedPeer(backend, space, 'waiting', 'coordinator', { state: MEMBER_STATE.WAITING });
  seedPeer(backend, space, 'working', 'coordinator', { state: MEMBER_STATE.WORKING });

  await service.postMessage(space, 'coordinator', { text: '@waiting ping' });
  await service.postMessage(space, 'coordinator', { text: '@working ping' });
  assert.deepEqual(wakeCalls.map((target) => target.name), ['waiting', 'working']);
  assert.deepEqual(wakeCalls.map((target) => target.delivery), ['steer', 'steer']);
});

test('postAllOnlyOwnerWithSeparateBucket', async (t) => {
  const rateLimiter = createSpyLimiter();
  const { backend, service, space } = await setup(t, { rateLimiter });
  seedPeer(backend, space, 'peer1', 'coordinator');
  seedPeer(backend, space, 'group-1', 'coordinator');
  seedPeer(backend, space, 'group-2', 'coordinator');

  const beforeSeq = backend.log(space).lastSeq();
  await expectCode(
    service.postMessage(space, 'peer1', { text: '@all hello everyone' }),
    'FORBIDDEN',
    (err) => err.details?.reason === 'broadcast_all',
  );
  assert.equal(backend.log(space).lastSeq(), beforeSeq);
  assert.equal(rateLimiter.calls.length, 0);

  rateLimiter.resetCalls();
  await service.postMessage(space, 'coordinator', { text: '@all owner broadcast' });
  assert.deepEqual(rateLimiter.calls, ['coordinator:all', 'coordinator']);

  rateLimiter.resetCalls();
  rateLimiter.resetCounts();
  rateLimiter.limited.add('coordinator:all');
  await expectCode(
    service.postMessage(space, 'coordinator', { text: '@all limited' }),
    'RATE_LIMITED',
  );
  assert.deepEqual(rateLimiter.calls, ['coordinator:all']);
  assert.equal(rateLimiter.counts.has('coordinator'), false);
  rateLimiter.limited.delete('coordinator:all');

  rateLimiter.resetCalls();
  await service.postMessage(space, 'coordinator', { text: 'normal post' });
  assert.deepEqual(rateLimiter.calls, ['coordinator']);

  rateLimiter.resetCalls();
  await service.postMessage(space, 'peer1', { text: '@coordinator ping' });
  await service.postMessage(space, 'peer1', { text: '@group hello group' });
  assert.deepEqual(rateLimiter.calls, ['peer1', 'peer1']);
});

test('isSpaceOpenReflectsState', async (t) => {
  const { service, space } = await setup(t);
  assert.equal(service.isSpaceOpen(space), true);
  assert.equal(service.isSpaceOpen('sw-missing'), false);
  await service.closeSpace(space, 'coordinator');
  assert.equal(service.isSpaceOpen(space), false);
});

test('swarmPrimaryAgentsIncludesSource', async (t) => {
  const { service, space } = await setup(t);
  const result = await service.swarm(space, 'coordinator', { action: 'status' });
  assert.equal(Array.isArray(result.primaryAgents), true);
  assert.equal(result.primaryAgents.length, 2);
  assert.equal(result.primaryAgents[0].source, 'swarm');
  assert.equal(result.primaryAgents[1].source, 'native');
});
