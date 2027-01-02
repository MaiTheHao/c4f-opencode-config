import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openBoardDatabase } from '../../src/modules/swarm/adapters/storage-sqlite/database.js';
import { createSqliteBoardBackend, BOARD_SCHEMA } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createRateLimiter } from '../../src/modules/swarm/core/rate-limiter.js';
import {
  ERROR_CODES,
  StoreError,
  errorCategory,
  isRetryableError,
} from '../../src/modules/swarm/contract/domain-errors.js';
import { LIMITS, validateAgentName } from '../../src/modules/swarm/contract/board-schemas.js';
import {
  MEMBER_STATE,
  TASK_PRIORITY,
  TASK_STATE,
} from '../../src/modules/swarm/contract/constants.js';
import { isBusyError, withBusyRetry } from '../../src/modules/swarm/core/helpers.js';

async function tempRoot(t, name = 'c4f-swarm-v3-') {
  const root = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function agentColumns(db) {
  return db.prepare('PRAGMA table_info(agents)').all().map((row) => row.name);
}

function writeLegacyFixture(root, { schema, withRole = true }) {
  const stateDir = join(root, 'local', 'agents', 'swarm_state');
  return mkdir(stateDir, { recursive: true }).then(() => {
    const db = new DatabaseSync(join(stateDir, 'bus.db'));
    db.exec(`
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE spaces (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        title TEXT,
        created_at INTEGER NOT NULL,
        closed_at INTEGER,
        next_seq INTEGER NOT NULL
      );
      CREATE TABLE agents (
        space TEXT NOT NULL,
        id TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        ${withRole ? 'role TEXT NOT NULL,' : ''}
        session_id TEXT,
        model TEXT,
        wake_mode TEXT NOT NULL DEFAULT 'mentions',
        state TEXT NOT NULL DEFAULT 'stopped',
        wait_since INTEGER,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        last_nudged_seq INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        added_by TEXT,
        workspace TEXT NOT NULL DEFAULT 'inherit',
        workspace_path TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(space, id)
      );
    `);
    db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema', String(schema));
    db.prepare(
      `INSERT INTO spaces(id, state, description, title, created_at, closed_at, next_seq)
       VALUES ('sw-old', 'open', '', NULL, 1, NULL, 1)`,
    ).run();
    if (withRole) {
      db.prepare(
        `INSERT INTO agents(space, id, description, role, session_id, updated_at)
         VALUES ('sw-old', 'coordinator', '', 'coordinator', 'ses-old', 1)`,
      ).run();
    }
    db.close();
  });
}

test('freshDatabaseIsV4WithoutRoleColumn', async (t) => {
  const root = await tempRoot(t);
  const { db } = openBoardDatabase({ root, clock: () => 1000 });
  t.after(() => db.close());
  assert.equal(BOARD_SCHEMA, 4);
  assert.equal(agentColumns(db).includes('role'), false);
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
  assert.equal(meta.value, '4');
  const tableNames = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name);
  for (const table of ['tasks', 'task_deps', 'task_events', 'wake_deliveries', 'channel_reads']) {
    assert.equal(tableNames.includes(table), true, `schema v4 includes ${table}`);
  }
  const spaceCols = db.prepare('PRAGMA table_info(spaces)').all().map((row) => row.name);
  assert.equal(spaceCols.includes('next_task_number'), true);
});

test('outdatedV2SchemaResetsHardToV4', async (t) => {
  const root = await tempRoot(t);
  await writeLegacyFixture(root, { schema: 2, withRole: true });
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());

  assert.equal(backend.meta().schema, 4);
  assert.deepEqual(backend.spaces.list(), [], 'pre-production legacy rows are reset');
  const db = new DatabaseSync(join(root, 'local', 'agents', 'swarm_state', 'bus.db'));
  t.after(() => db.close());
  assert.equal(agentColumns(db).includes('role'), false);

  backend.spaces.create('sw-fresh');
  backend.roster('sw-fresh').put({
    name: 'coordinator',
    sessionID: 'ses-1',
    addedBy: null,
    state: MEMBER_STATE.WORKING,
  });
  backend.channels('sw-fresh').ensureMain();
  backend.channels('sw-fresh').subscribe('main', 'coordinator', 0, { home: true });
  const subscribers = backend.channels('sw-fresh').subscribers('main');
  assert.equal(subscribers.length, 1);
  assert.equal(subscribers[0].name, 'coordinator');
  assert.equal('role' in subscribers[0], false);
});

test('outdatedV1SchemaResetsHardToV4', async (t) => {
  const root = await tempRoot(t);
  await writeLegacyFixture(root, { schema: 1, withRole: false });
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  assert.equal(backend.meta().schema, 4);
  assert.deepEqual(backend.spaces.list(), []);
  const db = new DatabaseSync(join(root, 'local', 'agents', 'swarm_state', 'bus.db'));
  t.after(() => db.close());
  assert.equal(agentColumns(db).includes('role'), false);
});

