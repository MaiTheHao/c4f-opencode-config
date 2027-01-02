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
import { validateSwarmAction, LIMITS } from '../../src/modules/swarm/contract/board-schemas.js';
import { truncateMessages } from '../../src/modules/swarm/core/helpers.js';

function createSpyLimiter() {
  const calls = [];
  const counts = new Map();
  const limited = new Set();
  return {
    calls,
    counts,
    limited,
    check(key) {
      calls.push(key);
      if (limited.has(key)) {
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

function createFakeRuntime(records) {
  return {
    async createPeerSession(input) {
      records.createPeerSession.push(input);
      return { sessionID: `ses-${input.name}`, workspacePath: input.workspacePath };
    },
    async briefPeer() {},
    async wakeMember() {},
    async sendPrompt() {},
    async interruptTurn() {},
    async resolveModel(model, options) {
      if (model === undefined || model === null || model === '') {
        if (options !== undefined) {
          throw new BusError('INVALID_ACTION', { field: 'model' });
        }
        return undefined;
      }
      const explicit = typeof options === 'object' ? options?.variant : options;
      if (explicit !== undefined
        && (typeof explicit !== 'string' || explicit.trim().length === 0 || explicit.includes('#'))) {
        throw new BusError('INVALID_ACTION', { field: 'variant' });
      }
      if (typeof model !== 'string') {
        throw new BusError('INVALID_ACTION', { field: 'model' });
      }
      const trimmed = model.trim();
      const parts = trimmed.split('#');
      if (trimmed.length === 0 || parts.length > 2 || parts[0].trim().length === 0) {
        throw new BusError('INVALID_ACTION', { field: 'model' });
      }
      const base = parts[0].trim().replace(/^openai\//, '');
      let variant = parts.length === 2 ? parts[1].trim() : undefined;
      if (parts.length === 2 && variant.length === 0) {
        throw new BusError('INVALID_ACTION', { field: 'model' });
      }
      if (explicit !== undefined) {
        const candidate = explicit.trim();
        if (variant !== undefined && variant !== candidate) {
          throw new BusError('INVALID_ACTION', { field: 'variant' });
        }
        variant = candidate;
      }
      return {
        providerID: 'openai',
        id: base,
        ...(variant !== undefined ? { variant } : {}),
      };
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
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-board-messages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let nowValue = 1000;
  const clock = () => {
    nowValue += 1;
    return nowValue;
  };
  const backend = createSqliteBoardBackend({ root, clock, limits: options.limits });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend, clock });
  const records = { prepare: [], createPeerSession: [] };
  const runtime = createFakeRuntime(records);
  const rateLimiter = options.rateLimiter ?? createSpyLimiter();
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager: createFakeWorkspace(records),
    rateLimiter,
    clock,
    rootDir: root,
    limits: options.limits,
  });
  const started = await service.ensureCoordinator({ sessionID: options.sessionID ?? 'ses-owner' });
  return { backend, wakeEngine, service, space: started.space.id, records, rateLimiter };
}

function seedPeer(backend, space, name, addedBy = 'coordinator') {
  backend.transaction(() => {
    backend.roster(space).put({
      name,
      sessionID: `ses-${space}-${name}`,
      model: null,
      wakeMode: 'mentions',
      state: MEMBER_STATE.WORKING,
      waitSince: null,
      lastReadSeq: 0,
      lastNudgedSeq: 0,
      killed: false,
      addedBy,
      workspace: 'inherit',
      workspacePath: null,
    });
    backend.channels(space).subscribe('main', name, 0, { home: true });
  });
}

test('swarmVariantSelectionAcrossAddAndModel', async (t) => {
  const { service, space, records, backend } = await setup(t);
  const added = await service.swarm(space, 'coordinator', {
    action: 'add',
    name: 'vpeer',
    brief: 'variant peer',
    model: 'openai/gpt-5',
    variant: 'high',
  });
  assert.equal(added.peers.length, 1);
  assert.deepEqual(records.createPeerSession[0].model, {
    providerID: 'openai',
    id: 'gpt-5',
    variant: 'high',
  });
  assert.equal(backend.roster(space).get('vpeer').model, 'openai/gpt-5#high');

  seedPeer(backend, space, 'peer1');
  const modeled = await service.swarm(space, 'coordinator', {
    action: 'model',
    name: 'peer1',
    model: 'gpt-5#low',
  });
  assert.equal(modeled.model, 'openai/gpt-5#low');
  assert.equal(backend.roster(space).get('peer1').model, 'openai/gpt-5#low');

  // variant requires a model on add; conflicts are rejected; other actions reject variant.
  for (const action of [
    { action: 'add', name: 'no-model', brief: 'x', variant: 'high' },
    { action: 'add', name: 'conflict', brief: 'x', model: 'openai/gpt-5#high', variant: 'low' },
    { action: 'add', name: 'empty-suffix', brief: 'x', model: 'openai/gpt-5#' },
    { action: 'add', name: 'multi-hash', brief: 'x', model: 'openai/gpt-5#high#low' },
    { action: 'status', variant: 'high' },
    { action: 'models', variant: 'high' },
  ]) {
    await assert.rejects(
      () => service.swarm(space, 'coordinator', action),
      (err) => err.code === 'INVALID_ACTION'
        && (err.details?.field === 'model' || err.details?.field === 'variant'),
      `rejects ${JSON.stringify(action)}`,
    );
  }
  assert.equal(records.prepare.length, 1);
  assert.equal(records.createPeerSession.length, 1);
  assert.equal(backend.roster(space).get('no-model'), null);
  assert.equal(backend.roster(space).get('conflict'), null);
});

test('validateAddCapsBatchBeforeMaterializing', async (t) => {
  const { service, space, records, backend } = await setup(t);
  await assert.rejects(
    () => service.swarm(space, 'coordinator', {
      action: 'add',
      name: 'huge',
      n: 1000000000,
      brief: 'x',
    }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'n'
      && err.details?.maxAddBatch === 16,
  );
  const tasks = Array.from({ length: 17 }, (_, index) => `task ${index}`);
  await assert.rejects(
    () => service.swarm(space, 'coordinator', {
      action: 'add',
      name: 'many',
      tasks,
      brief: 'x',
    }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'tasks'
      && err.details?.maxAddBatch === 16,
  );
  assert.equal(records.prepare.length, 0);
  assert.equal(records.createPeerSession.length, 0);
  assert.equal(backend.roster(space).get('huge'), null);
  assert.equal(backend.roster(space).get('many'), null);
  // Direct schema call also caps before mapping task contents.
  assert.throws(
    () => validateSwarmAction({
      action: 'add',
      name: 'many',
      tasks: Array(17).fill(42),
      brief: 'x',
    }),
    (err) => err.code === 'INVALID_ACTION' && err.details?.maxAddBatch === 16,
  );
});

test('readBoardRejectsOversizedSeqs', async (t) => {
  const { service, space } = await setup(t);
  const seqs = Array.from({ length: 501 }, (_, index) => index + 1);
  await assert.rejects(
    () => service.readBoard(space, 'coordinator', { seqs }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'seqs'
      && err.details?.max === 500,
  );
});

test('maxLengthPostIsPreviewedAndReadable', async (t) => {
  const { service, space } = await setup(t);
  const text = 'a'.repeat(65536);
  await service.postMessage(space, 'coordinator', { text });
  const page = await service.readBoard(space, 'coordinator', { since: 0 });
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].text.length, LIMITS.readBoardMessageTextChars + 1);
  assert.equal(page.messages[0].text, `${'a'.repeat(LIMITS.readBoardMessageTextChars)}…`);
  assert.equal(page.messages[0].textTruncated, true);
  assert.notEqual(page.truncated, true);

  const capped = await setup(t, { limits: { readBoardMaxBytes: 300 } });
  await capped.service.postMessage(capped.space, 'coordinator', { text: 'x'.repeat(500) });
  await capped.service.postMessage(capped.space, 'coordinator', { text: 'y'.repeat(500) });
  const lowPage = await capped.service.readBoard(capped.space, 'coordinator', { since: 0 });
  assert.equal(lowPage.messages.length, 1);
  assert.equal(lowPage.messages[0].seq, 1);
  assert.equal(lowPage.truncated, true);
  assert.equal(lowPage.nextSince, 1);
});

test('readBoardLatestPageDoesNotSkipUnread', async (t) => {
  const { backend, service, space } = await setup(t);
  for (const text of ['one', 'two', 'three']) {
    await service.postMessage(space, 'coordinator', { text });
  }

  const latest = await service.readBoard(space, 'coordinator', { limit: 1 });
  assert.equal(latest.messages.length, 1);
  assert.equal(latest.messages[0].seq, 3);
  assert.equal(latest.truncated, true);
  assert.equal(latest.nextSince, 0);
  assert.equal(latest.lastReadSeq, 0);
  assert.equal(backend.roster(space).get('coordinator').lastReadSeq, 0);

  const first = await service.readBoard(space, 'coordinator', { since: 0, limit: 1 });
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].seq, 1);
  assert.equal(first.truncated, true);
  assert.equal(first.nextSince, 1);
  assert.equal(first.lastReadSeq, 1);
  assert.equal(backend.roster(space).get('coordinator').lastReadSeq, 1);

  const second = await service.readBoard(space, 'coordinator', { since: 1, limit: 1 });
  assert.equal(second.messages.length, 1);
  assert.equal(second.messages[0].seq, 2);
  assert.equal(second.truncated, true);
  assert.equal(second.nextSince, 2);
  assert.equal(second.lastReadSeq, 2);
});

test('readBoardSeqsDoesNotMutateCursor', async (t) => {
  const { backend, service, space } = await setup(t);
  for (const text of ['one', 'two', 'three']) {
    await service.postMessage(space, 'coordinator', { text });
  }
  const result = await service.readBoard(space, 'coordinator', { seqs: [3] });
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].seq, 3);
  assert.equal(result.lastReadSeq, 0);
  assert.equal(backend.roster(space).get('coordinator').lastReadSeq, 0);
});

