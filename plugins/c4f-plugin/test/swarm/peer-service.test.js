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
import { mapConcurrent } from '../../src/modules/swarm/core/helpers.js';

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
    async inspect(input) {
      records?.inspect?.push(input);
      return { dirty: false, unmerged: false, head: null };
    },
    async cleanup(input) {
      records?.cleanup?.push(input);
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
    async interruptTurn(sessionID) {
      records.interruptTurn.push(sessionID);
    },
    async resolveModel(model, options) {
      if (model === undefined || model === null || model === '') {
        if (options !== undefined) {
          const bad = typeof options === 'object' ? options?.variant : options;
          if (bad !== undefined) throw new BusError('INVALID_ACTION', { field: 'model' });
        }
        return undefined;
      }
      let explicitVariant;
      if (options !== undefined) {
        const raw = typeof options === 'object' ? options?.variant : options;
        if (raw !== undefined) {
          if (typeof raw !== 'string' || raw.trim().length === 0 || raw.includes('#')) {
            throw new BusError('INVALID_ACTION', { field: 'variant' });
          }
          explicitVariant = raw.trim();
        }
      }
      const catalog = [
        { providerID: 'openai', id: 'gpt-5', variants: ['high', 'low', 'medium'] },
        { providerID: 'openai', id: 'gpt-4.1', variants: [{ id: 'high' }, { id: 'medium' }] },
      ];
      function validateVariant(entry, variant) {
        if (variant === undefined || !entry) return;
        if (!Array.isArray(entry.variants)) return;
        const ids = entry.variants
          .map((item) => (typeof item === 'string' ? item : item?.id))
          .filter((item) => typeof item === 'string' && item.length > 0);
        if (!ids.includes(variant)) {
          throw new BusError('INVALID_ACTION', {
            field: 'variant',
            reason: `unknown model variant "${variant}"`,
          });
        }
      }
      if (typeof model === 'object' && !Array.isArray(model)) {
        if (
          typeof model.id !== 'string'
          || model.id.trim().length === 0
          || typeof model.providerID !== 'string'
          || model.providerID.trim().length === 0
          || model.id.trim().includes('#')
        ) {
          throw new BusError('INVALID_ACTION', { field: 'model' });
        }
        const id = model.id.trim();
        const providerID = model.providerID.trim();
        let variant;
        if (model.variant !== undefined) {
          if (typeof model.variant !== 'string' || model.variant.trim().length === 0) {
            throw new BusError('INVALID_ACTION', { field: 'variant' });
          }
          variant = model.variant.trim();
        }
        if (explicitVariant !== undefined) {
          if (variant !== undefined && variant !== explicitVariant) {
            throw new BusError('INVALID_ACTION', { field: 'variant' });
          }
          variant = explicitVariant;
        }
        const entry = catalog.find((m) => m.providerID === providerID && m.id === id);
        validateVariant(entry, variant);
        return { id, providerID, ...(variant !== undefined ? { variant } : {}) };
      }
      if (typeof model !== 'string') {
        throw new BusError('INVALID_ACTION', { field: 'model' });
      }
      const trimmed = model.trim();
      if (trimmed.length === 0 || trimmed.split('#').length > 2) {
        throw new BusError('INVALID_ACTION', { field: 'model' });
      }
      const hash = trimmed.indexOf('#');
      const base = (hash === -1 ? trimmed : trimmed.slice(0, hash)).trim();
      let variant = hash === -1 ? undefined : trimmed.slice(hash + 1).trim();
      if (base.length === 0) throw new BusError('INVALID_ACTION', { field: 'model' });
      if (hash !== -1 && variant.length === 0) {
        throw new BusError('INVALID_ACTION', { field: 'model' });
      }
      if (explicitVariant !== undefined) {
        if (variant !== undefined && variant !== explicitVariant) {
          throw new BusError('INVALID_ACTION', { field: 'variant' });
        }
        variant = explicitVariant;
      }
      const entry = catalog.find((m) => `${m.providerID}/${m.id}` === base)
        ?? catalog.find((m) => m.id === base);
      if (!entry) throw new BusError('INVALID_ACTION', { field: 'model' });
      validateVariant(entry, variant);
      return { id: entry.id, providerID: entry.providerID, ...(variant !== undefined ? { variant } : {}) };
    },
    async switchModel(input) {
      records.switchModel.push(input);
    },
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
  const records = {
    prepare: [],
    createPeerSession: [],
    briefPeer: [],
    switchModel: [],
    interruptTurn: [],
    cleanup: [],
    inspect: [],
  };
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

test('postWarnsAboutMentionsHiddenInBackticks', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator');

  const posted = await service.postMessage(space, 'coordinator', {
    text: 'Follow-up `@peer1` and\n```\n@peer1\n```',
  });
  assert.deepEqual(posted.warnings, [{ mention: 'peer1', reason: 'in-code' }]);

  const plain = await service.postMessage(space, 'coordinator', {
    text: 'Plain @peer1 and `@peer1`',
  });
  assert.deepEqual(plain.warnings, []);
});

