import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openBoardDatabase } from '../../src/modules/swarm/adapters/storage-sqlite/database.js';
import { createSqliteBoardBackend, BOARD_SCHEMA } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createRateLimiter } from '../../src/modules/swarm/core/rate-limiter.js';
import {
  ERROR_CODES,
  errorCategory,
  isRetryableError,
} from '../../src/modules/swarm/contract/domain-errors.js';
import { LIMITS, validateAgentName } from '../../src/modules/swarm/contract/board-schemas.js';
import { MEMBER_STATE } from '../../src/modules/swarm/contract/constants.js';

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

test('freshDatabaseIsV3WithoutRoleColumn', async (t) => {
  const root = await tempRoot(t);
  const { db } = openBoardDatabase({ root, clock: () => 1000 });
  t.after(() => db.close());
  assert.equal(BOARD_SCHEMA, 3);
  assert.equal(agentColumns(db).includes('role'), false);
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
  assert.equal(meta.value, '3');
});

test('outdatedV2SchemaResetsHardToV3', async (t) => {
  const root = await tempRoot(t);
  await writeLegacyFixture(root, { schema: 2, withRole: true });
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());

  assert.equal(backend.meta().schema, 3);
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

test('outdatedV1SchemaResetsHardToV3', async (t) => {
  const root = await tempRoot(t);
  await writeLegacyFixture(root, { schema: 1, withRole: false });
  const backend = createSqliteBoardBackend({ root, clock: () => 1000 });
  t.after(() => backend.close());
  assert.equal(backend.meta().schema, 3);
  assert.deepEqual(backend.spaces.list(), []);
  const db = new DatabaseSync(join(root, 'local', 'agents', 'swarm_state', 'bus.db'));
  t.after(() => db.close());
  assert.equal(agentColumns(db).includes('role'), false);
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

test('maxSpacesEvictsOldestConversationInsteadOfBlocking', async (t) => {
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
    { member: 'alice', channel: 'dev', subscribedAtSeq: 2 },
    { member: 'alice', channel: 'main', subscribedAtSeq: 0 },
    { member: 'bob', channel: 'ops', subscribedAtSeq: 3 },
  ]);
});

test('spaceStatsStayAccurateAcrossAppendRollbackAndPrune', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({
    root,
    limits: { maxMessagesPerSpace: 2, maxSpaces: 1 },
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

  // The rolled-back append must not count against the cached message total.
  log.append({ from: 'owner', text: 'two' });
  assert.throws(
    () => log.append({ from: 'owner', text: 'three' }),
    (err) => err.code === 'SPACE_FULL' && err.details?.limit === 'messages',
  );

  // Pruning deletes the cache entry for the evicted space, so a re-created
  // space with the same id starts from zero again.
  const created = backend.spaces.create('sw-other');
  assert.deepEqual(created.pruned, ['sw-stats']);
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
});