test('rateLimitKeysAreSpaceScoped', async (t) => {
  const rateLimiter = createSpyLimiter();
  const first = await setup(t, { rateLimiter, sessionID: 'ses-owner-1' });
  const second = await first.service.ensureCoordinator({ sessionID: 'ses-owner-2' });
  const space2 = second.space.id;
  seedPeer(first.backend, first.space, 'peer1');
  seedPeer(first.backend, space2, 'peer1');

  rateLimiter.resetCalls();
  rateLimiter.resetCounts();
  await first.service.postMessage(first.space, 'peer1', { text: '@all first space' });
  await first.service.postMessage(space2, 'peer1', { text: '@all second space' });
  assert.deepEqual(rateLimiter.calls, [
    `${first.space}:peer1:all`,
    `${first.space}:peer1`,
    `${space2}:peer1:all`,
    `${space2}:peer1`,
  ]);
  assert.equal(rateLimiter.counts.get(`${first.space}:peer1`), 1);
  assert.equal(rateLimiter.counts.get(`${space2}:peer1`), 1);
});

test('configuredMaxAddBatchHonoredAndDefaultRejects17', async (t) => {
  const defaultSetup = await setup(t);
  await assert.rejects(
    () => defaultSetup.service.swarm(defaultSetup.space, 'coordinator', {
      action: 'add',
      name: 'seventeen',
      n: 17,
      brief: 'x',
    }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'n'
      && err.details?.maxAddBatch === 16,
  );
  assert.equal(defaultSetup.records.prepare.length, 0);
  assert.equal(
    defaultSetup.backend.roster(defaultSetup.space).get('seventeen'),
    null,
  );

  const configured = await setup(t, { limits: { maxAddBatch: 20 } });
  const added = await configured.service.swarm(configured.space, 'coordinator', {
    action: 'add',
    name: 'eighteen',
    n: 18,
    brief: 'x',
  });
  assert.equal(added.peers.length, 18);
  assert.equal(configured.records.prepare.length, 18);
  assert.equal(configured.records.createPeerSession.length, 18);
  await assert.rejects(
    () => configured.service.swarm(configured.space, 'coordinator', {
      action: 'add',
      name: 'toolarge',
      n: 21,
      brief: 'x',
    }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'n'
      && err.details?.maxAddBatch === 20,
  );
  assert.equal(configured.records.prepare.length, 18);
  assert.equal(configured.backend.roster(configured.space).get('toolarge'), null);

  assert.doesNotThrow(() => validateSwarmAction(
    { action: 'add', name: 'ok18', n: 18, brief: 'x' },
    { maxAddBatch: 20 },
  ));
  assert.throws(
    () => validateSwarmAction(
      { action: 'add', name: 'bad21', n: 21, brief: 'x' },
      { maxAddBatch: 20 },
    ),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'n'
      && err.details?.maxAddBatch === 20,
  );

  const zero = await setup(t, { limits: { maxAddBatch: 0 } });
  await assert.rejects(
    () => zero.service.swarm(zero.space, 'coordinator', {
      action: 'add',
      name: 'nobody',
      n: 1,
      brief: 'x',
    }),
    (err) => err.code === 'INVALID_ACTION'
      && err.details?.field === 'n'
      && err.details?.maxAddBatch === 0,
  );
  assert.equal(zero.records.prepare.length, 0);
  assert.equal(zero.backend.roster(zero.space).get('nobody'), null);
});


test('readBoardDefaultCapKeeps20x1KBUnder64KiB', async (t) => {
  const { backend, service, space } = await setup(t);
  backend.transaction(() => {
    for (let i = 0; i < 20; i += 1) {
      backend.log(space).append({
        kind: 'POST',
        from: 'coordinator',
        text: `${String(i).padStart(2, '0')}-${'x'.repeat(996)}`,
        channel: 'main',
        time: 1000 + i,
      });
    }
  });
  const result = await service.readBoard(space, 'coordinator', {});
  assert.equal(result.messages.length, 20);
  assert.notEqual(result.truncated, true);
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  assert.ok(bytes <= LIMITS.readBoardMaxBytes, `default read ${bytes} exceeds cap`);
  assert.equal(result.messages.some((message) => message.textTruncated === true), false);
});

test('readBoardLargeBoardLimit500IsCappedAndFast', async (t) => {
  const { backend, service, space } = await setup(t);
  const text = 'y'.repeat(1200);
  backend.transaction(() => {
    for (let i = 0; i < 3500; i += 1) {
      backend.log(space).append({
        kind: 'POST',
        from: 'coordinator',
        text,
        channel: 'main',
        time: 1000 + i,
      });
    }
  });
  const started = Date.now();
  const result = await service.readBoard(space, 'coordinator', { limit: 500 });
  const elapsed = Date.now() - started;
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  t.diagnostic(`read_board large bytes=${bytes} elapsed=${elapsed}ms kept=${result.messages.length}`);
  assert.equal(result.truncated, true);
  assert.equal(typeof result.nextSince, 'number');
  assert.ok(bytes <= 66 * 1024, `large read ${bytes} bytes exceeds ~66KB`);
  assert.ok(elapsed < 500, `large read took ${elapsed}ms`);
  assert.ok(result.messages.length < 100);
});

test('readBoardTruncatedBranchMentionScanIsBoundedTo100', async (t) => {
  const { backend, service, space } = await setup(t, {
    limits: { readBoardMaxBytes: 700 },
  });
  backend.transaction(() => {
    for (let i = 0; i < 12; i += 1) {
      backend.log(space).append({
        kind: 'POST',
        from: 'coordinator',
        text: `${i}-${'z'.repeat(400)}`,
        channel: 'main',
        time: 1000 + i,
      });
    }
  });
  const seenFilters = [];
  const originalLog = backend.log.bind(backend);
  backend.log = (targetSpace) => {
    const store = originalLog(targetSpace);
    const originalReadFiltered = store.readFiltered.bind(store);
    store.readFiltered = (filter = {}) => {
      seenFilters.push({ ...filter });
      return originalReadFiltered(filter);
    };
    return store;
  };
  const result = await service.readBoard(space, 'coordinator', { since: 0 });
  assert.equal(result.truncated, true);
  const truncatedBranch = seenFilters.find((filter) => (
    filter.since === result.nextSince && filter.limit !== undefined && filter.limit !== 1
  ));
  assert.ok(truncatedBranch, 'truncated branch ran a bounded readFiltered');
  assert.equal(truncatedBranch.limit, 100);
});

test('truncateMessagesIsSinglePassAndMatchesLegacySemantics', () => {
  const legacy = (messages, maxBytes) => {
    const list = Array.isArray(messages) ? messages : [];
    if (list.length === 0) return { messages: [], truncated: false };
    const kept = [list[0]];
    for (let i = 1; i < list.length; i += 1) {
      const candidate = [...kept, list[i]];
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) kept.push(list[i]);
      else return { messages: kept, truncated: true };
    }
    return { messages: kept, truncated: false };
  };
  const samples = [
    [],
    [{ seq: 1, text: 'a' }],
    Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, text: 'x'.repeat(50 + i) })),
    Array.from({ length: 6 }, (_, i) => ({ seq: i + 1, text: `${i}` })),
  ];
  for (const list of samples) {
    for (const cap of [10, 80, 120, 300, 1000, 4096]) {
      assert.deepEqual(truncateMessages(list, cap), legacy(list, cap), `cap ${cap}`);
    }
  }
  const big = Array.from({ length: 500 }, (_, i) => ({
    seq: i + 1,
    from: 'coordinator',
    kind: 'POST',
    channel: 'main',
    time: 1000 + i,
    text: 'q'.repeat(1200),
  }));
  const started = Date.now();
  const result = truncateMessages(big, LIMITS.readBoardMaxBytes);
  const elapsed = Date.now() - started;
  assert.equal(result.truncated, true);
  assert.equal(truncateMessages(big, 10_000_000).truncated, false);
  assert.ok(elapsed < 100, `single-pass truncate took ${elapsed}ms`);
});

