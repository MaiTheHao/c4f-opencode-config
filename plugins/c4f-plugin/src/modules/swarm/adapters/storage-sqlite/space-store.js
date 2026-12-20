import { StoreError } from '../../contract/domain-errors.js';
import { SPACE_STATE } from '../../contract/constants.js';
import {
  LIMITS,
  validateSpaceId,
  validateDescription,
  validateTitle,
} from '../../contract/board-schemas.js';

const SPACE_COLS = 'id, state, description, title, created_at, closed_at, next_seq';

function spaceRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    state: row.state,
    description: row.description ?? '',
    title: row.title ?? null,
    createdAt: Number(row.created_at),
    closedAt: row.closed_at === null || row.closed_at === undefined ? null : Number(row.closed_at),
    nextSeq: Number(row.next_seq),
  };
}

export class SqliteSpaceStore {
  constructor(ctx) {
    this.ctx = ctx;
  }

  create(space, attrs = {}) {
    validateSpaceId(space);
    if (attrs.description !== undefined && attrs.description !== null) {
      validateDescription(attrs.description);
    }
    if (attrs.title !== undefined && attrs.title !== null) validateTitle(attrs.title);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const db = ctx.db;
      const existing = db
        .prepare(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      if (existing) {
        return { created: false, space: spaceRow(existing), pruned: [] };
      }

      const maxSpaces = ctx.limits.maxSpaces ?? LIMITS.maxSpaces;
      const openRow = db
        .prepare("SELECT COUNT(*) AS n FROM spaces WHERE state = 'open'")
        .get();
      const openCount = Number(openRow.n) || 0;
      if (openCount >= maxSpaces) {
        throw new StoreError('SPACE_LIMIT', { space, maxSpaces });
      }

      const totalRow = db.prepare('SELECT COUNT(*) AS n FROM spaces').get();
      let total = Number(totalRow.n) || 0;
      const pruned = [];
      if (total >= maxSpaces) {
        const closedRows = db
          .prepare(
            `SELECT id FROM spaces
              WHERE state = 'closed'
              ORDER BY COALESCE(closed_at, 0) ASC, created_at ASC, id ASC`,
          )
          .all();
        let idx = 0;
        const deleteSpace = db.prepare('DELETE FROM spaces WHERE id = ?');
        while (total >= maxSpaces && idx < closedRows.length) {
          const id = closedRows[idx].id;
          deleteSpace.run(id);
          pruned.push(id);
          total -= 1;
          idx += 1;
        }
      }

      const createdAt = attrs.createdAt !== undefined ? attrs.createdAt : ctx.clock();
      const description = attrs.description ?? '';
      const title = attrs.title ?? null;
      db.prepare(
        `INSERT INTO spaces(id, state, description, title, created_at, closed_at, next_seq)
         VALUES (?, 'open', ?, ?, ?, NULL, 1)`,
      ).run(space, description, title, createdAt);
      const created = db
        .prepare(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      return { created: true, space: spaceRow(created), pruned };
    });
  }

  get(space) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx.db
        .prepare(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      return spaceRow(row);
    });
  }

  list() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx.db
        .prepare(`SELECT ${SPACE_COLS} FROM spaces ORDER BY id ASC`)
        .all();
      return rows.map(spaceRow);
    });
  }

  countOpen() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx.db
        .prepare("SELECT COUNT(*) AS n FROM spaces WHERE state = 'open'")
        .get();
      return Number(row.n) || 0;
    });
  }

  setTitle(space, title) {
    validateSpaceId(space);
    validateTitle(title);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      ctx.db.prepare('UPDATE spaces SET title = ? WHERE id = ?').run(title, space);
      const row = ctx.db
        .prepare(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      return spaceRow(row);
    });
  }

  close(space, attrs = {}) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const db = ctx.db;
      const row = db
        .prepare(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      if (row.state === SPACE_STATE.CLOSED) return spaceRow(row);
      const closedAt = attrs.closedAt !== undefined ? attrs.closedAt : ctx.clock();
      db.prepare("UPDATE spaces SET state = 'closed', closed_at = ? WHERE id = ?")
        .run(closedAt, space);
      const updated = db
        .prepare(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      return spaceRow(updated);
    });
  }

  delete(space) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const row = ctx.db.prepare('SELECT id FROM spaces WHERE id = ?').get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      ctx.db.prepare('DELETE FROM spaces WHERE id = ?').run(space);
    });
  }

  pruneClosed() {
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const db = ctx.db;
      const maxSpaces = ctx.limits.maxSpaces ?? LIMITS.maxSpaces;
      const totalRow = db.prepare('SELECT COUNT(*) AS n FROM spaces').get();
      let total = Number(totalRow.n) || 0;
      if (total <= maxSpaces) return [];
      const closedRows = db
        .prepare(
          `SELECT id FROM spaces
            WHERE state = 'closed'
            ORDER BY COALESCE(closed_at, 0) ASC, created_at ASC, id ASC`,
        )
        .all();
      const pruned = [];
      const deleteSpace = db.prepare('DELETE FROM spaces WHERE id = ?');
      let idx = 0;
      while (total > maxSpaces && idx < closedRows.length) {
        const id = closedRows[idx].id;
        deleteSpace.run(id);
        pruned.push(id);
        total -= 1;
        idx += 1;
      }
      return pruned;
    });
  }

  allocateSeq(space) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const row = ctx.db
        .prepare('SELECT state, next_seq FROM spaces WHERE id = ?')
        .get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      if (row.state !== SPACE_STATE.OPEN) throw new StoreError('SPACE_CLOSED', { space });
      const seq = Number(row.next_seq);
      ctx.db.prepare('UPDATE spaces SET next_seq = ? WHERE id = ?').run(seq + 1, space);
      return seq;
    });
  }
}