test('postWakeWarningForPeerWithoutWakingAnyone', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator');
  seedPeer(backend, space, 'peer2', 'coordinator');

  const plain = await service.postMessage(space, 'peer1', { text: 'findings part 1/2' });
  assert.equal(typeof plain.wakeWarning, 'string');
  assert.match(plain.wakeWarning, /no one was woken/i);
  assert.deepEqual(plain.woken, []);
  assert.deepEqual(plain.warnings, []);

  const ownerPlain = await service.postMessage(space, 'coordinator', { text: 'owner record' });
  assert.equal('wakeWarning' in ownerPlain, false);

  const allPost = await service.postMessage(space, 'peer1', { text: '@all broadcast' });
  assert.equal('wakeWarning' in allPost, false);
  assert.equal(allPost.woken.includes('peer2'), true);
  assert.equal(allPost.woken.includes('coordinator'), true);

  const direct = await service.postMessage(space, 'peer1', { text: '@peer2 ping' });
  assert.equal('wakeWarning' in direct, false);
  assert.equal(direct.woken.includes('peer2'), true);

  const inCode = await service.postMessage(space, 'peer1', { text: 'check `@peer2` only' });
  assert.deepEqual(inCode.warnings, [{ mention: 'peer2', reason: 'in-code' }]);
  assert.equal('wakeWarning' in inCode, false);

  const codeAll = await service.postMessage(space, 'peer1', { text: 'run `@all` later' });
  assert.deepEqual(codeAll.warnings, [{ mention: 'all', reason: 'in-code' }]);
  assert.equal('wakeWarning' in codeAll, false);

  const selfOnly = await service.postMessage(space, 'peer1', { text: '@peer1 note to self' });
  assert.equal(typeof selfOnly.wakeWarning, 'string');

  const mainMention = await service.postMessage(space, 'peer1', { text: '@#main heading' });
  assert.equal(typeof mainMention.wakeWarning, 'string');

  backend.transaction(() => {
    backend.roster(space).update('peer2', { killed: true, state: MEMBER_STATE.KILLED });
    backend.roster(space).update('coordinator', { killed: true, state: MEMBER_STATE.KILLED });
  });
  const alonePlain = await service.postMessage(space, 'peer1', { text: 'no one else here' });
  assert.equal('wakeWarning' in alonePlain, false);
  const aloneAll = await service.postMessage(space, 'peer1', { text: '@all anyone?' });
  assert.equal('wakeWarning' in aloneAll, false);
});