test('readBoardTextPreviewIsConfigurable', async (t) => {
  const { service, space } = await setup(t, {
    limits: { readBoardMessageTextChars: 10 },
  });
  await service.postMessage(space, 'coordinator', { text: 'abcdefghijklmnop' });
  const page = await service.readBoard(space, 'coordinator', { since: 0 });
  assert.equal(page.messages[0].text, 'abcdefghij…');
  assert.equal(page.messages[0].textTruncated, true);
});

test('swarmWait parked false is bounded by limit and advances cursor only to kept', async (t) => {
  const { backend, service, space } = await setup(t, {
    limits: { defaultReadLimit: 3 },
  });
  seedPeer(backend, space, 'peer1');
  for (let i = 1; i <= 8; i += 1) {
    await service.postMessage(space, 'coordinator', { text: `msg ${i}` });
  }

  const first = await service.swarmWait(space, 'peer1', { since: 0, mentions_only: false });
  assert.equal(first.parked, false);
  assert.deepEqual(first.messages.map((message) => message.seq), [1, 2, 3]);
  assert.equal(first.truncated, true);
  assert.equal(first.nextSince, 3);
  assert.equal(backend.roster(space).get('peer1').lastReadSeq, 3);

  const second = await service.swarmWait(space, 'peer1', { since: first.nextSince, mentions_only: false });
  assert.deepEqual(second.messages.map((message) => message.seq), [4, 5, 6]);
  assert.equal(second.truncated, true);
  assert.equal(second.nextSince, 6);
  assert.equal(backend.roster(space).get('peer1').lastReadSeq, 6);

  const third = await service.swarmWait(space, 'peer1', { since: second.nextSince, mentions_only: false });
  assert.deepEqual(third.messages.map((message) => message.seq), [7, 8]);
  assert.equal(third.truncated, undefined);
  assert.equal(backend.roster(space).get('peer1').lastReadSeq, 8);
});

