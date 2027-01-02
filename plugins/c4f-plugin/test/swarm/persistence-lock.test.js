import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openBoardDatabase,
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
} from '../../src/modules/swarm/adapters/storage-sqlite/database.js';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { LIMITS } from '../../src/modules/swarm/contract/board-schemas.js';
import { isBusyError, withBusyRetry } from '../../src/modules/swarm/core/helpers.js';

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'c4f-swarm-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('busy_timeout is set first with configurable default 1000ms', async (t) => {
  assert.equal(DEFAULT_SQLITE_BUSY_TIMEOUT_MS, 1000);
  assert.equal(LIMITS.sqliteBusyTimeoutMs, 1000);

  const originalExec = DatabaseSync.prototype.exec;
  const statements = [];
  DatabaseSync.prototype.exec = function patchedExec(sql) {
    statements.push(String(sql));
    return originalExec.call(this, sql);
  };
  try {
    const root = await tempRoot(t);
    const opened = openBoardDatabase({ root, limits: { sqliteBusyTimeoutMs: 150 } });
    t.after(() => opened.db.close());
    assert.equal(statements[0], 'PRAGMA busy_timeout = 150');
    const journalIndex = statements.findIndex((sql) => /PRAGMA journal_mode/i.test(sql));
    assert.ok(journalIndex > 0, 'journal_mode follows busy_timeout');
    const timeoutRow = opened.db.prepare('PRAGMA busy_timeout').get();
    assert.equal(timeoutRow.timeout, 150);

    statements.length = 0;
    const root2 = await tempRoot(t);
    const defaultOpened = openBoardDatabase({ root: root2 });
    t.after(() => defaultOpened.db.close());
    assert.equal(statements[0], 'PRAGMA busy_timeout = 1000');
    assert.equal(defaultOpened.db.prepare('PRAGMA busy_timeout').get().timeout, 1000);
  } finally {
    DatabaseSync.prototype.exec = originalExec;
  }
});

test('held writer lock fails bounded by busy_timeout (~150ms not 5s)', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({
    root,
    limits: { sqliteBusyTimeoutMs: 150 },
  });
  t.after(() => backend.close());
  backend.spaces.create('sw-seed');

  const locker = new DatabaseSync(backend.file);
  t.after(() => {
    try { locker.exec('ROLLBACK'); } catch { /* ignore */ }
    try { locker.close(); } catch { /* ignore */ }
  });
  locker.exec('BEGIN IMMEDIATE');
  locker.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lock', 'held');

  const started = Date.now();
  await assert.rejects(
    () => Promise.resolve().then(() => backend.transaction(() => {
      backend.spaces.create('sw-blocked');
    })),
    (err) => err.code === 'PERSIST_FAILED',
  );
  const elapsed = Date.now() - started;
  t.diagnostic(`busy lock wait elapsed=${elapsed}ms`);
  assert.ok(elapsed >= 100, `lock wait too short (${elapsed}ms)`);
  assert.ok(elapsed < 1500, `lock wait not bounded by busy_timeout (${elapsed}ms)`);

  // Release the lock; retry succeeds quickly.
  locker.exec('ROLLBACK');
  const retryStarted = Date.now();
  const created = backend.transaction(() => backend.spaces.create('sw-unblocked'));
  assert.equal(created.created, true);
  assert.ok(Date.now() - retryStarted < 500, 'retry after release is quick');
});

test('v3 reset writes a WAL-safe backup before upgrading schema', async (t) => {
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
    CREATE TABLE spaces (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    INSERT INTO spaces(id, state) VALUES ('sw-persisted', 'open');
  `);
  raw.close();

  const backend = createSqliteBoardBackend({ root });
  t.after(() => backend.close());
  assert.equal(backend.meta().schema, 4);
  const bakFile = `${file}.v3.bak`;
  assert.equal(existsSync(bakFile), true);
  const backup = new DatabaseSync(bakFile);
  t.after(() => backup.close());
  assert.equal(backup.prepare("SELECT value FROM meta WHERE key = 'schema'").get().value, '3');
  assert.equal(backup.prepare('SELECT id FROM spaces').get().id, 'sw-persisted');
});

test('busy errors preserve node:sqlite errcode 5 and withBusyRetry recovers', async (t) => {
  const root = await tempRoot(t);
  const backend = createSqliteBoardBackend({
    root,
    limits: { sqliteBusyTimeoutMs: 50 },
  });
  t.after(() => backend.close());
  backend.spaces.create('sw-seed');

  const locker = new DatabaseSync(backend.file);
  t.after(() => {
    try { locker.exec('ROLLBACK'); } catch { /* ignore */ }
    try { locker.close(); } catch { /* ignore */ }
  });
  locker.exec('BEGIN IMMEDIATE');
  locker.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lock', 'held');

  let captured;
  try {
    backend.transaction(() => backend.spaces.create('sw-blocked'));
  } catch (err) {
    captured = err;
  }
  assert.ok(captured, 'write under held lock fails');
  assert.equal(captured.code, 'PERSIST_FAILED');
  assert.equal(captured.details?.errcode, 5);
  assert.equal(captured.details?.errstr, 'database is locked');
  assert.equal(captured.details?.cause, 'database is locked');
  assert.equal(isBusyError(captured), true);

  let attempts = 0;
  const created = await withBusyRetry(() => Promise.resolve().then(() => {
    attempts += 1;
    if (attempts === 2) {
      // Release the lock before the retry attempt acquires it.
      locker.exec('ROLLBACK');
    }
    return backend.transaction(() => backend.spaces.create('sw-retried'));
  }), { retries: 3, delayMs: 5 });
  assert.equal(attempts, 2);
  assert.equal(created.created, true);
  assert.equal(backend.spaces.get('sw-retried').state, 'open');
});