test('swarmWaitOwnerDeniedPeerAllowed', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator');
  await assert.rejects(
    () => service.swarmWait(space, 'coordinator', { since: 0 }),
    (err) => err.code === 'FORBIDDEN'
      && /Answer the user directly/.test(err.message)
      && /not parked on the board/.test(err.message),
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

test('postAllOpenToPeersWithSeparateBucket', async (t) => {
  const rateLimiter = createSpyLimiter();
  const { backend, service, space } = await setup(t, { rateLimiter });
  seedPeer(backend, space, 'peer1', 'coordinator');
  seedPeer(backend, space, 'group-1', 'coordinator');
  seedPeer(backend, space, 'group-2', 'coordinator');

  rateLimiter.resetCalls();
  const peerAll = await service.postMessage(space, 'peer1', { text: '@all hello everyone' });
  assert.equal(peerAll.seq > 0, true);
  assert.deepEqual(rateLimiter.calls, [`${space}:peer1:all`, `${space}:peer1`]);

  rateLimiter.resetCalls();
  await service.postMessage(space, 'coordinator', { text: '@all owner broadcast' });
  assert.deepEqual(rateLimiter.calls, [`${space}:coordinator:all`, `${space}:coordinator`]);

  rateLimiter.resetCalls();
  rateLimiter.resetCounts();
  rateLimiter.limited.add(`${space}:peer1:all`);
  await expectCode(
    service.postMessage(space, 'peer1', { text: '@all limited' }),
    'RATE_LIMITED',
  );
  assert.deepEqual(rateLimiter.calls, [`${space}:peer1:all`]);
  assert.equal(rateLimiter.counts.has(`${space}:peer1`), false);
  rateLimiter.limited.delete(`${space}:peer1:all`);

  rateLimiter.resetCalls();
  await service.postMessage(space, 'coordinator', { text: 'normal post' });
  assert.deepEqual(rateLimiter.calls, [`${space}:coordinator`]);

  rateLimiter.resetCalls();
  await service.postMessage(space, 'peer1', { text: '@coordinator ping' });
  await service.postMessage(space, 'peer1', { text: '@group hello group' });
  assert.deepEqual(rateLimiter.calls, [`${space}:peer1`, `${space}:peer1`]);
});

test('isSpaceOpenReflectsState', async (t) => {
  const { service, space } = await setup(t);
  assert.equal(service.isSpaceOpen(space), true);
  assert.equal(service.isSpaceOpen('sw-missing'), false);
  await service.closeSpace(space, 'coordinator');
  assert.equal(service.isSpaceOpen(space), false);
});

test('swarmPrimaryAgentsOnlyOnModels', async (t) => {
  let agentListCalls = 0;
  const { service, space } = await setup(t, {
    runtimeOverrides: {
      async listPrimaryAgents() {
        agentListCalls += 1;
        return [
          { id: 'swarm/builder', name: 'Builder', description: 'Builds', mode: 'primary', hidden: false, source: 'swarm' },
          { id: 'slaves/builder', name: 'Native Builder', description: 'Native', mode: 'all', hidden: false, source: 'native' },
        ];
      },
    },
  });
  await service.postMessage(space, 'coordinator', { text: 'hello' });
  const status = await service.swarm(space, 'coordinator', { action: 'status' });
  assert.equal(status.headSeq, 1);
  assert.equal('primaryAgents' in status, false);
  assert.equal(agentListCalls, 0);

  const models = await service.swarm(space, 'coordinator', { action: 'models' });
  assert.equal(Array.isArray(models.primaryAgents), true);
  assert.equal(models.primaryAgents.length, 2);
  assert.equal(models.primaryAgents[0].source, 'swarm');
  assert.equal(models.primaryAgents[1].source, 'native');
  assert.equal(agentListCalls, 1);
});

test('swarmAddDoesNotAttachPrimaryAgents', async (t) => {
  const { service, space } = await setup(t);
  const added = await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'plain',
    brief: 'no agent catalog',
  });
  assert.equal('primaryAgents' in added, false);
});