test('swarmWait parked false clips previews and bounds bytes before cursor advance', async (t) => {
  const previewSetup = await setup(t, {
    limits: { readBoardMessageTextChars: 20 },
  });
  seedPeer(previewSetup.backend, previewSetup.space, 'peer1');
  await previewSetup.service.postMessage(previewSetup.space, 'coordinator', { text: 'a'.repeat(100) });
  await previewSetup.service.postMessage(previewSetup.space, 'coordinator', { text: 'b'.repeat(100) });
  const previewed = await previewSetup.service.swarmWait(previewSetup.space, 'peer1', {
    since: 0,
    mentions_only: false,
  });
  assert.equal(previewed.parked, false);
  assert.equal(previewed.messages.length, 2);
  assert.equal(previewed.messages[0].text, `${'a'.repeat(20)}…`);
  assert.equal(previewed.messages[0].textTruncated, true);
  assert.equal(previewed.messages[1].textTruncated, true);
  assert.equal(previewSetup.backend.roster(previewSetup.space).get('peer1').lastReadSeq, 2);

  const byteSetup = await setup(t, {
    limits: { readBoardMaxBytes: 400 },
  });
  seedPeer(byteSetup.backend, byteSetup.space, 'peer1');
  await byteSetup.service.postMessage(byteSetup.space, 'coordinator', { text: 'x'.repeat(200) });
  await byteSetup.service.postMessage(byteSetup.space, 'coordinator', { text: 'y'.repeat(200) });
  const first = await byteSetup.service.swarmWait(byteSetup.space, 'peer1', {
    since: 0,
    mentions_only: false,
  });
  assert.equal(first.parked, false);
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].seq, 1);
  assert.equal(first.truncated, true);
  assert.equal(first.nextSince, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(first.messages), 'utf8') <= 400);
  assert.equal(byteSetup.backend.roster(byteSetup.space).get('peer1').lastReadSeq, 1);

  const second = await byteSetup.service.swarmWait(byteSetup.space, 'peer1', {
    since: first.nextSince,
    mentions_only: false,
  });
  assert.deepEqual(second.messages.map((message) => message.seq), [2]);
  assert.equal(byteSetup.backend.roster(byteSetup.space).get('peer1').lastReadSeq, 2);
});

