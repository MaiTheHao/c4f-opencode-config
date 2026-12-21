import { stat } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';

import { nowFrom } from '../../shared/clock.js';
import { decodeMaybeJson, extractStoreEntryCredential, opencodeDataDir } from '../extractor.js';

const MAX_TABLES = 40;
const MAX_ROWS_PER_TABLE = 300;
const DB_FILES = ['opencode-stable.db', 'opencode.db'];

function collectCandidates(root, integrationID, now) {
  const found = [];
  const seen = new WeakSet();

  function walk(value, anchored, depth) {
    if (depth > 8 || value === undefined || value === null) return false;
    if (typeof value === 'string') {
      const decoded = decodeMaybeJson(value);
      if (decoded !== value && decoded && typeof decoded === 'object') {
        return walk(decoded, anchored, depth + 1);
      }
      return false;
    }
    if (value instanceof Uint8Array) {
      try {
        return walk(new TextDecoder().decode(value), anchored, depth + 1);
      } catch {
        return false;
      }
    }
    if (typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);

    if (Array.isArray(value)) {
      let hasOauth = false;
      for (const item of value) {
        if (walk(item, anchored, depth + 1)) hasOauth = true;
      }
      return hasOauth;
    }

    if (value.active === false || value.isActive === false || value.active === 0) return false;

    const isAnchored = anchored || Object.values(value).some((entry) => entry === integrationID);

    if (isAnchored) {
      const credential = extractStoreEntryCredential(value, integrationID, now);
      if (credential) {
        found.push(credential);
        if (credential.kind === 'oauth') return true;
      }
    }

    let hasOauth = false;
    for (const entry of Object.values(value)) {
      if (entry && typeof entry === 'object') {
        if (walk(entry, isAnchored, depth + 1)) hasOauth = true;
      } else if (typeof entry === 'string' && /^\s*[\[{]/.test(entry)) {
        const decoded = decodeMaybeJson(entry);
        if (decoded && typeof decoded === 'object' && walk(decoded, isAnchored, depth + 1)) hasOauth = true;
      }
    }
    return hasOauth;
  }

  walk(root, false, 0);
  return found;
}

function tableRank(name) {
  if (/auth|credential|integration|account|config/i.test(name)) return 0;
  if (/session|message|prompt|event|snapshot|blob|part/i.test(name)) return 2;
  return 1;
}

async function openReadOnly(dbPath) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    return {
      name: 'node:sqlite',
      all(sql, params = []) {
        return db.prepare(sql).all(...params);
      },
      close() {
        db.close();
      },
    };
  } catch {
    // Fall through to bun:sqlite when node:sqlite is unavailable.
  }
  try {
    const bun = await import('bun:sqlite');
    const db = new bun.Database(dbPath, { readonly: true });
    return {
      name: 'bun:sqlite',
      all(sql, params = []) {
        return db.query(sql).all(...params);
      },
      close() {
        db.close();
      },
    };
  } catch {
    return undefined;
  }
}

async function candidateDbPaths({ env, homedir }) {
  const dir = opencodeDataDir(env, homedir);
  const existing = [];
  for (const fileName of DB_FILES) {
    const path = join(dir, fileName);
    try {
      const stats = await stat(path);
      if (stats.isFile()) existing.push({ path, mtimeMs: stats.mtimeMs });
    } catch {
      // Missing candidate DB; skip.
    }
  }
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return existing.map((entry) => entry.path);
}

/**
 * Read a credential directly from OpenCode CLI's SQLite store in read-only
 * mode. Prefers live OAuth credentials over static keys and ignores expired
 * OAuth entries.
 */
export async function readStoreDbCredential(integrationID, opts = {}) {
  if (typeof integrationID !== 'string' || !integrationID) return undefined;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const homedir = typeof opts.homedir === 'string' && opts.homedir ? opts.homedir : osHomedir();
  const now = nowFrom(opts.clock);
  const dbPaths = await candidateDbPaths({ env, homedir });

  let bestKeyCredential;
  for (const dbPath of dbPaths) {
    let connection;
    try {
      connection = await openReadOnly(dbPath);
    } catch {
      connection = undefined;
    }
    if (!connection) continue;

    try {
      let tableRows;
      try {
        tableRows = connection.all("SELECT name FROM sqlite_master WHERE type = 'table'");
      } catch {
        continue;
      }
      const tables = tableRows
        .map((row, index) => ({ name: String(row?.name ?? ''), index }))
        .filter((entry) => entry.name && !entry.name.startsWith('sqlite_'))
        .map((entry) => ({ ...entry, rank: tableRank(entry.name) }))
        .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
        .slice(0, MAX_TABLES);

      for (const table of tables) {
        const quoted = `"${table.name.replaceAll('"', '""')}"`;
        let rows;
        try {
          rows = connection.all(`SELECT * FROM ${quoted} LIMIT ${MAX_ROWS_PER_TABLE}`);
        } catch {
          continue;
        }
        for (const row of rows) {
          const candidates = collectCandidates(row, integrationID, now);
          for (const candidate of candidates) {
            if (candidate.kind === 'oauth') return candidate;
            if (candidate.kind === 'key' && !bestKeyCredential) bestKeyCredential = candidate;
          }
        }
      }
    } finally {
      try {
        connection.close();
      } catch {
        // Ignore close errors on readonly handles.
      }
    }
  }
  return bestKeyCredential;
}