test('swarmAddSelectsModelVariants', async (t) => {
  const { backend, service, space, records } = await setup(t);
  const first = await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'v1',
    brief: 'provider/id#variant',
    model: 'openai/gpt-5#high',
  });
  assert.equal(first.peers.length, 1);
  assert.deepEqual(records.createPeerSession[0].model, {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'high',
  });
  assert.equal(backend.roster(space).get('v1').model, 'openai/gpt-5#high');

  await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'v2',
    brief: 'bare id#variant',
    model: 'gpt-5#low',
  });
  assert.deepEqual(records.createPeerSession[1].model, {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'low',
  });
  assert.equal(backend.roster(space).get('v2').model, 'openai/gpt-5#low');

  await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'v3',
    brief: 'explicit variant field',
    model: 'openai/gpt-4.1',
    variant: 'medium',
  });
  assert.deepEqual(records.createPeerSession[2].model, {
    providerID: 'openai',
    id: 'gpt-4.1',
    variant: 'medium',
  });
  assert.equal(backend.roster(space).get('v3').model, 'openai/gpt-4.1#medium');

  await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'v4',
    brief: 'same variant in suffix and field',
    model: 'openai/gpt-5#high',
    variant: 'high',
  });
  assert.deepEqual(records.createPeerSession[3].model, {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'high',
  });
  assert.equal(backend.roster(space).get('v4').model, 'openai/gpt-5#high');
});

test('swarmModelSelectsVariantAndSwitchesLiveSessions', async (t) => {
  const { backend, service, space, records } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator', { sessionID: 'ses-peer1' });

  const first = await service.swarm(space, 'coordinator', {
    action: 'model',
    name: 'peer1',
    model: 'gpt-5#high',
  });
  assert.deepEqual(first.updated, ['peer1']);
  assert.equal(first.model, 'openai/gpt-5#high');
  assert.equal(backend.roster(space).get('peer1').model, 'openai/gpt-5#high');
  assert.deepEqual(records.switchModel[0], {
    sessionID: 'ses-peer1',
    model: { id: 'gpt-5', providerID: 'openai', variant: 'high' },
  });

  const second = await service.swarm(space, 'coordinator', {
    action: 'model',
    name: 'peer1',
    model: 'openai/gpt-4.1',
    variant: 'medium',
  });
  assert.equal(second.model, 'openai/gpt-4.1#medium');
  assert.equal(backend.roster(space).get('peer1').model, 'openai/gpt-4.1#medium');
  assert.deepEqual(records.switchModel[1], {
    sessionID: 'ses-peer1',
    model: { id: 'gpt-4.1', providerID: 'openai', variant: 'medium' },
  });
});

test('swarmRejectsUnknownVariantAndConflictsWithoutSideEffects', async (t) => {
  const { backend, service, space, records } = await setup(t);
  const cases = [
    {
      action: { action: 'add', name: 'bad-variant', brief: 'x', model: 'openai/gpt-5#missing' },
      field: 'variant',
    },
    {
      action: { action: 'add', name: 'conflict', brief: 'x', model: 'openai/gpt-5#high', variant: 'low' },
      field: 'variant',
    },
    {
      action: { action: 'add', name: 'empty-variant', brief: 'x', model: 'openai/gpt-5', variant: '' },
      field: 'variant',
    },
    {
      action: { action: 'add', name: 'variant-no-model', brief: 'x', variant: 'high' },
      field: 'model',
    },
    {
      action: { action: 'add', name: 'empty-suffix', brief: 'x', model: 'openai/gpt-5#' },
      field: 'model',
    },
    {
      action: { action: 'add', name: 'multi-hash', brief: 'x', model: 'openai/gpt-5#high#low' },
      field: 'model',
    },
  ];
  for (const item of cases) {
    await expectCode(
      service.swarm(space, 'coordinator', item.action),
      'INVALID_ACTION',
      (err) => err.details?.field === item.field && /variant|model/i.test(err.details?.reason ?? ''),
    );
  }
  assert.equal(records.prepare.length, 0);
  assert.equal(records.createPeerSession.length, 0);
  assert.equal(backend.roster(space).get('bad-variant'), null);
  assert.equal(backend.roster(space).get('conflict'), null);
  assert.equal(backend.roster(space).get('empty-variant'), null);

  seedPeer(backend, space, 'peer1', 'coordinator', {
    sessionID: 'ses-peer1',
    model: 'openai/gpt-4.1#high',
  });
  await expectCode(
    service.swarm(space, 'coordinator', {
      action: 'model',
      name: 'peer1',
      model: 'openai/gpt-5#missing',
    }),
    'INVALID_ACTION',
    (err) => err.details?.field === 'variant',
  );
  await expectCode(
    service.swarm(space, 'coordinator', {
      action: 'model',
      name: 'peer1',
      model: 'openai/gpt-5#high',
      variant: 'low',
    }),
    'INVALID_ACTION',
    (err) => err.details?.field === 'variant',
  );
  assert.equal(records.switchModel.length, 0);
  assert.equal(backend.roster(space).get('peer1').model, 'openai/gpt-4.1#high');
});

