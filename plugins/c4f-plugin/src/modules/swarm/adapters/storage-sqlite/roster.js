import { StoreError } from '../../contract/domain-errors.js';
import { CLEANUP_STATE, MEMBER_STATE } from '../../contract/constants.js';

const MEMBER_COLS = `space, id, description, session_id, model, wake_mode, state,
  wait_since, last_read_seq, last_nudged_seq, killed, added_by, workspace,
  workspace_path, cleanup_state, cleanup_error, updated_at`;

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

function checkName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new StoreError('INVALID_ID', { name });
  }
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function rowToMember(row) {
  if (!row) return null;
  return {
    space: row.space,
    name: row.id,
    sessionID: row.session_id ?? null,
    model: row.model ?? null,
    wakeMode: row.wake_mode,
    state: row.state,
    waitSince: row.wait_since === null || row.wait_since === undefined
      ? null
      : Number(row.wait_since),
    lastReadSeq: Number(row.last_read_seq) || 0,
    lastNudgedSeq: Number(row.last_nudged_seq) || 0,
    killed: Boolean(row.killed),
    addedBy: row.added_by ?? null,
    workspace: row.workspace,
    workspacePath: row.workspace_path ?? null,
    cleanupState: row.cleanup_state ?? CLEANUP_STATE.NONE,
    cleanupError: row.cleanup_error ?? null,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function coerceMember(space, name, fields) {
  return {
    space,
    name,
    sessionID: fields.sessionID ?? null,
    model: fields.model ?? null,
    wakeMode: fields.wakeMode ?? 'mentions',
    state: fields.state ?? MEMBER_STATE.STOPPED,
    waitSince: fields.waitSince === null || fields.waitSince === undefined
      ? null
      : toNumber(fields.waitSince, null),
    lastReadSeq: toNumber(fields.lastReadSeq, 0),
    lastNudgedSeq: toNumber(fields.lastNudgedSeq, 0),
    killed: Boolean(fields.killed),
    addedBy: fields.addedBy ?? null,
    workspace: fields.workspace ?? 'inherit',
    workspacePath: fields.workspacePath ?? null,
    cleanupState: fields.cleanupState ?? CLEANUP_STATE.NONE,
    cleanupError: fields.cleanupError ?? null,
    updatedAt: toNumber(fields.updatedAt, 0),
  };
}

function assertUniqueSession(ctx, space, name, sessionID) {
  if (sessionID === null || sessionID === undefined) return;
  const other = ctx
    .stmt(
      `SELECT space, id FROM agents
        WHERE session_id = ? AND NOT (space = ? AND id = ?)
        LIMIT 1`,
    )
    .get(sessionID, space, name);
  if (other) {
    throw new StoreError('NAME_CONFLICT', {
      sessionID,
      space: other.space,
      name: other.id,
    });
  }
}

export class SqliteRosterStore {
  constructor(ctx, space) {
    this.ctx = ctx;
    this.space = space;
  }

  get(name) {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt(`SELECT ${MEMBER_COLS} FROM agents WHERE space = ? AND id = ?`)
        .get(this.space, name);
      return rowToMember(row);
    });
  }

  list() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx
        .stmt(`SELECT ${MEMBER_COLS} FROM agents WHERE space = ? ORDER BY rowid ASC`)
        .all(this.space);
      return rows.map(rowToMember);
    });
  }

  put(member) {
    if (!member || typeof member !== 'object') {
      throw new StoreError('INVALID_ID', { name: member?.name });
    }
    const name = member.name;
    checkName(name);
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existingRow = ctx
        .stmt(`SELECT ${MEMBER_COLS} FROM agents WHERE space = ? AND id = ?`)
        .get(space, name);
      const existing = rowToMember(existingRow);
      if (existing && existing.killed) {
        throw new StoreError('NAME_CONFLICT', { space, name });
      }
      const base = existing ?? {
        sessionID: null,
        model: null,
        wakeMode: 'mentions',
        state: MEMBER_STATE.STOPPED,
        waitSince: null,
        lastReadSeq: 0,
        lastNudgedSeq: 0,
        killed: false,
        addedBy: null,
        workspace: 'inherit',
        workspacePath: null,
        cleanupState: CLEANUP_STATE.NONE,
        cleanupError: null,
      };
      const merged = { ...base };
      for (const key of Object.keys(base)) {
        if (member[key] !== undefined) merged[key] = member[key];
      }
      merged.updatedAt = ctx.clock();
      const record = coerceMember(space, name, merged);
      const description = member.description !== undefined
        ? String(member.description)
        : (existingRow?.description ?? '');

      assertUniqueSession(ctx, space, name, record.sessionID);

      ctx
        .stmt(
          `INSERT INTO agents(space, id, description, session_id, model, wake_mode,
                              state, wait_since, last_read_seq, last_nudged_seq, killed,
                              added_by, workspace, workspace_path, cleanup_state,
                              cleanup_error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space, id) DO UPDATE SET
             description = excluded.description,
             session_id = excluded.session_id,
             model = excluded.model,
             wake_mode = excluded.wake_mode,
             state = excluded.state,
             wait_since = excluded.wait_since,
             last_read_seq = excluded.last_read_seq,
             last_nudged_seq = excluded.last_nudged_seq,
             killed = excluded.killed,
             added_by = excluded.added_by,
             workspace = excluded.workspace,
             workspace_path = excluded.workspace_path,
             cleanup_state = excluded.cleanup_state,
             cleanup_error = excluded.cleanup_error,
             updated_at = excluded.updated_at`,
        )
        .run(
          space,
          name,
          description,
          record.sessionID,
          record.model,
          record.wakeMode,
          record.state,
          record.waitSince,
          record.lastReadSeq,
          record.lastNudgedSeq,
          record.killed ? 1 : 0,
          record.addedBy,
          record.workspace,
          record.workspacePath,
          record.cleanupState,
          record.cleanupError,
          record.updatedAt,
        );

      const row = ctx
        .stmt(`SELECT ${MEMBER_COLS} FROM agents WHERE space = ? AND id = ?`)
        .get(space, name);
      return rowToMember(row);
    });
  }

  update(name, patch = {}) {
    checkName(name);
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existingRow = ctx
        .stmt(`SELECT ${MEMBER_COLS} FROM agents WHERE space = ? AND id = ?`)
        .get(space, name);
      if (!existingRow) throw new StoreError('UNKNOWN_TARGET', { space, name });
      const merged = { ...rowToMember(existingRow) };
      const fields = [
        'sessionID', 'model', 'wakeMode', 'state', 'waitSince',
        'lastReadSeq', 'lastNudgedSeq', 'killed', 'addedBy', 'workspace',
        'workspacePath', 'cleanupState', 'cleanupError',
      ];
      for (const key of fields) {
        if (patch[key] !== undefined) merged[key] = patch[key];
      }
      merged.updatedAt = patch.updatedAt !== undefined ? patch.updatedAt : ctx.clock();
      const record = coerceMember(space, name, merged);
      const description = patch.description !== undefined
        ? String(patch.description)
        : (existingRow.description ?? '');

      assertUniqueSession(ctx, space, name, record.sessionID);

      ctx
        .stmt(
          `UPDATE agents SET
             description = ?, session_id = ?, model = ?, wake_mode = ?,
             state = ?, wait_since = ?, last_read_seq = ?, last_nudged_seq = ?,
             killed = ?, added_by = ?, workspace = ?, workspace_path = ?,
             cleanup_state = ?, cleanup_error = ?, updated_at = ?
           WHERE space = ? AND id = ?`,
        )
        .run(
          description,
          record.sessionID,
          record.model,
          record.wakeMode,
          record.state,
          record.waitSince,
          record.lastReadSeq,
          record.lastNudgedSeq,
          record.killed ? 1 : 0,
          record.addedBy,
          record.workspace,
          record.workspacePath,
          record.cleanupState,
          record.cleanupError,
          record.updatedAt,
          space,
          name,
        );
      const row = ctx
        .stmt(`SELECT ${MEMBER_COLS} FROM agents WHERE space = ? AND id = ?`)
        .get(space, name);
      return rowToMember(row);
    });
  }

  delete(name) {
    checkName(name);
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      ctx.stmt('DELETE FROM agents WHERE space = ? AND id = ?').run(space, name);
    });
  }

  findBySession(sessionID) {
    if (sessionID === null || sessionID === undefined) return null;
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt(`SELECT ${MEMBER_COLS} FROM agents WHERE space = ? AND session_id = ? LIMIT 1`)
        .get(this.space, sessionID);
      return rowToMember(row);
    });
  }

  countLivePeers() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt(
          `SELECT COUNT(*) AS n FROM agents
            WHERE space = ? AND added_by IS NOT NULL AND killed = 0 AND state != ?`,
        )
        .get(this.space, MEMBER_STATE.KILLED);
      return Number(row.n) || 0;
    });
  }

  listCleanupPending() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx
        .stmt(
          `SELECT ${MEMBER_COLS} FROM agents
            WHERE space = ? AND killed = 1
              AND cleanup_state IN ('pending', 'failed')
            ORDER BY rowid ASC`,
        )
        .all(this.space);
      return rows.map(rowToMember);
    });
  }
}
