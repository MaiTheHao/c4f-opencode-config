import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { StoreError } from '../../contract/domain-errors.js';
import { BOARD_SCHEMA_VERSION } from '../../contract/version.js';
import { positiveFinite } from '../../../../shared/index.js';

export const BOARD_SCHEMA = BOARD_SCHEMA_VERSION;
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 1000;

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  title TEXT,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  next_seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  space TEXT NOT NULL,
  id TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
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
  PRIMARY KEY(space, id),
  FOREIGN KEY(space) REFERENCES spaces(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_session
  ON agents(session_id)
  WHERE session_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS channels (
  space TEXT NOT NULL,
  name TEXT NOT NULL,
  topic TEXT,
  created_by TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(space, name),
  FOREIGN KEY(space) REFERENCES spaces(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS channel_subscriptions (
  space TEXT NOT NULL,
  channel TEXT NOT NULL,
  member_id TEXT NOT NULL,
  subscribed_at_seq INTEGER NOT NULL DEFAULT 0,
  is_home INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(space, channel, member_id),
  FOREIGN KEY(space) REFERENCES spaces(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS messages (
  space TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  "from" TEXT,
  text TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'main',
  control_json TEXT,
  time INTEGER NOT NULL,
  byte_size INTEGER NOT NULL,
  PRIMARY KEY(space, seq),
  FOREIGN KEY(space) REFERENCES spaces(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_messages_channel_seq
  ON messages(space, channel, seq);
`;

const SYNCHRONOUS_MODES = new Set(['OFF', 'NORMAL', 'FULL', 'EXTRA']);
const SYNCHRONOUS_BY_NUMBER = ['OFF', 'NORMAL', 'FULL', 'EXTRA'];

function synchronousMode(limits) {
  const raw = limits?.synchronous;
  if (typeof raw === 'string') {
    const mode = raw.trim().toUpperCase();
    if (SYNCHRONOUS_MODES.has(mode)) return mode;
  }
  if (typeof raw === 'number' && Number.isInteger(raw) && SYNCHRONOUS_BY_NUMBER[raw]) {
    return SYNCHRONOUS_BY_NUMBER[raw];
  }
  return 'NORMAL';
}

function failPersist(err, details = {}) {
  return new StoreError('PERSIST_FAILED', {
    ...details,
    cause: err?.code ?? String(err?.message ?? err),
  });
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name)
    .filter((name) => !name.startsWith('sqlite_'));
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function readMeta(db) {
  if (!tableNames(db).includes('meta')) return [];
  try {
    return db.prepare('SELECT key, value FROM meta').all();
  } catch {
    return [];
  }
}

function createFreshSchema(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['messages', 'agents', 'channel_subscriptions', 'channels', 'spaces', 'meta']) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    db.exec(SCHEMA_DDL);
    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)')
      .run('schema', String(BOARD_SCHEMA));
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // best effort
    }
    throw err;
  }
}

function ensureSchema(db) {
  const tables = tableNames(db);
  if (tables.length === 0) {
    createFreshSchema(db);
    return;
  }

  const schemaRow = readMeta(db).find((row) => row.key === 'schema');
  const schemaValue = schemaRow === undefined ? null : String(schemaRow.value);
  const agentCols = tableColumns(db, 'agents');
  const hasRole = agentCols.includes('role');
  if (schemaValue === String(BOARD_SCHEMA) && !hasRole) return;

  // Pre-production board data is not migrated; outdated schemas are reset hard.
  createFreshSchema(db);
}

export function resolveStateDir(root) {
  return path.join(root, 'local', 'agents', 'swarm');
}

export function resolveLegacyStateDir(root) {
  return path.join(root, 'local', 'agents', 'swarm_state');
}

export function canonicalBoardFile(root) {
  return path.join(resolveStateDir(root), 'board.db');
}

export function legacyBoardFile(root) {
  return path.join(resolveLegacyStateDir(root), 'bus.db');
}

export function resolveBoardFile(root) {
  const canonical = canonicalBoardFile(root);
  if (existsSync(canonical)) return { file: canonical, stateDir: resolveStateDir(root), legacy: false };
  const legacy = legacyBoardFile(root);
  if (existsSync(legacy)) {
    return { file: legacy, stateDir: resolveLegacyStateDir(root), legacy: true };
  }
  return { file: canonical, stateDir: resolveStateDir(root), legacy: false };
}

export function openBoardDatabase({ root, limits = {}, diagnostics } = {}) {
  if (!root || typeof root !== 'string') {
    throw new StoreError('PERSIST_FAILED', { cause: 'openBoardDatabase requires {root}' });
  }
  const stateDir = resolveStateDir(root);
  const legacyDir = resolveLegacyStateDir(root);
  const legacyChecks = [
    path.join(root, 'state.json'),
    path.join(root, 'state', 'state.json'),
    path.join(stateDir, 'state.json'),
    path.join(legacyDir, 'state.json'),
  ];
  for (const legacyPath of legacyChecks) {
    if (existsSync(legacyPath)) {
      throw new StoreError('LEGACY_STATE', { path: legacyPath });
    }
  }
  const resolved = resolveBoardFile(root);
  if (!resolved.legacy) {
    mkdirSync(resolved.stateDir, { recursive: true });
  } else {
    try {
      diagnostics?.record?.({
        module: 'swarm',
        phase: 'database',
        code: 'legacy-db-fallback',
        message: `using legacy board database ${resolved.file}`,
      });
    } catch {
      // Diagnostics must never break database opening.
    }
  }
  const file = resolved.file;
  const busyTimeoutMs = Math.floor(
    positiveFinite(Number(limits?.sqliteBusyTimeoutMs), DEFAULT_SQLITE_BUSY_TIMEOUT_MS),
  );
  const db = new DatabaseSync(file);
  try {
    // `busy_timeout` must be applied before any locking PRAGMA or schema work.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`PRAGMA synchronous = ${synchronousMode(limits)}`);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA temp_store = MEMORY');
    ensureSchema(db);
  } catch (err) {
    try {
      db.close();
    } catch {
      // best effort
    }
    if (err instanceof StoreError) throw err;
    throw failPersist(err, { file });
  }
  return { db, file, stateDir: resolved.stateDir };
}