test('swarmModelsPreservesRuntimeVariants', async (t) => {
  const row = {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'high',
    variants: ['high', { id: 'low' }],
    name: 'GPT-5',
  };
  const { service, space } = await setup(t, {
    runtimeOverrides: {
      listModels: async () => [row],
    },
  });
  const result = await service.swarm(space, 'coordinator', { action: 'models' });
  assert.deepEqual(result.models, [row]);
  assert.deepEqual(result.models[0].variants, ['high', { id: 'low' }]);
});

test('swarmAddInvalidModelHasNoSideEffects', async (t) => {
  const { backend, service, space, records } = await setup(t);
  await expectCode(
    service.swarm(space, 'coordinator', {
      action: 'add',
      name: 'badmodel',
      brief: 'must not create',
      model: 'unknown/model',
    }),
    'INVALID_ACTION',
    (err) => err.details?.field === 'model',
  );
  assert.equal(records.prepare.length, 0);
  assert.equal(records.createPeerSession.length, 0);
  assert.equal(records.cleanup.length, 0);
  assert.equal(backend.roster(space).get('badmodel'), null);
});

test('swarmAddPersistsCanonicalModel', async (t) => {
  const { backend, service, space, records } = await setup(t);
  const added = await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'canon',
    brief: 'use bare id',
    model: 'gpt-5',
  });
  assert.equal(added.peers.length, 1);
  assert.deepEqual(records.createPeerSession[0].model, {
    providerID: 'openai',
    id: 'gpt-5',
  });
  assert.equal('variant' in records.createPeerSession[0].model, false);
  assert.equal(backend.roster(space).get('canon').model, 'openai/gpt-5');
});

test('swarmModelSwitchesLiveSessionsAndPersistsCanonical', async (t) => {
  const { backend, service, space, records } = await setup(t);
  seedPeer(backend, space, 'peer1', 'coordinator', { sessionID: 'ses-peer1' });
  seedPeer(backend, space, 'peer2', 'peer1', { sessionID: 'ses-peer2' });

  const single = await service.swarm(space, 'coordinator', {
    action: 'model',
    name: 'peer1',
    model: 'gpt-5',
  });
  assert.deepEqual(single.updated, ['peer1']);
  assert.equal(single.model, 'openai/gpt-5');
  assert.equal(backend.roster(space).get('peer1').model, 'openai/gpt-5');
  assert.deepEqual(records.switchModel, [{
    sessionID: 'ses-peer1',
    model: { id: 'gpt-5', providerID: 'openai' },
  }]);

  records.switchModel.length = 0;
  const all = await service.swarm(space, 'coordinator', {
    action: 'model',
    all: true,
    model: 'openai/gpt-4.1',
  });
  assert.deepEqual([...all.updated].sort(), ['peer1', 'peer2']);
  assert.equal(all.model, 'openai/gpt-4.1');
  assert.equal(records.switchModel.length, 2);
  assert.deepEqual(records.switchModel.map((call) => call.sessionID).sort(), ['ses-peer1', 'ses-peer2']);
  for (const call of records.switchModel) {
    assert.deepEqual(call.model, { id: 'gpt-4.1', providerID: 'openai' });
    assert.deepEqual(Object.keys(call.model).sort(), ['id', 'providerID']);
  }
  assert.equal(backend.roster(space).get('peer1').model, 'openai/gpt-4.1');
  assert.equal(backend.roster(space).get('peer2').model, 'openai/gpt-4.1');
});

