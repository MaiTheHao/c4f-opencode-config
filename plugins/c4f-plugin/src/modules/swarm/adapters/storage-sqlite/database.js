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
  next_seq INTEGER NOT NULL,
  next_task_number INTEGER NOT NULL DEFAULT 1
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
  cleanup_state TEXT NOT NULL DEFAULT 'none',
  cleanup_error TEXT,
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
CREATE TABLE IF NOT EXISTS channel_reads (
  space TEXT NOT NULL,
  member_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(space, member_id, channel),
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
CREATE TABLE IF NOT EXISTS wake_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space TEXT NOT NULL,
  seq INTEGER,
  delivery_key TEXT NOT NULL,
  member_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'wake',
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  locked_at INTEGER,
  locked_by TEXT,
  last_error TEXT,
  payload_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  delivered_at INTEGER,
  UNIQUE(space, delivery_key, member_id),
  FOREIGN KEY(space) REFERENCES spaces(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_wake_deliveries_state
  ON wake_deliveries(space, state, next_attempt_at);
CREATE TABLE IF NOT EXISTS tasks (
  space TEXT NOT NULL,
  id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ready',
  priority TEXT NOT NULL DEFAULT 'normal',
  labels_json TEXT NOT NULL DEFAULT '[]',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  owner TEXT,
  created_by TEXT,
  accepted_by TEXT,
  accepted_at INTEGER,
  claimed_at INTEGER,
  completed_at INTEGER,
  branch TEXT,
  commit_sha TEXT,
  result_json TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'local',
  external_ref TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  blocked_reason TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(space, id),
  UNIQUE(space, number),
  FOREIGN KEY(space) REFERENCES spaces(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tasks_status
  ON tasks(space, status, number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_external
  ON tasks(space, source, external_ref)
  WHERE external_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS task_deps (
  space TEXT NOT NULL,
  task_id TEXT NOT NULL,
  depends_on_id TEXT NOT NULL,
  PRIMARY KEY(space, task_id, depends_on_id),
  FOREIGN KEY(space, task_id) REFERENCES tasks(space, id) ON DELETE CASCADE,
  FOREIGN KEY(space, depends_on_id) REFERENCES tasks(space, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_task_deps_reverse
  ON task_deps(space, depends_on_id, task_id);
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space TEXT NOT NULL,
  task_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor TEXT,
  actor_type TEXT NOT NULL DEFAULT 'peer',
  payload_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(space) REFERENCES spaces(id) ON DELETE CASCADE,
  FOREIGN KEY(space, task_id) REFERENCES tasks(space, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_task_events_task
  ON task_events(space, task_id, id);
`;

const REQUIRED_TABLES = [
  'spaces',
  'agents',
  'channels',
  'channel_subscriptions',
  'messages',
  'channel_reads',
  'wake_deliveries',
  'tasks',
  'task_deps',
  'task_events',
];

const DROP_TABLES = [
  'task_events',
  'task_deps',
  'tasks',
  'wake_deliveries',
  'channel_reads',
  'messages',
  'agents',
  'channel_subscriptions',
  'channels',
  'spaces',
  'meta',
];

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

/**
 * Extract informative persistence error details, preserving node:sqlite
 * `errcode`/`errstr` so BUSY/LOCKED retries keep working.
 */
export function persistErrorDetails(err) {
  const errcode = err?.errcode ?? null;
  const errstr = err?.errstr ?? null;
  const message = err?.message ? String(err.message) : null;
  let cause;
  if (err?.code === 'ERR_SQLITE_ERROR') {
    if (errstr && message && errstr !== message) cause = `${errstr}: ${message}`;
    else cause = errstr || message || 'ERR_SQLITE_ERROR';
  } else {
    const parts = [];
    const add = (value) => {
      if (value === null || value === undefined) return;
      const text = String(value);
      if (text.length > 0 && !parts.includes(text)) parts.push(text);
    };
    add(err?.code);
    add(errstr);
    add(message);
    cause = parts.join(': ') || String(err);
  }
  return { errcode, errstr, message, cause };
}

function failPersist(err, details = {}) {
  return new StoreError('PERSIST_FAILED', {
    ...details,
    ...persistErrorDetails(err),
  });
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name)
    .filter((name) => !name.startsWith('sqlite_'));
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
    for (const table of DROP_TABLES) {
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

function backupBeforeReset(db, { file, schemaValue, diagnostics } = {}) {
  if (typeof file !== 'string' || file.length === 0 || file === ':memory:') return;
  const suffix = schemaValue === null || schemaValue === undefined || schemaValue === ''
    ? 'old'
    : schemaValue;
  const bakFile = `${file}.v${suffix}.bak`;
  if (existsSync(bakFile)) return;
  try {
    db.exec(`VACUUM INTO '${bakFile.replace(/'/g, "''")}'`);
  } catch (err) {
    try {
      diagnostics?.record?.({
        module: 'swarm',
        phase: 'database',
        code: 'db-backup-failed',
        message: `failed to back up board database to ${bakFile}: ${err?.message ?? String(err)}`,
      });
    } catch {
      // Diagnostics must never break database opening.
    }
  }
}

function ensureSchema(db, { file, diagnostics } = {}) {
  const tables = tableNames(db);
  if (tables.length === 0) {
    createFreshSchema(db);
    return;
  }

  const schemaRow = readMeta(db).find((row) => row.key === 'schema');
  const schemaValue = schemaRow === undefined ? null : String(schemaRow.value);
  const schemaNumber = schemaValue === null ? 0 : Number(schemaValue);
  if (Number.isFinite(schemaNumber)) {
    if (schemaNumber > BOARD_SCHEMA) {
      throw new StoreError('LEGACY_STATE', {
        message: 'database schema is newer than supported version',
        schema: schemaNumber,
        supported: BOARD_SCHEMA,
      });
    }
    if (schemaNumber === BOARD_SCHEMA) {
      const present = new Set(tables);
      const missing = REQUIRED_TABLES.filter((name) => !present.has(name));
      if (missing.length === 0) return;
      // A partially created v4 database (e.g. crash mid-reset) is rebuilt.
      backupBeforeReset(db, { file, schemaValue, diagnostics });
      createFreshSchema(db);
      return;
    }
  }

  // Pre-production board data is not migrated; outdated schemas are reset hard
  // to the current schema version (v4 redesign is explicitly approved).
  backupBeforeReset(db, { file, schemaValue, diagnostics });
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
    ensureSchema(db, { file, diagnostics });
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
