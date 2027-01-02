import { StoreError } from '../../contract/domain-errors.js';
import { SPACE_STATE } from '../../contract/constants.js';
import {
  LIMITS,
  validateSpaceId,
  validateDescription,
  validateTitle,
} from '../../contract/board-schemas.js';

const SPACE_COLS = 'id, state, description, title, created_at, closed_at, next_seq, next_task_number';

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
    nextTaskNumber: Number(row.next_task_number ?? 1),
  };
}

function pruneClosedTo(ctx, keepAtMost) {
  const totalRow = ctx.stmt('SELECT COUNT(*) AS n FROM spaces').get();
  let total = Number(totalRow.n) || 0;
  if (total <= keepAtMost) return [];
  const closedRows = ctx
    .stmt(
      `SELECT s.id FROM spaces s
        WHERE s.state = 'closed'
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.space = s.id)
        ORDER BY COALESCE(s.closed_at, 0) ASC, s.created_at ASC, s.id ASC`,
    )
    .all();
  const pruned = [];
  const deleteSpace = ctx.stmt('DELETE FROM spaces WHERE id = ?');
  let idx = 0;
  while (total > keepAtMost && idx < closedRows.length) {
    const id = closedRows[idx].id;
    deleteSpace.run(id);
    pruned.push(id);
    total -= 1;
    idx += 1;
  }
  return pruned;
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
      const existing = ctx
        .stmt(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      if (existing) {
        return { created: false, space: spaceRow(existing), pruned: [] };
      }

      const maxSpaces = ctx.limits.maxSpaces ?? LIMITS.maxSpaces;
      // Only closed spaces may be pruned; open spaces are never deleted.
      const pruned = pruneClosedTo(ctx, Math.max(0, maxSpaces - 1));

      const totalRow = ctx.stmt('SELECT COUNT(*) AS n FROM spaces').get();
      const total = Number(totalRow.n) || 0;
      if (total >= maxSpaces) {
        const openRows = ctx
          .stmt(
            `SELECT s.id AS id, s.title AS title,
                    (SELECT COUNT(*) FROM agents a
                      WHERE a.space = s.id
                        AND a.added_by IS NOT NULL
                        AND a.killed = 0
                        AND a.state != 'killed') AS live_peers
               FROM spaces s
              WHERE s.state = 'open'
              ORDER BY s.created_at ASC, s.id ASC`,
          )
          .all();
        const openList = openRows.map((row) => ({
          id: row.id,
          title: row.title ?? null,
          livePeers: Number(row.live_peers) || 0,
        }));
        const ids = openList.map((item) => item.id).join(', ');
        throw new StoreError('SPACE_LIMIT', {
          maxSpaces,
          openSpaces: openList.length,
          spaces: openList,
          message: ids.length > 0
            ? `All swarm space slots are open (${ids}); close an inactive space with /swarm-close before creating a new one`
            : 'All swarm space slots are open; close an inactive space with /swarm-close before creating a new one',
        });
      }

      const createdAt = attrs.createdAt !== undefined ? attrs.createdAt : ctx.clock();
      const description = attrs.description ?? '';
      const title = attrs.title ?? null;
      ctx
        .stmt(
          `INSERT INTO spaces(id, state, description, title, created_at, closed_at, next_seq, next_task_number)
           VALUES (?, 'open', ?, ?, ?, NULL, 1, 1)`,
        )
        .run(space, description, title, createdAt);
      const created = ctx
        .stmt(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      return { created: true, space: spaceRow(created), pruned };
    });
  }

  get(space) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      return spaceRow(row);
    });
  }

  list() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx
        .stmt(`SELECT ${SPACE_COLS} FROM spaces ORDER BY id ASC`)
        .all();
      return rows.map(spaceRow);
    });
  }

  countOpen() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt("SELECT COUNT(*) AS n FROM spaces WHERE state = 'open'")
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
      ctx.stmt('UPDATE spaces SET title = ? WHERE id = ?').run(title, space);
      const row = ctx
        .stmt(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      return spaceRow(row);
    });
  }

  close(space, attrs = {}) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const row = ctx
        .stmt(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      if (row.state === SPACE_STATE.CLOSED) return spaceRow(row);
      const closedAt = attrs.closedAt !== undefined ? attrs.closedAt : ctx.clock();
      ctx
        .stmt("UPDATE spaces SET state = 'closed', closed_at = ? WHERE id = ?")
        .run(closedAt, space);
      const updated = ctx
        .stmt(`SELECT ${SPACE_COLS} FROM spaces WHERE id = ?`)
        .get(space);
      return spaceRow(updated);
    });
  }

  delete(space) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const row = ctx.stmt('SELECT id FROM spaces WHERE id = ?').get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      ctx.stmt('DELETE FROM spaces WHERE id = ?').run(space);
    });
  }

  pruneClosed() {
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const maxSpaces = ctx.limits.maxSpaces ?? LIMITS.maxSpaces;
      return pruneClosedTo(ctx, maxSpaces);
    });
  }

  allocateSeq(space) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const row = ctx
        .stmt('SELECT state, next_seq FROM spaces WHERE id = ?')
        .get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      if (row.state !== SPACE_STATE.OPEN) throw new StoreError('SPACE_CLOSED', { space });
      const seq = Number(row.next_seq);
      ctx.stmt('UPDATE spaces SET next_seq = ? WHERE id = ?').run(seq + 1, space);
      return seq;
    });
  }

  allocateTaskNumber(space) {
    validateSpaceId(space);
    const ctx = this.ctx;
    return ctx.transaction(() => {
      const row = ctx
        .stmt('SELECT state, next_task_number FROM spaces WHERE id = ?')
        .get(space);
      if (!row) throw new StoreError('UNKNOWN_SPACE', { space });
      if (row.state !== SPACE_STATE.OPEN) throw new StoreError('SPACE_CLOSED', { space });
      const number = Number(row.next_task_number ?? 1);
      ctx.stmt('UPDATE spaces SET next_task_number = ? WHERE id = ?').run(number + 1, space);
      return number;
    });
  }
}