test('swarmModelSwitchFailureLeavesRosterUnchanged', async (t) => {
  let calls = 0;
  const { backend, service, space } = await setup(t, {
    runtimeOverrides: {
      async switchModel() {
        calls += 1;
        if (calls === 2) throw new Error('switch failed');
      },
    },
  });
  seedPeer(backend, space, 'peer1', 'coordinator', {
    sessionID: 'ses-peer1',
    model: 'openai/gpt-5',
  });
  seedPeer(backend, space, 'peer2', 'coordinator', { sessionID: 'ses-peer2', model: null });

  await expectCode(
    service.swarm(space, 'coordinator', {
      action: 'model',
      all: true,
      model: 'openai/gpt-4.1',
    }),
    'DELIVERY_FAILED',
  );
  assert.equal(calls, 2);
  assert.equal(backend.roster(space).get('peer1').model, 'openai/gpt-5');
  assert.equal(backend.roster(space).get('peer2').model, null);
});

test('swarmModelsRequiresLiveCaller', async (t) => {
  const { backend, service, space } = await setup(t);
  const live = await service.swarm(space, 'coordinator', { action: 'models' });
  assert.equal(Array.isArray(live.models), true);
  assert.equal(Array.isArray(live.primaryAgents), true);

  seedPeer(backend, space, 'dead', 'coordinator', {
    state: MEMBER_STATE.KILLED,
    killed: true,
  });
  await expectCode(
    service.swarm(space, 'dead', { action: 'models' }),
    'FORBIDDEN',
    (err) => err.details?.reason === MEMBER_STATE.KILLED,
  );
  await expectCode(
    service.swarm('sw-missing', 'coordinator', { action: 'models' }),
    'UNKNOWN_SPACE',
  );
});

test('addRollbackInterruptsAllCreatedSessions', async (t) => {
  const createdOnCreateFail = [];
  const interruptedOnCreateFail = [];
  const first = await setup(t, {
    runtimeOverrides: {
      async createPeerSession(input) {
        createdOnCreateFail.push(input);
        if (input.name === 'grp-2') throw new Error('create boom');
        return { sessionID: `ses-${input.name}`, workspacePath: input.workspacePath };
      },
      async interruptTurn(sessionID) {
        interruptedOnCreateFail.push(sessionID);
      },
    },
  });
  await expectCode(
    first.service.swarm(first.space, 'coordinator', {
      action: 'add',
      name: 'grp',
      n: 2,
      brief: 'batch',
      workspace: 'share',
    }),
    'DELIVERY_FAILED',
  );
  assert.equal(createdOnCreateFail.length, 2);
  assert.deepEqual(interruptedOnCreateFail, ['ses-grp-1']);
  assert.equal(first.backend.roster(first.space).get('grp-1'), null);
  assert.equal(first.backend.roster(first.space).get('grp-2'), null);
  assert.equal(first.backend.channels(first.space).listForMember('grp-1').length, 0);
  assert.equal(first.records.cleanup.length, 2);

  const createdOnBriefFail = [];
  const interruptedOnBriefFail = [];
  const second = await setup(t, {
    runtimeOverrides: {
      async createPeerSession(input) {
        createdOnBriefFail.push(input);
        return { sessionID: `ses-${input.name}`, workspacePath: input.workspacePath };
      },
      async briefPeer(input) {
        if (input.name === 'grp-2') throw new Error('brief boom');
      },
      async interruptTurn(sessionID) {
        interruptedOnBriefFail.push(sessionID);
      },
    },
  });
  await expectCode(
    second.service.swarm(second.space, 'coordinator', {
      action: 'add',
      name: 'grp',
      n: 2,
      brief: 'batch',
      workspace: 'share',
    }),
    'DELIVERY_FAILED',
  );
  assert.equal(createdOnBriefFail.length, 2);
  assert.deepEqual([...interruptedOnBriefFail].sort(), ['ses-grp-1', 'ses-grp-2']);
  assert.equal(second.backend.roster(second.space).get('grp-1'), null);
  assert.equal(second.backend.roster(second.space).get('grp-2'), null);
  assert.equal(second.backend.channels(second.space).listForMember('grp-1').length, 0);
  assert.equal(second.backend.channels(second.space).listForMember('grp-2').length, 0);
  assert.equal(second.records.cleanup.length, 2);
});

