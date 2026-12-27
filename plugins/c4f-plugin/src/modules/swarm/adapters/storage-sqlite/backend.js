import { randomUUID } from 'node:crypto';
import { BusError, StoreError } from '../../contract/domain-errors.js';
import { SPACE_STATE } from '../../contract/constants.js';
import { LIMITS, validateSpaceId } from '../../contract/board-schemas.js';
import { resolveClock } from '../../core/helpers.js';
import { BOARD_SCHEMA, openBoardDatabase } from './database.js';
import { SqliteSpaceStore } from './space-store.js';
import { SqliteRosterStore, rowToMember } from './roster.js';
import { SqliteChannelStore } from './channels.js';
import { SqliteMessageLogStore } from './message-log.js';

export { BOARD_SCHEMA };

const MAX_CACHED_STATEMENTS = 128;

function mapError(err) {
  if (err instanceof BusError || err instanceof StoreError) return err;
  return new StoreError('PERSIST_FAILED', {
    cause: err?.code ?? String(err?.message ?? err),
  });
}

export function createSqliteBoardBackend({ root, limits = {}, clock, diagnostics } = {}) {
  const merged = { ...LIMITS, ...limits };
  const now = resolveClock(clock);
  const { db, file } = openBoardDatabase({ root, limits: merged, diagnostics });

  try {
    db.exec('BEGIN IMMEDIATE');
    const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
    const putMeta = db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)');
    if (!getMeta.get('schema')) putMeta.run('schema', String(BOARD_SCHEMA));
    if (!getMeta.get('serverId')) putMeta.run('serverId', randomUUID());
    if (!getMeta.get('createdAt')) putMeta.run('createdAt', String(now()));
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // best effort
    }
    try {
      db.close();
    } catch {
      // best effort
    }
    throw new StoreError('PERSIST_FAILED', {
      file,
      cause: err?.code ?? String(err?.message ?? err),
    });
  }

  let closed = false;
  let txDepth = 0;
  const statementCache = new Map();
  const spaceStats = new Map();

  function assertOpen() {
    if (closed) throw new StoreError('PERSIST_FAILED', { cause: 'CLOSED' });
  }

  function stmt(sql) {
    assertOpen();
    const cached = statementCache.get(sql);
    if (cached) return cached;
    const prepared = db.prepare(sql);
    if (statementCache.size < MAX_CACHED_STATEMENTS) {
      statementCache.set(sql, prepared);
    }
    return prepared;
  }

  function guard(fn) {
    assertOpen();
    try {
      return fn();
    } catch (err) {
      throw mapError(err);
    }
  }

  function transaction(fn) {
    assertOpen();
    if (txDepth > 0) {
      try {
        return fn();
      } catch (err) {
        throw mapError(err);
      }
    }
    let began = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      began = true;
      txDepth = 1;
      const result = fn();
      db.exec('COMMIT');
      began = false;
      txDepth = 0;
      return result;
    } catch (err) {
      if (began) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // best effort
        }
        // Rolled back writes may have advanced cached space statistics.
        spaceStats.clear();
      }
      txDepth = 0;
      throw mapError(err);
    }
  }

  function requireSpace(space) {
    assertOpen();
    try {
      const row = stmt('SELECT id, state, next_seq FROM spaces WHERE id = ?').get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      return row;
    } catch (err) {
      throw mapError(err);
    }
  }

  function requireOpenSpace(space) {
    const row = requireSpace(space);
    if (row.state !== SPACE_STATE.OPEN) throw new StoreError('SPACE_CLOSED', { space });
    return row;
  }

  const ctx = {
    db,
    file,
    clock: now,
    limits: merged,
    guard,
    transaction,
    requireSpace,
    requireOpenSpace,
    mapError,
    stmt,
    spaceStats,
  };

  const spaceStore = new SqliteSpaceStore(ctx);
  ctx.spaceStore = spaceStore;

  function roster(space) {
    validateSpaceId(space);
    requireSpace(space);
    return new SqliteRosterStore(ctx, space);
  }

  function channels(space) {
    validateSpaceId(space);
    requireSpace(space);
    return new SqliteChannelStore(ctx, space);
  }

  function log(space) {
    validateSpaceId(space);
    requireSpace(space);
    return new SqliteMessageLogStore(ctx, space);
  }

  function resolveSession(sessionID) {
    if (sessionID === null || sessionID === undefined) return null;
    return guard(() => {
      const row = stmt(`SELECT * FROM agents WHERE session_id = ? LIMIT 1`).get(sessionID);
      if (!row) return null;
      return { space: row.space, member: rowToMember(row) };
    });
  }

  function meta() {
    return guard(() => {
      const rows = stmt('SELECT key, value FROM meta').all();
      const map = {};
      for (const row of rows) map[row.key] = row.value;
      const spaceRows = stmt('SELECT id FROM spaces ORDER BY id ASC').all();
      return {
        schema: Number(map.schema ?? BOARD_SCHEMA),
        serverId: map.serverId,
        createdAt: Number(map.createdAt ?? 0),
        spaces: spaceRows.map((row) => row.id),
        limits: { ...merged },
      };
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    statementCache.clear();
    spaceStats.clear();
    try {
      db.close();
    } catch {
      // best effort
    }
  }

  return {
    spaces: spaceStore,
    roster,
    channels,
    log,
    resolveSession,
    transaction,
    meta,
    limits: merged,
    file,
    close,
  };
}
