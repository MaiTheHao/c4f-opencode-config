import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SWARM_DB =
  process.env.SWARM_DB || path.resolve(HERE, '../../../../local/agents/swarm_state/bus.db');

async function openSwarmDb(dbPath) {
  if (!existsSync(dbPath)) {
    throw new Error(`swarm database not found: ${dbPath} (pass --swarm-db or set SWARM_DB)`);
  }
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(dbPath, { readOnly: true });
}

function agentRows(db, space) {
  return db
    .prepare('SELECT id, session_id FROM agents WHERE space = ? AND session_id IS NOT NULL ORDER BY rowid')
    .all(space);
}

function latestSpace(db) {
  const row = db
    .prepare('SELECT space FROM agents WHERE session_id IS NOT NULL GROUP BY space ORDER BY MAX(updated_at) DESC LIMIT 1')
    .get();
  return row?.space ?? null;
}

/**
 * Resolves --space / --session / env to member sessions.
 * OpenCode API owns session data; swarm bus DB is only used to map a swarm
 * space to its member session ids (there is no OpenCode API for that map).
 */
export async function resolveScope(api, options) {
  const entries = [];
  const seen = new Set();

  function add(sessionId, label, source) {
    if (!sessionId || seen.has(sessionId)) return;
    seen.add(sessionId);
    entries.push({ sessionId, label: label || null, source });
  }

  const spaces = options.spaces ?? [];
  const sessions = options.sessions ?? [];
  const swarmDbPath = options.swarmDb || DEFAULT_SWARM_DB;

  if (spaces.length > 0) {
    const db = await openSwarmDb(swarmDbPath);
    try {
      for (const space of spaces) {
        const rows = agentRows(db, space);
        if (rows.length === 0) {
          throw new Error(`no member sessions found for space ${space}`);
        }
        for (const row of rows) add(row.session_id, row.id, 'space');
      }
    } finally {
      db.close();
    }
  }

  for (const sessionId of sessions) add(sessionId, null, 'session');

  if (entries.length === 0) {
    const envSession = (process.env.OPENCODE_SESSION_ID || '').trim();
    if (envSession) {
      add(envSession, null, 'env');
    } else if (existsSync(swarmDbPath)) {
      const db = await openSwarmDb(swarmDbPath);
      try {
        const space = latestSpace(db);
        if (space) {
          for (const row of agentRows(db, space)) add(row.session_id, row.id, 'space');
        }
      } finally {
        db.close();
      }
    }
    if (entries.length === 0) {
      throw new Error('no session selected: pass --space or --session (or set OPENCODE_SESSION_ID)');
    }
  }

  await Promise.all(entries.map(async (entry) => {
    if (entry.label) return;
    try {
      const session = await api.getSession(entry.sessionId);
      entry.label = session?.title || entry.sessionId;
    } catch {
      entry.label = entry.sessionId;
    }
  }));

  return entries;
}