test('mapConcurrentPreservesOrderAndBoundsConcurrency', async () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  let active = 0;
  let peak = 0;
  const results = await mapConcurrent(items, 3, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, item % 3));
    active -= 1;
    return item * 2;
  });
  assert.deepEqual(results, items.map((item) => item * 2));
  assert.equal(peak <= 3, true);
  assert.equal(peak >= 2, true);
  assert.deepEqual(await mapConcurrent(items, 0, async (item) => item), items);

  const started = [];
  await assert.rejects(
    () => mapConcurrent(items, 2, async (item) => {
      started.push(item);
      if (item === 1) throw new Error('boom');
      return item;
    }),
    (err) => err.message === 'boom',
  );
  assert.equal(started.includes(0), true);
  assert.equal(started.includes(1), true);
});

test('swarmAddResolvesInheritedModelOnceAndRollsBackAllCreatedSessions', async (t) => {
  let inheritedCalls = 0;
  const createInputs = [];
  const interrupted = [];
  const { backend, service, space, records } = await setup(t, {
    runtimeOverrides: {
      async resolveInheritedModel(parentSessionID) {
        inheritedCalls += 1;
        assert.equal(parentSessionID, 'ses-owner');
        return { providerID: 'openai', id: 'gpt-5' };
      },
      async createPeerSession(input) {
        createInputs.push(input);
        if (input.name === 'grp-3') throw new Error('create boom');
        return { sessionID: `ses-${input.name}`, workspacePath: input.workspacePath };
      },
      async interruptTurn(sessionID) {
        interrupted.push(sessionID);
      },
    },
  });
  await expectCode(
    service.swarm(space, 'coordinator', {
      action: 'add',
      name: 'grp',
      n: 6,
      brief: 'batch',
      workspace: 'share',
    }),
    'DELIVERY_FAILED',
  );
  assert.equal(inheritedCalls, 1);
  assert.equal(createInputs.some((input) => input.name === 'grp-3'), true);
  assert.equal(createInputs.length >= 2, true);
  for (const input of createInputs) {
    assert.deepEqual(input.model, { providerID: 'openai', id: 'gpt-5' });
    assert.equal(input.skipParentModelLookup, true);
  }
  const expectedInterrupted = createInputs
    .filter((input) => input.name !== 'grp-3')
    .map((input) => `ses-${input.name}`);
  assert.deepEqual([...interrupted].sort(), expectedInterrupted.sort());
  for (const name of ['grp-1', 'grp-2', 'grp-3', 'grp-4', 'grp-5', 'grp-6']) {
    assert.equal(backend.roster(space).get(name), null);
  }
  assert.equal(records.cleanup.length, 6);
});

test('killInterruptsTargetSessions', async (t) => {
  const interrupted = [];
  const { backend, service, space } = await setup(t, {
    runtimeOverrides: {
      async interruptTurn(sessionID) {
        interrupted.push(sessionID);
        if (sessionID === 'ses-fail') throw new Error('interrupt boom');
      },
    },
  });
  seedPeer(backend, space, 'peer1', 'coordinator', { sessionID: 'ses-ok' });
  seedPeer(backend, space, 'peer2', 'coordinator', { sessionID: 'ses-fail' });

  const first = await service.swarm(space, 'coordinator', { action: 'kill', name: 'peer1' });
  assert.deepEqual(first.killed, ['peer1']);
  const second = await service.swarm(space, 'coordinator', { action: 'kill', name: 'peer2' });
  assert.deepEqual(second.killed, ['peer2']);
  assert.deepEqual(interrupted, ['ses-ok', 'ses-fail']);
});