test('newerSchemaIsRejectedWithoutDestroyingData', async (t) => {
  const root = await tempRoot(t);
  const stateDir = join(root, 'local', 'agents', 'swarm');
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, 'board.db');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta(key, value) VALUES ('schema', '99');
    CREATE TABLE spaces (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    INSERT INTO spaces(id, state) VALUES ('sw-future', 'open');
  `);
  raw.close();

  assert.throws(
    () => createSqliteBoardBackend({ root, clock: () => 1000 }),
    (err) => err.code === 'LEGACY_STATE' && /newer than supported/.test(err.message),
  );

  const reopened = new DatabaseSync(file);
  t.after(() => reopened.close());
  assert.equal(
    reopened.prepare("SELECT value FROM meta WHERE key = 'schema'").get().value,
    '99',
  );
  assert.equal(reopened.prepare('SELECT id FROM spaces').get().id, 'sw-future');
});

test('rosterRolelessRoundTrip', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  const space = 'sw-roster';
  backend.spaces.create(space);
  const roster = backend.roster(space);
  const put = roster.put({
    name: 'coordinator',
    role: 'coordinator',
    description: 'owner',
    sessionID: 'ses-owner',
    state: MEMBER_STATE.WORKING,
    addedBy: null,
    workspace: 'inherit',
  });
  assert.equal('role' in put, false);
  assert.equal(put.addedBy, null);

  const peer = roster.put({
    name: 'builder',
    sessionID: 'ses-peer',
    state: MEMBER_STATE.WORKING,
    addedBy: 'coordinator',
  });
  assert.equal('role' in peer, false);
  assert.equal(peer.addedBy, 'coordinator');

  const got = roster.get('builder');
  assert.equal(got.name, 'builder');
  assert.equal(got.addedBy, 'coordinator');
  assert.equal('role' in got, false);

  const updated = roster.update('builder', { role: 'ignored', model: 'openai/gpt-5' });
  assert.equal(updated.model, 'openai/gpt-5');
  assert.equal('role' in updated, false);
  assert.deepEqual(roster.list().map((member) => member.name), ['coordinator', 'builder']);
});

test('countLivePeersExcludesOwnerAndKilled', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  const space = 'sw-count';
  backend.spaces.create(space);
  const roster = backend.roster(space);
  roster.put({ name: 'coordinator', sessionID: 'ses-owner', state: MEMBER_STATE.WORKING, addedBy: null });
  roster.put({ name: 'peer-1', sessionID: 'ses-1', state: MEMBER_STATE.WORKING, addedBy: 'coordinator' });
  roster.put({ name: 'peer-2', sessionID: 'ses-2', state: MEMBER_STATE.STOPPED, addedBy: 'coordinator' });
  roster.put({
    name: 'peer-dead',
    sessionID: 'ses-3',
    state: MEMBER_STATE.KILLED,
    killed: true,
    addedBy: 'coordinator',
  });
  assert.equal(roster.countLivePeers(), 2);
  roster.update('peer-2', { state: MEMBER_STATE.KILLED });
  assert.equal(roster.countLivePeers(), 1);
});

test('maxSpacesPrunesClosedSpacesButNeverOpenOnes', async (t) => {
  const root = await tempRoot(t);
  let tick = 0;
  const backend = createSqliteBoardBackend({
    root,
    limits: { maxSpaces: 2 },
    clock: () => (tick += 1),
  });
  t.after(() => backend.close());

  assert.equal(backend.spaces.create('sw-z-oldest').created, true);
  backend.roster('sw-z-oldest').put({
    name: 'coordinator',
    sessionID: 'ses-oldest',
    state: MEMBER_STATE.WORKING,
    addedBy: null,
  });
  assert.equal(backend.spaces.create('sw-a-middle').created, true);

  // Both slots are open: creating refuses instead of deleting an open space.
  assert.throws(
    () => backend.spaces.create('sw-m-newest'),
    (err) => err.code === 'SPACE_LIMIT'
      && err.details?.maxSpaces === 2
      && err.details?.openSpaces === 2,
  );
  assert.deepEqual(
    backend.spaces.list().map((space) => space.id),
    ['sw-a-middle', 'sw-z-oldest'],
  );
  assert.notEqual(backend.resolveSession('ses-oldest'), null);

  // Closing a space frees a slot; the closed space is pruned on create.
  backend.spaces.close('sw-z-oldest', { closedAt: 100 });
  const third = backend.spaces.create('sw-m-newest');
  assert.equal(third.created, true);
  assert.deepEqual(third.pruned, ['sw-z-oldest']);
  assert.deepEqual(backend.spaces.list().map((space) => space.id), ['sw-a-middle', 'sw-m-newest']);
  assert.equal(backend.resolveSession('ses-oldest'), null);
  assert.throws(
    () => backend.spaces.get('sw-z-oldest'),
    (err) => err.code === 'UNKNOWN_SPACE',
  );
});

test('clockPortObjectWorksInBackendAndRateLimiter', async (t) => {
  const root = await tempRoot(t);
  let ticks = 0;
  const clock = {
    now: () => {
      ticks += 1;
      return 5000 + ticks;
    },
  };
  const backend = createSqliteBoardBackend({ root, clock });
  t.after(() => backend.close());
  const created = backend.spaces.create('sw-clock');
  assert.equal(created.space.createdAt > 5000, true);
  assert.equal(backend.meta().createdAt > 5000, true);

  let now = 0;
  const limiter = createRateLimiter({
    limit: 1,
    windowMs: 100,
    clock: { now: () => now },
  });
  assert.equal(limiter.check('peer'), true);
  now = 50;
  assert.throws(() => limiter.check('peer'), (err) => err.code === 'RATE_LIMITED');
  now = 101;
  assert.equal(limiter.check('peer'), true);
});

test('rateLimiterBoundsKeysAndSweepsExpired', () => {
  let now = 0;
  const limiter = createRateLimiter({
    limit: 1,
    windowMs: 100,
    maxKeys: 2,
    clock: { now: () => now },
  });
  assert.equal(limiter.check('a'), true);
  assert.equal(limiter.check('b'), true);
  assert.throws(() => limiter.check('a'), (err) => err.code === 'RATE_LIMITED');

  // Touching 'a' via the rejected check makes 'b' the oldest LRU entry.
  assert.equal(limiter.check('c'), true);
  assert.throws(() => limiter.check('a'), (err) => err.code === 'RATE_LIMITED');
  assert.equal(limiter.check('b'), true, 'oldest key was evicted to honor maxKeys');

  // Expired keys are swept instead of accumulating against the bound.
  now = 1000;
  assert.equal(limiter.check('d'), true);
  assert.equal(limiter.check('e'), true);
  assert.throws(() => limiter.check('d'), (err) => err.code === 'RATE_LIMITED');
  assert.equal(limiter.check('f'), true);
  const reset = limiter.reset;
  reset();
  assert.equal(limiter.check('a'), true);
});

test('channelHeadsFiltersByKinds', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-kinds');
  const log = backend.log('sw-kinds');
  log.append({ from: 'owner', text: 'post-1', kind: 'POST' });
  log.append({ from: 'owner', text: 'control-1', kind: 'CONTROL' });
  log.append({ from: 'owner', text: 'brief-1', kind: 'BRIEF' });
  log.append({ from: 'owner', text: 'post-2', kind: 'POST', channel: 'ops' });

  assert.deepEqual(log.channelHeads(), { main: 3, ops: 4 });
  assert.deepEqual(log.channelHeads({ kinds: ['POST'] }), { main: 1, ops: 4 });
  assert.deepEqual(log.channelHeads({ kinds: [] }), { main: 3, ops: 4 });
});

test('readFilteredSupportsBeforeSeqReversePagination', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-page');
  const log = backend.log('sw-page');
  for (let i = 1; i <= 5; i += 1) {
    log.append({ from: 'owner', text: `m${i}` });
  }

  assert.deepEqual(
    log.readFiltered({ beforeSeq: 5, limit: 2 }).map((m) => m.seq),
    [3, 4],
  );
  assert.deepEqual(
    log.readFiltered({ beforeSeq: 3, limit: 2 }).map((m) => m.seq),
    [1, 2],
  );
  assert.deepEqual(
    log.readFiltered({ beforeSeq: 4, limit: 10 }).map((m) => m.seq),
    [1, 2, 3],
  );
  // Since remains the primary lower-bound cursor when provided.
  assert.deepEqual(
    log.readFiltered({ since: 3, beforeSeq: 5, limit: 10 }).map((m) => m.seq),
    [4, 5],
  );
});

test('listAllSubscriptionsReturnsAllMemberSubscriptionsInOneCall', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-subs');
  const channels = backend.channels('sw-subs');
  channels.ensureMain();
  channels.create('dev');
  channels.create('ops');
  channels.subscribe('main', 'alice', 0, { home: true });
  channels.subscribe('dev', 'alice', 2);
  channels.subscribe('ops', 'bob', 3, { home: true });

  assert.deepEqual(channels.listAllSubscriptions(), [
    { member: 'alice', memberId: 'alice', channel: 'dev', subscribedAtSeq: 2, isHome: false },
    { member: 'alice', memberId: 'alice', channel: 'main', subscribedAtSeq: 0, isHome: true },
    { member: 'bob', memberId: 'bob', channel: 'ops', subscribedAtSeq: 3, isHome: true },
  ]);
});

test('removeMemberSubscriptionsAlsoRemovesChannelReads', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-subs-reads');
  const channels = backend.channels('sw-subs-reads');
  channels.ensureMain();
  channels.create('dev');
  channels.subscribe('main', 'alice', 0, { home: true });
  channels.subscribe('dev', 'alice', 2);
  channels.advanceRead('alice', 'main', 5, 1200);
  channels.advanceRead('alice', 'dev', 4, 1300);

  channels.removeMemberSubscriptions('alice');
  assert.deepEqual(channels.listForMember('alice'), []);
  assert.deepEqual(channels.getReads('alice'), {});
});

test('messageStatsStayAccurateAcrossAppendRollbackAndPrune', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({
    root,
    limits: { maxMessagesPerSpace: 2, maxSpaces: 2 },
    clock: () => 1000,
  });
  t.after(() => backend.close());

  backend.spaces.create('sw-stats');
  const log = backend.log('sw-stats');
  log.append({ from: 'owner', text: 'one' });
  assert.throws(
    () => backend.transaction(() => {
      log.append({ from: 'owner', text: 'rolled-back' });
      throw new Error('rollback');
    }),
    (err) => err.code === 'PERSIST_FAILED',
  );

  // The rolled-back append must not count against the message total.
  log.append({ from: 'owner', text: 'two' });
  assert.throws(
    () => log.append({ from: 'owner', text: 'three' }),
    (err) => err.code === 'SPACE_FULL' && err.details?.limit === 'messages',
  );

  // Closed spaces are pruned, so a re-created space starts from zero again.
  backend.spaces.close('sw-stats', { closedAt: 1000 });
  backend.spaces.create('sw-other');
  const created = backend.spaces.create('sw-third');
  assert.deepEqual(created.pruned, ['sw-stats']);
  backend.spaces.close('sw-other', { closedAt: 2000 });
  const recreated = backend.spaces.create('sw-stats');
  assert.deepEqual(recreated.pruned, ['sw-other']);
  const freshLog = backend.log('sw-stats');
  const record = freshLog.append({ from: 'owner', text: 'fresh' });
  assert.equal(record.seq, 1);
});

test('contractRenames', () => {
  assert.equal(ERROR_CODES.includes('PEER_CAP'), true);
  assert.equal(ERROR_CODES.includes('WORKER_CAP'), false);
  assert.equal(errorCategory('PEER_CAP'), 'CAPACITY');
  assert.equal(isRetryableError('PEER_CAP'), false);

  assert.equal(LIMITS.maxLivePeers, 0);
  assert.equal('maxLiveWorkers' in LIMITS, false);

  assert.equal(validateAgentName('swarm/builder'), 'swarm/builder');
  assert.equal(validateAgentName('slaves/builder'), 'slaves/builder');
  assert.equal(validateAgentName('  unrestricted  '), 'unrestricted');
  assert.throws(() => validateAgentName(''), (err) => err.code === 'INVALID_ACTION');
  assert.throws(() => validateAgentName('   '), (err) => err.code === 'INVALID_ACTION');
  assert.throws(() => validateAgentName('has space'), (err) => err.code === 'INVALID_ACTION');
  assert.throws(() => validateAgentName('a'.repeat(129)), (err) => err.code === 'INVALID_ACTION');
  assert.throws(() => validateAgentName(42), (err) => err.code === 'INVALID_ACTION');
  assert.equal(ERROR_CODES.includes('INVALID_TASK'), true);
  assert.equal(ERROR_CODES.includes('TASK_CONFLICT'), true);
  assert.equal(errorCategory('INVALID_TASK'), 'VALIDATION');
  assert.equal(errorCategory('TASK_CONFLICT'), 'CONFLICT');
});

test('channelReadsTrackPerChannelCursors', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-reads');
  const channels = backend.channels('sw-reads');
  channels.ensureMain();
  channels.create('dev');

  assert.deepEqual(channels.getReads('alice'), {});
  assert.equal(channels.getReadSeq('alice', 'main'), 0);
  channels.advanceRead('alice', 'main', 5, 1100);
  channels.advanceRead('alice', 'main', 3, 1200);
  channels.advanceRead('alice', 'dev', 2, 1300);
  assert.equal(channels.getReadSeq('alice', 'main'), 5);
  assert.equal(channels.getReadSeq('alice', 'dev'), 2);
  assert.deepEqual(channels.getReads('alice'), { main: 5, dev: 2 });

  channels.removeMemberReads('alice');
  assert.deepEqual(channels.getReads('alice'), {});
});

test('deliveryOutboxLifecycleDeadLettersAndSummary', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-outbox');
  const deliveries = backend.deliveries('sw-outbox');

  const first = deliveries.enqueue({ seq: 1, memberId: 'peer1', now: 100 });
  assert.equal(first.state, 'pending');
  assert.equal(first.attempts, 0);
  const duplicate = deliveries.enqueue({ seq: 1, memberId: 'peer1', now: 150 });
  assert.equal(duplicate.id, first.id, 'unique(space, seq, member_id) is idempotent');
  const second = deliveries.enqueue({ seq: 2, memberId: 'peer1', now: 200 });
  assert.deepEqual(
    deliveries.listPending({ now: 0 }).map((row) => row.seq),
    [1, 2],
  );

  const delivered = deliveries.markDelivered(first.id, { now: 300 });
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.deliveredAt, 300);
  assert.equal(delivered.lastError, null);

  const failed = deliveries.recordAttemptFailure(second.id, {
    error: new Error('wake boom'),
    nextAttemptAt: 500,
    now: 400,
  });
  assert.equal(failed.state, 'pending');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.nextAttemptAt, 500);
  assert.equal(failed.lastError, 'wake boom');
  assert.deepEqual(deliveries.listPending({ now: 499 }), []);
  assert.deepEqual(
    deliveries.listPending({ now: 500 }).map((row) => row.id),
    [second.id],
  );

  const dead = deliveries.recordAttemptFailure({ seq: 2, memberId: 'peer1' }, {
    error: 'max attempts',
    dead: true,
    now: 600,
  });
  assert.equal(dead.state, 'dead');
  assert.equal(dead.attempts, 2);
  assert.equal(dead.lastError, 'max attempts');

  deliveries.enqueue({ seq: 3, memberId: 'peer2', now: 700 });
  assert.equal(deliveries.clearForMember('peer2'), 1);
  assert.equal(deliveries.listByState('pending').length, 0);

  const summary = deliveries.summary();
  assert.equal(summary.delivered, 1);
  assert.equal(summary.pending, 0);
  assert.equal(summary.inFlight, 0);
  assert.equal(summary.dead, 2);
  assert.equal('failed' in summary, false);
  assert.equal(summary.deadLetters.length, 2);
  assert.deepEqual(summary.deadLetters[0], {
    seq: 3,
    memberId: 'peer2',
    attempts: 0,
    lastError: 'member_killed',
    updatedAt: 1000,
  });
  assert.equal(deliveries.listByState(['dead']).length, 2);
  assert.equal(deliveries.listByState('delivered').length, 1);
});

test('taskStoreCreateAcceptDagClaimCompleteUnblockAndEvents', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-tasks');
  const tasks = backend.tasks('sw-tasks');

  const draft = tasks.create({
    title: 'Draft task',
    description: 'details',
    labels: ['backend', 'urgent'],
    acceptanceCriteria: 'tests pass',
    priority: TASK_PRIORITY.HIGH,
    createdBy: 'coordinator',
    accept: false,
    now: 100,
  });
  assert.equal(draft.id, 'T-1');
  assert.equal(draft.number, 1);
  assert.equal(draft.status, TASK_STATE.DRAFT);
  assert.equal(draft.priority, 'high');
  assert.deepEqual(draft.labels, ['backend', 'urgent']);
  assert.equal(draft.acceptedBy, null);
  assert.equal(draft.acceptedAt, null);
  assert.equal(backend.spaces.get('sw-tasks').nextTaskNumber, 2);

  const accepted = tasks.accept('T-1', { actor: 'coordinator', now: 200 });
  assert.equal(accepted.status, TASK_STATE.READY);
  assert.equal(accepted.acceptedBy, 'coordinator');
  assert.equal(accepted.acceptedAt, 200);

  const blocked = tasks.create({
    title: 'Depends on T-1',
    dependsOn: ['T-1'],
    createdBy: 'coordinator',
    now: 300,
  });
  assert.equal(blocked.id, 'T-2');
  assert.equal(blocked.status, TASK_STATE.PENDING);
  assert.equal(blocked.acceptedBy, 'coordinator');
  assert.equal(blocked.acceptedAt, 300);
  assert.throws(
    () => tasks.claim('T-2', { member: 'peer1', now: 350 }),
    (err) => err.code === 'TASK_CONFLICT'
      && err.details?.reason === 'blocked_by_dependencies',
  );

  const claimed = tasks.claim('T-1', { member: 'peer1', now: 400 });
  assert.equal(claimed.status, TASK_STATE.IN_PROGRESS);
  assert.equal(claimed.owner, 'peer1');
  assert.equal(claimed.claimedAt, 400);
  assert.throws(
    () => tasks.claim('T-1', { member: 'peer2', now: 450 }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'already_claimed',
  );

  const completed = tasks.complete('T-1', {
    actor: 'peer1',
    result: { ok: true },
    branch: 'swarm/sw-tasks/peer1',
    commitSha: 'abc123',
    now: 500,
  });
  assert.equal(completed.task.status, TASK_STATE.COMPLETED);
  assert.deepEqual(completed.task.result, { ok: true });
  assert.equal(completed.task.branch, 'swarm/sw-tasks/peer1');
  assert.equal(completed.task.commitSha, 'abc123');
  assert.equal(completed.task.completedAt, 500);
  assert.equal(completed.unblocked.length, 1);
  assert.equal(completed.unblocked[0].id, 'T-2');
  assert.equal(completed.unblocked[0].status, TASK_STATE.READY);

  const reviewTask = tasks.create({ title: 'Review me', now: 550 });
  tasks.claim(reviewTask.id, { member: 'peer1', now: 580 });
  const review = tasks.complete(reviewTask.id, {
    actor: 'peer1',
    status: TASK_STATE.REVIEW,
    now: 600,
  });
  assert.equal(review.task.status, TASK_STATE.REVIEW);
  assert.equal(review.task.completedAt, null);
  assert.deepEqual(review.unblocked, []);

  const t1Events = tasks.events('T-1').map((event) => event.eventType);
  assert.deepEqual(t1Events, ['created', 'accepted', 'claimed', 'completed']);
  const t2Events = tasks.events('T-2').map((event) => event.eventType);
  assert.deepEqual(t2Events, ['created', 'unblocked']);
  assert.equal(tasks.events('T-2')[1].payload.unblockedBy, 'T-1');

  const summary = tasks.summary();
  assert.equal(summary.total, 3);
  assert.equal(summary.completed, 1);
  assert.equal(summary.ready, 1);
  assert.equal(summary.review, 1);
  assert.equal(summary.inProgress, 0);
  assert.deepEqual(tasks.list({ status: 'ready' }).map((task) => task.id), ['T-2']);
  assert.deepEqual(tasks.list({ label: 'backend' }).map((task) => task.id), ['T-1']);
  assert.deepEqual(tasks.list({ owner: 'peer1' }).map((task) => task.id), ['T-1', reviewTask.id]);
});

test('taskStoreRejectsInvalidInputAndDependencyCycles', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-task-errors');
  const tasks = backend.tasks('sw-task-errors');

  assert.throws(
    () => tasks.create({ title: '' }),
    (err) => err.code === 'INVALID_TASK' && err.details?.field === 'title',
  );
  assert.throws(
    () => tasks.create({ title: 'x', priority: 'urgent' }),
    (err) => err.code === 'INVALID_TASK' && err.details?.field === 'priority',
  );
  assert.throws(
    () => tasks.create({ title: 'x', dependsOn: ['T-missing'] }),
    (err) => err.code === 'INVALID_TASK' && err.details?.reason === 'unknown_dependency',
  );
  assert.throws(
    () => tasks.create({ title: 'self', id: 'T-self', dependsOn: ['T-self'] }),
    (err) => err.code === 'INVALID_TASK' && err.details?.reason === 'self_dependency',
  );
  const first = tasks.create({ title: 'first' });
  assert.throws(
    () => tasks.create({ title: 'dup', id: first.id }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'duplicate_id',
  );
  assert.throws(
    () => tasks.claim('nope', { member: 'peer1' }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'not_found',
  );
  // Failed dependency validation rolls back the allocated task number.
  const next = tasks.create({ title: 'next' });
  assert.equal(next.number, 2);
});

test('taskStoreReleaseFailReleaseByOwnerAndConflicts', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-task-release');
  const tasks = backend.tasks('sw-task-release');

  const t1 = tasks.create({ title: 'one', now: 100 });
  const t2 = tasks.create({ title: 'two', now: 100 });
  const t3 = tasks.create({ title: 'three', now: 100 });
  tasks.claim(t1.id, { member: 'peer1', now: 200 });
  tasks.claim(t2.id, { member: 'peer1', now: 200 });
  tasks.claim(t3.id, { member: 'peer2', now: 200 });

  const released = tasks.releaseByOwner('peer1', { actor: 'coordinator', reason: 'peer_killed', now: 300 });
  assert.deepEqual(released, ['T-1', 'T-2']);
  assert.equal(tasks.get('T-1').status, TASK_STATE.READY);
  assert.equal(tasks.get('T-1').owner, null);
  assert.equal(tasks.get('T-1').claimedAt, null);
  assert.equal(tasks.get('T-3').owner, 'peer2');
  const releaseEvent = tasks.events('T-1').at(-1);
  assert.equal(releaseEvent.eventType, 'released');
  assert.equal(releaseEvent.payload.reason, 'peer_killed');

  assert.throws(
    () => tasks.release('T-1', { actor: 'coordinator', now: 350 }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'not_in_progress',
  );
  assert.throws(
    () => tasks.claim('T-3', { member: 'peer3', now: 360 }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'already_claimed',
  );

  tasks.claim('T-1', { member: 'peer1', now: 400 });
  const reopenedResult = tasks.fail('T-1', {
    actor: 'peer1',
    error: new Error('blocked'),
    reopen: true,
    now: 500,
  });
  const reopened = reopenedResult.task;
  assert.deepEqual(reopenedResult.blocked, []);
  assert.equal(reopened.status, TASK_STATE.READY);
  assert.equal(reopened.owner, null);
  assert.equal(reopened.claimedAt, null);
  const failedEvent = tasks.events('T-1').at(-1);
  assert.equal(failedEvent.eventType, 'failed');
  assert.equal(failedEvent.payload.reopen, true);
  assert.equal(failedEvent.payload.error, 'blocked');

  tasks.claim('T-2', { member: 'peer1', now: 550 });
  const failedResult = tasks.fail('T-2', { actor: 'peer1', error: 'boom', now: 600 });
  assert.deepEqual(failedResult.blocked, []);
  assert.equal(failedResult.task.status, TASK_STATE.FAILED);
  assert.throws(
    () => tasks.accept('T-2', { actor: 'coordinator' }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'not_draft',
  );
});

test('walSafeVacuumIntoBackupBeforeV3Reset', async (t) => {
  const root = await tempRoot(t);
  const stateDir = join(root, 'local', 'agents', 'swarm');
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, 'board.db');
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA wal_autocheckpoint = 0');
  raw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta(key, value) VALUES ('schema', '3');
    CREATE TABLE spaces (id TEXT PRIMARY KEY, state TEXT NOT NULL, title TEXT);
    INSERT INTO spaces(id, state, title) VALUES ('sw-v3-legacy', 'open', 'precious work');
  `);
  t.after(() => {
    try { raw.close(); } catch { /* ignore */ }
  });

  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  assert.equal(backend.meta().schema, 4);
  assert.deepEqual(backend.spaces.list(), []);

  const bakFile = `${file}.v3.bak`;
  assert.equal(existsSync(bakFile), true, 'v3 backup was created before reset');
  const backup = new DatabaseSync(bakFile);
  t.after(() => backup.close());
  assert.equal(backup.prepare("SELECT value FROM meta WHERE key = 'schema'").get().value, '3');
  const legacy = backup.prepare("SELECT id, title FROM spaces WHERE id = 'sw-v3-legacy'").get();
  assert.equal(legacy.title, 'precious work');
});

