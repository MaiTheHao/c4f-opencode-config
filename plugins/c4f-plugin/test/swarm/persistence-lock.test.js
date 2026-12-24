import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openBoardDatabase,
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
} from '../../src/modules/swarm/adapters/storage-sqlite/database.js';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { LIMITS } from '../../src/modules/swarm/contract/board-schemas.js';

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