test('perChannelReadCursorsKeepOtherChannelUnreadAndSwarmWaitReturnsIt', async (t) => {
  const { backend, wakeEngine, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1');
  const channelStore = backend.channels(space);
  channelStore.create('alerts', { createdBy: 'coordinator' });
  channelStore.create('noise', { createdBy: 'coordinator' });
  channelStore.subscribe('alerts', 'peer1', 0);
  const peerSession = `ses-${space}-peer1`;
  assert.ok(wakeEngine.resolveSession(peerSession));

  backend.transaction(() => {
    for (let i = 1; i <= 64; i += 1) {
      backend.log(space).append({
        kind: 'POST',
        from: 'coordinator',
        text: `filler ${i}`,
        channel: 'main',
        time: 1000 + i,
      });
    }
    backend.log(space).append({
      kind: 'POST',
      from: 'coordinator',
      text: '@peer1 main unread',
      channel: 'main',
      time: 2000,
    });
    for (let i = 66; i <= 79; i += 1) {
      backend.log(space).append({
        kind: 'POST',
        from: 'coordinator',
        text: `noise ${i}`,
        channel: 'noise',
        time: 2000 + i,
      });
    }
    backend.log(space).append({
      kind: 'POST',
      from: 'coordinator',
      text: 'alerts news',
      channel: 'alerts',
      time: 3000,
    });
  });

  const alertsPage = await service.readBoard(space, 'peer1', {
    channel: 'alerts',
    since: 0,
  });
  assert.equal(alertsPage.messages.length, 1);
  assert.equal(alertsPage.messages[0].seq, 80);
  assert.equal(alertsPage.messages[0].channel, 'alerts');
  assert.equal(backend.roster(space).get('peer1').lastReadSeq, 80);
  assert.deepEqual(channelStore.getReads('peer1'), { alerts: 80 });

  const unread = wakeEngine.unreadHead(peerSession);
  assert.ok(unread, 'main channel remains unread after reading alerts');
  assert.equal(unread.channel, 'main');
  assert.equal(unread.headSeq, 65);
  assert.equal(unread.seenSeq, 0);

  const waited = await service.swarmWait(space, 'peer1', { since: 80 });
  assert.equal(waited.parked, false);
  assert.ok(waited.messages.some((message) => message.seq === 65 && message.channel === 'main'));
  assert.equal(channelStore.getReads('peer1').main, 65);
  assert.equal(channelStore.getReads('peer1').alerts, 80);
  assert.equal(backend.roster(space).get('peer1').lastReadSeq, 80);
  assert.equal(wakeEngine.unreadHead(peerSession), null);
});

test('readBoardSeqsDoesNotLeakUnsubscribedChannelMessages', async (t) => {
  const { backend, service, space } = await setup(t);
  seedPeer(backend, space, 'peer1');
  const channelStore = backend.channels(space);
  channelStore.create('secret', { createdBy: 'coordinator' });
  let secret;
  let main;
  backend.transaction(() => {
    secret = backend.log(space).append({
      kind: 'POST',
      from: 'coordinator',
      text: 'top secret',
      channel: 'secret',
      time: 1001,
    });
    main = backend.log(space).append({
      kind: 'POST',
      from: 'coordinator',
      text: 'public',
      channel: 'main',
      time: 1002,
    });
  });

  const hidden = await service.readBoard(space, 'peer1', {
    seqs: [secret.seq, main.seq],
  });
  assert.deepEqual(hidden.messages.map((message) => message.seq), [main.seq]);

  const wildcard = await service.readBoard(space, 'peer1', {
    seqs: [secret.seq, main.seq],
    channel: '*',
  });
  assert.deepEqual(
    wildcard.messages.map((message) => message.seq),
    [secret.seq, main.seq],
  );

  // Subscribed after the message seq still does not reveal older channel history.
  channelStore.subscribe('secret', 'peer1', secret.seq);
  const stillHidden = await service.readBoard(space, 'peer1', { seqs: [secret.seq] });
  assert.equal(stillHidden.messages.length, 0);

  channelStore.subscribe('secret', 'peer1', 0);
  const visible = await service.readBoard(space, 'peer1', { seqs: [secret.seq] });
  assert.equal(visible.messages.length, 1);
  assert.equal(visible.messages[0].seq, secret.seq);
});
