import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { StoreError } from '../../contract/domain-errors.js';
import { MESSAGE_KIND } from '../../contract/constants.js';

export const BOARD_SCHEMA = 2;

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
  role TEXT NOT NULL,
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

function migratedByteSize(record) {
  return Buffer.byteLength(`${JSON.stringify(record)}\n`, 'utf8');
}

function migrateV1ToV2(db, oldMetaRows, now) {
  const existingTables = new Set(tableNames(db));
  const oldSpaces = existingTables.has('spaces')
    ? db.prepare('SELECT * FROM spaces').all()
    : [];
  const oldAgents = existingTables.has('agents')
    ? db.prepare('SELECT * FROM agents').all()
    : [];
  const oldMessages = existingTables.has('messages')
    ? db.prepare('SELECT * FROM messages').all()
    : [];

  for (const table of ['messages', 'agents', 'channel_subscriptions', 'channels', 'spaces', 'meta']) {
    if (existingTables.has(table)) db.exec(`DROP TABLE ${table}`);
  }

  db.exec(SCHEMA_DDL);

  const metaMap = new Map();
  for (const row of oldMetaRows) metaMap.set(String(row.key), String(row.value));
  metaMap.set('schema', String(BOARD_SCHEMA));
  const putMeta = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
  for (const [key, value] of metaMap) putMeta.run(key, value);

  const insertSpace = db.prepare(
    `INSERT INTO spaces(id, state, description, title, created_at, closed_at, next_seq)
     VALUES (?, 'closed', ?, NULL, ?, ?, ?)`,
  );
  const insertChannel = db.prepare(
    `INSERT INTO channels(space, name, topic, created_by, archived, created_at)
     VALUES (?, 'main', NULL, NULL, 0, ?)`,
  );
  const insertAgent = db.prepare(
    `INSERT INTO agents(space, id, description, role, session_id, model, wake_mode,
                        state, wait_since, last_read_seq, last_nudged_seq, killed,
                        added_by, workspace, workspace_path, updated_at)
     VALUES (?, ?, ?, 'worker', NULL, NULL, 'mentions', 'stopped', NULL, 0, 0, 0,
             NULL, 'inherit', NULL, ?)`,
  );
  const insertMessage = db.prepare(
    `INSERT INTO messages(space, seq, kind, "from", text, channel, control_json, time, byte_size)
     VALUES (?, ?, ?, ?, ?, 'main', NULL, ?, ?)`,
  );

  const spaceCreatedAt = new Map();
  for (const row of oldSpaces) {
    const createdAtRaw = Number(row.created_at);
    const createdAt = Number.isFinite(createdAtRaw) ? createdAtRaw : now;
    const nextRaw = Number(row.next_seq);
    const nextSeq = Number.isFinite(nextRaw) ? nextRaw : 1;
    const description = typeof row.description === 'string' ? row.description : '';
    insertSpace.run(row.id, description, createdAt, now, nextSeq);
    insertChannel.run(row.id, createdAt);
    spaceCreatedAt.set(row.id, createdAt);
  }

  for (const row of oldAgents) {
    if (row.space === null || row.space === undefined || row.id === null || row.id === undefined) {
      continue;
    }
    if (!spaceCreatedAt.has(row.space)) continue;
    const updatedRaw = Number(row.updated_at);
    const updatedAt = Number.isFinite(updatedRaw) ? updatedRaw : now;
    const description = typeof row.description === 'string' ? row.description : '';
    insertAgent.run(row.space, String(row.id), description, updatedAt);
  }

  for (const row of oldMessages) {
    if (row.space === null || row.space === undefined || !spaceCreatedAt.has(row.space)) {
      continue;
    }
    const seqRaw = Number(row.seq);
    if (!Number.isFinite(seqRaw)) continue;
    const kind = row.kind === 'join' ? MESSAGE_KIND.CONTROL : MESSAGE_KIND.POST;
    const from = row.sender === undefined ? null : row.sender;
    const text = typeof row.body === 'string' ? row.body : '';
    const tsRaw = Number(row.ts);
    const time = Number.isFinite(tsRaw) ? tsRaw : 0;
    const record = { seq: seqRaw, from, text, kind, channel: 'main', time };
    insertMessage.run(
      row.space,
      seqRaw,
      kind,
      from,
      text,
      time,
      migratedByteSize(record),
    );
  }
}

function ensureV2(db, now) {
  const tables = tableNames(db);
  if (tables.length === 0) {
    db.exec('BEGIN IMMEDIATE');
    try {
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
    return;
  }

  const oldMetaRows = readMeta(db);
  const schemaRow = oldMetaRows.find((row) => row.key === 'schema');
  const schemaValue = schemaRow === undefined ? null : String(schemaRow.value);
  const msgCols = tableColumns(db, 'messages');
  const agentCols = tableColumns(db, 'agents');
  const legacyColumns = msgCols.includes('type')
    || msgCols.includes('sender')
    || msgCols.includes('body')
    || msgCols.includes('client_msg_id')
    || msgCols.includes('refs_json')
    || (msgCols.length > 0 && !msgCols.includes('channel'))
    || agentCols.includes('extra_json')
    || (agentCols.length > 0 && !agentCols.includes('session_id'));

  if (schemaValue !== null && schemaValue !== '1' && schemaValue !== String(BOARD_SCHEMA)) {
    throw new Error(`unsupported board schema ${schemaValue}`);
  }

  if (schemaValue === String(BOARD_SCHEMA) && !legacyColumns) {
    return;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    migrateV1ToV2(db, oldMetaRows, now);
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

export function resolveStateDir(root) {
  return path.join(root, 'local', 'agents', 'swarm_state');
}

export function openBoardDatabase({ root, limits = {}, clock } = {}) {
  if (!root || typeof root !== 'string') {
    throw new StoreError('PERSIST_FAILED', { cause: 'openBoardDatabase requires {root}' });
  }
  const stateDir = resolveStateDir(root);
  const legacyChecks = [
    path.join(root, 'state.json'),
    path.join(root, 'state', 'state.json'),
    path.join(stateDir, 'state.json'),
  ];
  for (const legacyPath of legacyChecks) {
    if (existsSync(legacyPath)) {
      throw new StoreError('LEGACY_STATE', { path: legacyPath });
    }
  }
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, 'bus.db');
  const now = typeof clock === 'function' ? clock() : Date.now();
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`PRAGMA synchronous = ${synchronousMode(limits)}`);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA temp_store = MEMORY');
    ensureV2(db, now);
  } catch (err) {
    try {
      db.close();
    } catch {
      // best effort
    }
    if (err instanceof StoreError) throw err;
    throw failPersist(err, { file });
  }
  return { db, file, stateDir };
}