test('emptySchema4MetaRebuildsMissingTables', async (t) => {
  const root = await tempRoot(t);
  const stateDir = join(root, 'local', 'agents', 'swarm');
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, 'board.db');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta(key, value) VALUES ('schema', '4');
    CREATE TABLE spaces (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      title TEXT,
      created_at INTEGER NOT NULL,
      closed_at INTEGER,
      next_seq INTEGER NOT NULL,
      next_task_number INTEGER NOT NULL DEFAULT 1
    );
  `);
  raw.close();

  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  const tables = new DatabaseSync(file).prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all().map((row) => row.name);
  assert.equal(tables.includes('task_deps'), true);
  assert.equal(tables.includes('task_events'), true);
  assert.equal(tables.includes('wake_deliveries'), true);
});

test('pruneClosedToNeverDeletesClosedSpacesWithTasks', async (t) => {
  const root = await tempRoot(t);
  let tick = 0;
  const backend = createSqliteBoardBackend({
    root,
    limits: { maxSpaces: 25 },
    clock: () => (tick += 1),
  });
  t.after(() => backend.close());

  const ids = [];
  for (let i = 1; i <= 25; i += 1) {
    const id = `sw-s-${String(i).padStart(2, '0')}`;
    ids.push(id);
    assert.equal(backend.spaces.create(id).created, true);
  }
  const task = backend.tasks('sw-s-01').create({ title: 'precious issue' });
  for (const id of ids) {
    backend.spaces.close(id, { closedAt: tick += 1 });
  }
  assert.equal(backend.spaces.list().length, 25);

  const created = backend.spaces.create('sw-s-26');
  assert.equal(created.created, true);
  assert.deepEqual(created.pruned, ['sw-s-02']);
  const remaining = backend.spaces.list().map((space) => space.id);
  assert.equal(remaining.length, 25);
  assert.equal(remaining.includes('sw-s-01'), true, 'space with task is preserved');
  assert.equal(remaining.includes('sw-s-02'), false);
  assert.equal(remaining.includes('sw-s-26'), true);
  assert.equal(backend.tasks('sw-s-01').get(task.id).title, 'precious issue');
});

test('spaceLimitReportsOpenSpaceIdsTitlesAndLivePeers', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({
    root,
    limits: { maxSpaces: 2 },
    clock: () => 1000,
  });
  t.after(() => backend.close());
  backend.spaces.create('sw-alpha', { title: 'Alpha space' });
  backend.spaces.create('sw-beta', { title: 'Beta space' });
  backend.roster('sw-alpha').put({
    name: 'coordinator',
    sessionID: 'ses-a-owner',
    state: MEMBER_STATE.WORKING,
    addedBy: null,
  });
  backend.roster('sw-alpha').put({
    name: 'peer-1',
    sessionID: 'ses-a-peer',
    state: MEMBER_STATE.WORKING,
    addedBy: 'coordinator',
  });

  assert.throws(
    () => backend.spaces.create('sw-gamma'),
    (err) => {
      assert.equal(err.code, 'SPACE_LIMIT');
      assert.equal(err.details.maxSpaces, 2);
      assert.equal(err.details.openSpaces, 2);
      assert.deepEqual(err.details.spaces, [
        { id: 'sw-alpha', title: 'Alpha space', livePeers: 1 },
        { id: 'sw-beta', title: 'Beta space', livePeers: 0 },
      ]);
      assert.match(err.message, /sw-alpha/);
      assert.match(err.message, /sw-beta/);
      return true;
    },
  );
});

test('deliveryAtomicClaimsGenericKeysAndDeadRowsAreNotResurrected', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  const backend2 = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend2.close());
  backend.spaces.create('sw-claim');
  const deliveries = backend.deliveries('sw-claim');
  const deliveries2 = backend2.deliveries('sw-claim');

  const seed = deliveries.enqueue({ seq: 1, memberId: 'peer1', now: 100 });
  assert.equal(seed.deliveryKey, 'msg:1');
  const claimed = deliveries.claimDue({ now: 100, lockOwner: 'worker-a' });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].id, seed.id);
  assert.equal(claimed[0].state, 'in_flight');
  assert.equal(claimed[0].lockedBy, 'worker-a');
  assert.equal(claimed[0].lockedAt, 100);
  assert.deepEqual(
    deliveries2.claimDue({ now: 100, lockOwner: 'worker-b' }),
    [],
    'second caller cannot claim the same delivery',
  );
  assert.equal(deliveries.claimDue({ now: 100, lockOwner: 'worker-b' }).length, 0);

  // Stale in_flight locks are recovered and reclaimed atomically.
  const reclaimed = deliveries.claimDue({
    now: 100 + 60000,
    lockOwner: 'worker-c',
    staleLockMs: 60000,
  });
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].lockedBy, 'worker-c');
  assert.equal(reclaimed[0].attempts, 0);

  // Immediate claimOne for dispatch, plus failure retry clearing locks.
  const second = deliveries.enqueue({ seq: 2, memberId: 'peer1', now: 150 });
  const immediate = deliveries.claimOne(second.id, { now: 150, lockOwner: 'dispatch' });
  assert.equal(immediate.state, 'in_flight');
  assert.equal(immediate.lockedBy, 'dispatch');
  assert.equal(deliveries.claimOne(second.id, { now: 151 }), null);
  const retried = deliveries.recordAttemptFailure(immediate.id, {
    error: 'boom',
    nextAttemptAt: 200,
    now: 160,
  });
  assert.equal(retried.state, 'pending');
  assert.equal(retried.attempts, 1);
  assert.equal(retried.lockedAt, null);
  assert.equal(retried.lockedBy, null);
  assert.equal(retried.lastError, 'boom');
  const delivered = deliveries.markDelivered(retried.id, { now: 210 });
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.lockedAt, null);
  assert.equal(delivered.lockedBy, null);
  assert.equal(delivered.deliveredAt, 210);

  // Task-ready deliveries use a generic delivery_key without a board seq.
  const taskDelivery = deliveries.enqueue({
    deliveryKey: 'task:T-9:ready',
    memberId: 'peer2',
    kind: 'task',
    payload: { taskId: 'T-9', reason: 'ready' },
    now: 300,
  });
  assert.equal(taskDelivery.seq, null);
  assert.equal(taskDelivery.deliveryKey, 'task:T-9:ready');
  assert.deepEqual(taskDelivery.payload, { taskId: 'T-9', reason: 'ready' });
  const duplicateTask = deliveries.enqueue({
    deliveryKey: 'task:T-9:ready',
    memberId: 'peer2',
    now: 350,
  });
  assert.equal(duplicateTask.id, taskDelivery.id);
  assert.throws(
    () => deliveries.enqueue({ memberId: 'peer2' }),
    (err) => err.code === 'INVALID_ACTION',
  );

  // A dead delivery is never resurrected by a subsequent enqueue.
  deliveries.enqueue({ seq: 3, memberId: 'peer1', now: 400 });
  deliveries.claimDue({ now: 400 });
  const dead = deliveries.recordAttemptFailure({ seq: 3, memberId: 'peer1' }, {
    error: 'max attempts',
    dead: true,
    now: 401,
  });
  assert.equal(dead.state, 'dead');
  const reenqueue = deliveries.enqueue({ seq: 3, memberId: 'peer1', now: 500 });
  assert.equal(reenqueue.id, dead.id);
  assert.equal(reenqueue.state, 'dead');
  assert.equal(reenqueue.attempts, dead.attempts);

  // An in_flight delivery is likewise not resurrected as pending.
  deliveries.enqueue({ seq: 4, memberId: 'peer1', now: 500 });
  const inFlight = deliveries.claimOne({ seq: 4, memberId: 'peer1' }, { now: 501 });
  assert.equal(inFlight.state, 'in_flight');
  const reenqueueInFlight = deliveries.enqueue({ seq: 4, memberId: 'peer1', now: 502 });
  assert.equal(reenqueueInFlight.id, inFlight.id);
  assert.equal(reenqueueInFlight.state, 'in_flight');
  assert.equal(deliveries.resetStaleInFlight({ now: 100000, staleLockMs: 0 }), 3);
  assert.equal(deliveries.get(inFlight.id).state, 'pending');
  assert.equal(deliveries.get(inFlight.id).lockedAt, null);

  const summary = deliveries.summary();
  assert.equal(summary.delivered, 1);
  assert.equal(summary.dead, 1);
  assert.equal(summary.inFlight, 0);
  assert.equal(summary.pending, 3);
});

test('taskDepsTaskEventsForeignKeysActorTypeAndMetadata', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-task-schema');
  const tasks = backend.tasks('sw-task-schema');

  const parent = tasks.create({
    title: 'Parent',
    source: 'github',
    externalRef: 'issue-42',
    metadata: { issue: 42 },
    actorType: 'owner',
    createdBy: 'coordinator',
    now: 100,
  });
  assert.equal(parent.source, 'github');
  assert.equal(parent.externalRef, 'issue-42');
  assert.deepEqual(parent.metadata, { issue: 42 });
  assert.equal(parent.version, 1);
  assert.equal(parent.attemptCount, 0);
  assert.equal(parent.createdBy, 'coordinator');

  const child = tasks.create({
    title: 'Child',
    dependsOn: [parent.id],
    createdBy: 'coordinator',
    now: 200,
  });
  assert.equal(child.status, TASK_STATE.PENDING);
  assert.deepEqual(child.dependsOn, [parent.id]);

  const raw = new DatabaseSync(backend.file);
  t.after(() => raw.close());
  raw.exec('PRAGMA foreign_keys = ON');
  const depRows = raw.prepare(
    'SELECT task_id, depends_on_id FROM task_deps WHERE space = ? ORDER BY task_id, depends_on_id',
  ).all('sw-task-schema').map((row) => ({
    task_id: row.task_id,
    depends_on_id: row.depends_on_id,
  }));
  assert.deepEqual(depRows, [
    { task_id: child.id, depends_on_id: parent.id },
  ]);

  const taskEventCols = raw.prepare('PRAGMA table_info(task_events)').all().map((row) => row.name);
  assert.equal(taskEventCols.includes('actor_type'), true);
  const fkRows = raw.prepare('PRAGMA foreign_key_list(task_events)').all();
  assert.equal(
    fkRows.some((fk) => fk.table === 'tasks' && fk.from === 'task_id' && fk.to === 'id'),
    true,
    'task_events has composite FK to tasks',
  );
  const eventsForParent = tasks.events(parent.id);
  assert.equal(eventsForParent[0].actorType, 'owner');

  // Invalid task_id is rejected by the composite FK.
  assert.throws(
    () => raw.prepare(
      `INSERT INTO task_events(space, task_id, event_type, created_at)
       VALUES (?, ?, 'created', 1)`,
    ).run('sw-task-schema', 'T-ghost'),
  );
  // Default actor_type is 'peer'.
  raw.prepare(
    `INSERT INTO task_events(space, task_id, event_type, created_at)
     VALUES (?, ?, 'manual', 1)`,
  ).run('sw-task-schema', parent.id);
  const manualEvent = tasks.events(parent.id).at(-1);
  assert.equal(manualEvent.actorType, 'peer');

  // task_deps rows cascade on task deletion.
  raw.prepare('DELETE FROM tasks WHERE space = ? AND id = ?').run('sw-task-schema', parent.id);
  assert.equal(raw.prepare(
    'SELECT COUNT(*) AS n FROM task_deps WHERE space = ? AND task_id = ?',
  ).get('sw-task-schema', child.id).n, 0);
  assert.equal(raw.prepare(
    'SELECT COUNT(*) AS n FROM task_events WHERE space = ? AND task_id = ?',
  ).get('sw-task-schema', parent.id).n, 0);
});

test('taskApproveRejectCancelAndUpstreamBlocking', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-task-flow');
  const tasks = backend.tasks('sw-task-flow');

  const a = tasks.create({ title: 'A', createdBy: 'coordinator', now: 100 });
  const b = tasks.create({ title: 'B', dependsOn: [a.id], createdBy: 'coordinator', now: 100 });
  const c = tasks.claim(a.id, { member: 'peer1', now: 200 });
  assert.equal(c.version, 2);
  assert.equal(c.attemptCount, 1);
  const review = tasks.complete(a.id, { actor: 'peer1', status: TASK_STATE.REVIEW, now: 300 });
  assert.equal(review.task.status, TASK_STATE.REVIEW);
  const approved = tasks.approve(a.id, {
    actor: 'coordinator',
    result: { ok: true },
    commitSha: 'abc',
    now: 400,
  });
  assert.equal(approved.task.status, TASK_STATE.COMPLETED);
  assert.deepEqual(approved.task.result, { ok: true });
  assert.equal(approved.task.commitSha, 'abc');
  assert.equal(approved.unblocked.length, 1);
  assert.equal(approved.unblocked[0].id, b.id);
  assert.equal(approved.unblocked[0].status, TASK_STATE.READY);
  assert.equal(approved.unblocked[0].blockedReason, null);
  assert.equal(tasks.events(a.id).at(-1).eventType, 'approved');
  assert.equal(tasks.events(a.id).at(-1).actorType, 'owner');

  // Reject to ready then to in_progress.
  const cTask = tasks.create({ title: 'C', now: 500 });
  tasks.claim(cTask.id, { member: 'peer2', now: 510 });
  tasks.complete(cTask.id, { actor: 'peer2', status: TASK_STATE.REVIEW, now: 520 });
  const rejected = tasks.reject(cTask.id, {
    actor: 'coordinator',
    reason: 'needs work',
    now: 530,
  });
  assert.equal(rejected.status, TASK_STATE.READY);
  assert.equal(rejected.owner, null);
  assert.equal(rejected.claimedAt, null);
  assert.equal(rejected.lastError, 'needs work');
  const rejectEvent = tasks.events(cTask.id).at(-1);
  assert.equal(rejectEvent.eventType, 'rejected');
  assert.equal(rejectEvent.actorType, 'owner');

  tasks.claim(cTask.id, { member: 'peer2', now: 540 });
  tasks.complete(cTask.id, { actor: 'peer2', status: TASK_STATE.REVIEW, now: 550 });
  const rejectedInProgress = tasks.reject(cTask.id, {
    actor: 'coordinator',
    reason: 'fix in place',
    reopenTo: 'in_progress',
    now: 560,
  });
  assert.equal(rejectedInProgress.status, TASK_STATE.IN_PROGRESS);
  assert.equal(rejectedInProgress.owner, 'peer2');

  // Cancel blocks downstream pending dependents.
  const d = tasks.create({ title: 'D', now: 600 });
  const e = tasks.create({ title: 'E', dependsOn: [d.id], now: 600 });
  assert.equal(e.status, TASK_STATE.PENDING);
  const cancelled = tasks.cancel(d.id, { actor: 'coordinator', reason: 'obsolete', now: 610 });
  assert.equal(cancelled.task.status, TASK_STATE.CANCELLED);
  assert.equal(cancelled.task.owner, null);
  assert.equal(cancelled.task.lastError, 'obsolete');
  assert.deepEqual(cancelled.blocked, [e.id]);
  const eAfterCancel = tasks.get(e.id);
  assert.equal(eAfterCancel.blockedReason, `upstream_cancelled:${d.id}`);
  assert.equal(tasks.events(d.id).at(-1).eventType, 'cancelled');
  assert.throws(
    () => tasks.cancel(d.id, { actor: 'coordinator' }),
    (err) => err.code === 'TASK_CONFLICT',
  );
  assert.throws(
    () => tasks.cancel(a.id, { actor: 'coordinator' }),
    (err) => err.code === 'TASK_CONFLICT',
  );

  // Failure propagates blocked_reason to downstream pending dependents.
  const f = tasks.create({ title: 'F', now: 700 });
  const g = tasks.create({ title: 'G', dependsOn: [f.id], now: 700 });
  tasks.claim(f.id, { member: 'peer1', now: 710 });
  const failed = tasks.fail(f.id, {
    actor: 'peer1',
    error: new Error('boom'),
    now: 720,
  });
  assert.equal(failed.task.status, TASK_STATE.FAILED);
  assert.equal(failed.task.lastError, 'boom');
  assert.deepEqual(failed.blocked, [g.id]);
  assert.equal(tasks.get(g.id).blockedReason, `upstream_failed:${f.id}`);
  assert.equal(tasks.get(g.id).status, TASK_STATE.PENDING);

  // New tasks depending on failed/cancelled tasks start blocked.
  const h = tasks.create({ title: 'H', dependsOn: [f.id], now: 730 });
  assert.equal(h.blockedReason, `upstream_failed:${f.id}`);
  const i = tasks.create({
    title: 'I',
    dependsOn: [f.id],
    accept: false,
    now: 740,
  });
  assert.equal(i.status, TASK_STATE.DRAFT);
  assert.equal(i.blockedReason, `upstream_failed:${f.id}`);
  const acceptedI = tasks.accept(i.id, { actor: 'coordinator', now: 750 });
  assert.equal(acceptedI.status, TASK_STATE.PENDING);
  assert.equal(acceptedI.blockedReason, `upstream_failed:${f.id}`);
});

test('taskStateGuardsOwnershipOccAndBounds', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-task-guards');
  const tasks = backend.tasks('sw-task-guards');

  for (const status of ['completed', 'review', 'in_progress', 'failed', 'cancelled']) {
    assert.throws(
      () => tasks.create({ title: 'bad', status }),
      (err) => err.code === 'INVALID_TASK' && err.details?.field === 'status',
    );
  }
  assert.throws(
    () => tasks.create({ title: 'x', source: 'gitlab' }),
    (err) => err.code === 'INVALID_TASK' && err.details?.field === 'source',
  );
  assert.throws(
    () => tasks.create({ title: 'x', externalRef: 42 }),
    (err) => err.code === 'INVALID_TASK' && err.details?.field === 'externalRef',
  );
  assert.throws(
    () => tasks.create({ title: 'x', metadata: [] }),
    (err) => err.code === 'INVALID_TASK' && err.details?.field === 'metadata',
  );
  assert.throws(
    () => tasks.create({ title: 'x', actorType: 'robot' }),
    (err) => err.code === 'INVALID_TASK' && err.details?.field === 'actorType',
  );
  assert.throws(
    () => tasks.create({ title: 'x', description: 'd'.repeat(16001) }),
    (err) => err.code === 'INVALID_TASK' && err.details?.field === 'description',
  );

  const task = tasks.create({ title: 'Guarded', now: 100 });
  assert.throws(
    () => tasks.complete(task.id, { actor: 'peer1' }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'not_in_progress',
  );
  assert.throws(
    () => tasks.fail(task.id, { actor: 'peer1', error: 'x' }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'not_in_progress',
  );
  assert.throws(
    () => tasks.release(task.id, { actor: 'peer1' }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'not_in_progress',
  );

  tasks.claim(task.id, { member: 'peer1', now: 200 });
  assert.throws(
    () => tasks.complete(task.id, { actor: 'peer2', now: 210 }),
    (err) => err.code === 'OWNERSHIP_DENIED',
  );
  assert.throws(
    () => tasks.fail(task.id, { actor: 'peer2', error: 'x', now: 210 }),
    (err) => err.code === 'OWNERSHIP_DENIED',
  );
  assert.throws(
    () => tasks.release(task.id, { actor: 'peer2', now: 210 }),
    (err) => err.code === 'OWNERSHIP_DENIED',
  );
  assert.throws(
    () => tasks.complete(task.id, {
      actor: 'peer1',
      expectedVersion: 1,
      now: 210,
    }),
    (err) => err.code === 'TASK_CONFLICT' && err.details?.reason === 'version_mismatch',
  );
  assert.throws(
    () => tasks.complete(task.id, {
      actor: 'peer1',
      result: { blob: 'z'.repeat(33000) },
      now: 210,
    }),
    (err) => err.code === 'INVALID_TASK' && err.details?.field === 'result',
  );
  const completed = tasks.complete(task.id, {
    actor: 'peer1',
    expectedVersion: 2,
    result: { ok: true },
    now: 220,
  });
  assert.equal(completed.task.status, TASK_STATE.COMPLETED);
  assert.equal(completed.task.version, 3);

  // Owner override works for complete, fail, and release.
  const owned = tasks.create({ title: 'Owner completion', now: 300 });
  tasks.claim(owned.id, { member: 'peer1', now: 310 });
  const ownerComplete = tasks.complete(owned.id, {
    actor: 'coordinator',
    isOwner: true,
    now: 320,
  });
  assert.equal(ownerComplete.task.status, TASK_STATE.COMPLETED);

  const ownedFail = tasks.create({ title: 'Owner fail', now: 330 });
  tasks.claim(ownedFail.id, { member: 'peer1', now: 340 });
  const ownerFailed = tasks.fail(ownedFail.id, {
    actor: 'coordinator',
    isOwner: true,
    error: 'owner stop',
    now: 350,
  });
  assert.equal(ownerFailed.task.status, TASK_STATE.FAILED);

  const ownedRelease = tasks.create({ title: 'Owner release', now: 360 });
  tasks.claim(ownedRelease.id, { member: 'peer1', now: 370 });
  const ownerReleased = tasks.release(ownedRelease.id, {
    actor: 'coordinator',
    isOwner: true,
    now: 380,
  });
  assert.equal(ownerReleased.status, TASK_STATE.READY);

  // Review failure requires isOwner; review rejection cannot be done by plain peer.
  const inReview = tasks.create({ title: 'Review fail', now: 400 });
  tasks.claim(inReview.id, { member: 'peer1', now: 410 });
  tasks.complete(inReview.id, { actor: 'peer1', status: TASK_STATE.REVIEW, now: 420 });
  assert.throws(
    () => tasks.fail(inReview.id, { actor: 'peer1', error: 'x', now: 430 }),
    (err) => err.code === 'OWNERSHIP_DENIED',
  );
  const ownerReviewFail = tasks.fail(inReview.id, {
    actor: 'coordinator',
    isOwner: true,
    error: 'owner abort',
    now: 440,
  });
  assert.equal(ownerReviewFail.task.status, TASK_STATE.FAILED);

  const root2 = await tempRoot(t);
  const limitedBackend = createSqliteBoardBackend({
    root: root2,
    limits: { maxTasksPerSpace: 2 },
    clock: () => 1000,
  });
  t.after(() => limitedBackend.close());
  limitedBackend.spaces.create('sw-task-limit');
  const limited = limitedBackend.tasks('sw-task-limit');
  limited.create({ title: 'one' });
  limited.create({ title: 'two' });
  assert.throws(
    () => limited.create({ title: 'three' }),
    (err) => err.code === 'SPACE_FULL'
      && err.details?.limit === 'tasks'
      && err.details?.maxTasksPerSpace === 2,
  );
});

test('taskListCompactDefaultLimitTruncationAndDetails', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-task-list');
  const tasks = backend.tasks('sw-task-list');

  const longDescription = 'x'.repeat(300);
  const first = tasks.create({ title: 'First', description: longDescription, now: 100 });
  tasks.claim(first.id, { member: 'peer1', now: 110 });
  tasks.complete(first.id, {
    actor: 'peer1',
    result: { big: 'payload' },
    now: 120,
  });
  for (let i = 2; i <= 60; i += 1) {
    tasks.create({ title: `Task ${i}`, description: longDescription, now: 120 + i });
  }

  const compact = tasks.list();
  assert.equal(compact.length, 50, 'default list limit is 50');
  assert.equal('result' in compact[0], false);
  assert.equal(compact[0].hasResult, true);
  assert.equal(compact[0].description.length, 240);
  assert.equal(compact[0].description, longDescription.slice(0, 240));
  assert.equal(compact[1].hasResult, false);

  const detailed = tasks.list({ limit: 60, includeDetails: true });
  assert.equal(detailed.length, 60);
  assert.deepEqual(detailed[0].result, { big: 'payload' });
  assert.equal(detailed[0].description.length, 300);
  assert.equal(tasks.list({ limit: 5 }).length, 5);
  assert.equal(tasks.list({ limit: 0 }).length, 50, 'invalid limit falls back to default');

  for (let i = 61; i <= 205; i += 1) {
    tasks.create({ title: `Task ${i}`, now: 300 + i });
  }
  assert.equal(tasks.list({ limit: 999 }).length, 200, 'limit is capped at 200');
});

test('checkExternalChangesDetectsOtherConnectionCommits', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  backend.spaces.create('sw-ext');
  assert.equal(backend.checkExternalChanges(), false);

  const other = new DatabaseSync(backend.file);
  t.after(() => other.close());
  other.exec('PRAGMA busy_timeout = 1000');
  other.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)')
    .run('external-write', '1');
  assert.equal(backend.checkExternalChanges(), true);
  assert.equal(backend.checkExternalChanges(), false, 'data_version is consumed after check');
});

test('isBusyErrorDetectsSqliteBusyDetailsAndWithBusyRetryBacksOff', async () => {
  const busy = new StoreError('PERSIST_FAILED', {
    errcode: 5,
    errstr: 'database is locked',
    message: 'database is locked',
    cause: 'database is locked',
  });
  assert.equal(isBusyError(busy), true);
  assert.equal(isBusyError(new StoreError('PERSIST_FAILED', { errcode: 6 })), true);
  assert.equal(
    isBusyError(new StoreError('PERSIST_FAILED', { cause: 'SQLITE_LOCKED' })),
    true,
  );
  const notBusy = new StoreError('PERSIST_FAILED', { errcode: 19, cause: 'constraint failed' });
  assert.equal(isBusyError(notBusy), false);
  assert.equal(isBusyError(null), false);

  let calls = 0;
  const result = await withBusyRetry(async () => {
    calls += 1;
    if (calls < 3) throw busy;
    return 'ok';
  }, { retries: 3, delayMs: 1 });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);

  await assert.rejects(
    () => withBusyRetry(async () => { throw notBusy; }, { retries: 2, delayMs: 1 }),
    (err) => err === notBusy,
  );
});
