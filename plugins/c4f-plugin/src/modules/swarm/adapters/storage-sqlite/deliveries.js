import { StoreError } from '../../contract/domain-errors.js';
import { DELIVERY_STATE } from '../../contract/constants.js';

const DELIVERY_COLS = `id, space, seq, delivery_key, member_id, kind, state, attempts,
  next_attempt_at, locked_at, locked_by, last_error, payload_json, created_at,
  updated_at, delivered_at`;

function parseJson(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function nullableNumber(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function deliveryRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    space: row.space,
    seq: nullableNumber(row.seq),
    deliveryKey: row.delivery_key,
    memberId: row.member_id,
    kind: row.kind,
    state: row.state,
    attempts: Number(row.attempts) || 0,
    nextAttemptAt: Number(row.next_attempt_at) || 0,
    lockedAt: nullableNumber(row.locked_at),
    lockedBy: row.locked_by ?? null,
    lastError: row.last_error ?? null,
    payload: parseJson(row.payload_json),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    deliveredAt: nullableNumber(row.delivered_at),
  };
}

function errorText(error) {
  if (error === null || error === undefined) return null;
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string') return error.message;
  return String(error);
}

function numericId(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (parsed > 0) return parsed;
  }
  return null;
}

function positiveLimit(value, fallback) {
  const raw = Number(value);
  if (Number.isInteger(raw) && raw > 0) return raw;
  return fallback;
}

export class SqliteDeliveryStore {
  constructor(ctx, space) {
    this.ctx = ctx;
    this.space = space;
  }

  resolveKey(idOrKey) {
    const id = numericId(idOrKey);
    if (id !== null) return { clause: 'id = ?', params: [id] };
    if (typeof idOrKey === 'string' && idOrKey.length > 0) {
      return { clause: 'delivery_key = ?', params: [idOrKey] };
    }
    if (idOrKey && typeof idOrKey === 'object') {
      const nestedId = numericId(idOrKey.id);
      if (nestedId !== null) return { clause: 'id = ?', params: [nestedId] };
      const memberId = idOrKey.memberId ?? idOrKey.member_id;
      if (typeof idOrKey.deliveryKey === 'string' && idOrKey.deliveryKey.length > 0) {
        if (memberId !== undefined) {
          return {
            clause: 'delivery_key = ? AND member_id = ?',
            params: [idOrKey.deliveryKey, String(memberId)],
          };
        }
        return { clause: 'delivery_key = ?', params: [idOrKey.deliveryKey] };
      }
      if (idOrKey.seq !== undefined && memberId !== undefined) {
        const seq = Number(idOrKey.seq);
        if (!Number.isFinite(seq)) {
          throw new StoreError('INVALID_ID', { field: 'seq', seq: idOrKey.seq });
        }
        return {
          clause: 'delivery_key = ? AND member_id = ?',
          params: [`msg:${Math.floor(seq)}`, String(memberId)],
        };
      }
    }
    throw new StoreError('INVALID_ID', { delivery: idOrKey });
  }

  get(id) {
    const idNum = numericId(id);
    if (idNum === null) return null;
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt(`SELECT ${DELIVERY_COLS} FROM wake_deliveries WHERE space = ? AND id = ?`)
        .get(this.space, idNum);
      return deliveryRow(row);
    });
  }

  enqueue(input = {}) {
    const ctx = this.ctx;
    const space = this.space;
    let seq = null;
    if (input.seq !== undefined && input.seq !== null) {
      const seqRaw = Number(input.seq);
      if (!Number.isFinite(seqRaw) || seqRaw < 0) {
        throw new StoreError('INVALID_ID', { field: 'seq', seq: input.seq });
      }
      seq = Math.floor(seqRaw);
    }
    if (typeof input.memberId !== 'string' || input.memberId.length === 0) {
      throw new StoreError('INVALID_ID', { field: 'memberId', memberId: input.memberId });
    }
    const memberId = input.memberId;
    const kind = typeof input.kind === 'string' && input.kind.length > 0
      ? input.kind
      : 'wake';
    let deliveryKey = null;
    if (typeof input.deliveryKey === 'string' && input.deliveryKey.length > 0) {
      deliveryKey = input.deliveryKey;
    } else if (seq !== null) {
      deliveryKey = `msg:${seq}`;
    }
    if (!deliveryKey) {
      throw new StoreError('INVALID_ACTION', {
        field: 'deliveryKey',
        message: 'deliveryKey is required when seq is not provided',
      });
    }
    const payloadJson = input.payload === undefined || input.payload === null
      ? null
      : JSON.stringify(input.payload);
    const now = input.now !== undefined && input.now !== null ? Number(input.now) : ctx.clock();
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      // INSERT OR IGNORE never resurrects an existing dead/in_flight/delivered row.
      ctx
        .stmt(
          `INSERT OR IGNORE INTO wake_deliveries(
             space, seq, delivery_key, member_id, kind, state, attempts,
             next_attempt_at, locked_at, locked_by, last_error, payload_json,
             created_at, updated_at, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          space,
          seq,
          deliveryKey,
          memberId,
          kind,
          DELIVERY_STATE.PENDING,
          payloadJson,
          now,
          now,
        );
      const row = ctx
        .stmt(
          `SELECT ${DELIVERY_COLS} FROM wake_deliveries
            WHERE space = ? AND delivery_key = ? AND member_id = ?`,
        )
        .get(space, deliveryKey, memberId);
      return deliveryRow(row);
    });
  }

  resetStaleInFlight(options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const now = options.now !== undefined && options.now !== null ? Number(options.now) : ctx.clock();
    const staleLockMs = options.staleLockMs !== undefined && options.staleLockMs !== null
      ? Math.max(0, Number(options.staleLockMs) || 0)
      : 0;
    const cutoff = now - staleLockMs;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const result = ctx
        .stmt(
          `UPDATE wake_deliveries SET
             state = ?, locked_at = NULL, locked_by = NULL, updated_at = ?
           WHERE space = ? AND state = ?
             AND (locked_at IS NULL OR locked_at <= ?)`,
        )
        .run(DELIVERY_STATE.PENDING, now, space, DELIVERY_STATE.IN_FLIGHT, cutoff);
      return Number(result.changes) || 0;
    });
  }

  claimDue(options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const now = options.now !== undefined && options.now !== null ? Number(options.now) : ctx.clock();
    const limit = positiveLimit(options.limit, 20);
    const lockOwner = typeof options.lockOwner === 'string' && options.lockOwner.length > 0
      ? options.lockOwner
      : 'local';
    const staleLockMs = options.staleLockMs !== undefined && options.staleLockMs !== null
      ? Math.max(0, Number(options.staleLockMs) || 0)
      : 60000;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const cutoff = now - staleLockMs;
      ctx
        .stmt(
          `UPDATE wake_deliveries SET
             state = ?, locked_at = NULL, locked_by = NULL, updated_at = ?
           WHERE space = ? AND state = ?
             AND locked_at IS NOT NULL AND locked_at <= ?`,
        )
        .run(DELIVERY_STATE.PENDING, now, space, DELIVERY_STATE.IN_FLIGHT, cutoff);
      const dueRows = ctx
        .stmt(
          `SELECT id FROM wake_deliveries
            WHERE space = ? AND state = ? AND next_attempt_at <= ?
            ORDER BY seq ASC, id ASC LIMIT ?`,
        )
        .all(space, DELIVERY_STATE.PENDING, now, limit);
      const claimed = [];
      const claimOneSql = `UPDATE wake_deliveries SET
          state = ?, locked_at = ?, locked_by = ?, updated_at = ?
        WHERE id = ? AND state = ?`;
      const selectById = `SELECT ${DELIVERY_COLS} FROM wake_deliveries
        WHERE space = ? AND id = ?`;
      for (const due of dueRows) {
        const result = ctx
          .stmt(claimOneSql)
          .run(DELIVERY_STATE.IN_FLIGHT, now, lockOwner, now, due.id, DELIVERY_STATE.PENDING);
        if (Number(result.changes) !== 1) continue;
        const row = ctx.stmt(selectById).get(space, due.id);
        if (row) claimed.push(deliveryRow(row));
      }
      return claimed;
    });
  }

  claimOne(idOrKey, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const now = options.now !== undefined && options.now !== null ? Number(options.now) : ctx.clock();
    const lockOwner = typeof options.lockOwner === 'string' && options.lockOwner.length > 0
      ? options.lockOwner
      : 'local';
    const staleLockMs = options.staleLockMs !== undefined && options.staleLockMs !== null
      ? Math.max(0, Number(options.staleLockMs) || 0)
      : 60000;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const key = this.resolveKey(idOrKey);
      const cutoff = now - staleLockMs;
      ctx
        .stmt(
          `UPDATE wake_deliveries SET
             state = ?, locked_at = NULL, locked_by = NULL, updated_at = ?
           WHERE space = ? AND ${key.clause} AND state = ?
             AND locked_at IS NOT NULL AND locked_at <= ?`,
        )
        .run(DELIVERY_STATE.PENDING, now, space, ...key.params, DELIVERY_STATE.IN_FLIGHT, cutoff);
      const result = ctx
        .stmt(
          `UPDATE wake_deliveries SET
             state = ?, locked_at = ?, locked_by = ?, updated_at = ?
           WHERE space = ? AND ${key.clause} AND state = ?`,
        )
        .run(
          DELIVERY_STATE.IN_FLIGHT,
          now,
          lockOwner,
          now,
          space,
          ...key.params,
          DELIVERY_STATE.PENDING,
        );
      if (Number(result.changes) !== 1) return null;
      const row = ctx
        .stmt(
          `SELECT ${DELIVERY_COLS} FROM wake_deliveries
            WHERE space = ? AND ${key.clause}`,
        )
        .get(space, ...key.params);
      return deliveryRow(row);
    });
  }

  markDelivered(idOrKey, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const now = options.now !== undefined && options.now !== null ? Number(options.now) : ctx.clock();
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const key = this.resolveKey(idOrKey);
      ctx
        .stmt(
          `UPDATE wake_deliveries SET
             state = ?, delivered_at = ?, updated_at = ?, last_error = NULL,
             locked_at = NULL, locked_by = NULL
           WHERE space = ? AND ${key.clause}`,
        )
        .run(DELIVERY_STATE.DELIVERED, now, now, space, ...key.params);
      const row = ctx
        .stmt(
          `SELECT ${DELIVERY_COLS} FROM wake_deliveries
            WHERE space = ? AND ${key.clause}`,
        )
        .get(space, ...key.params);
      return deliveryRow(row);
    });
  }

  recordAttemptFailure(idOrKey, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const now = options.now !== undefined && options.now !== null ? Number(options.now) : ctx.clock();
    const nextAttemptAt = options.nextAttemptAt !== undefined && options.nextAttemptAt !== null
      ? Number(options.nextAttemptAt)
      : now;
    const dead = options.dead === true;
    const lastError = errorText(options.error);
    const state = dead ? DELIVERY_STATE.DEAD : DELIVERY_STATE.PENDING;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const key = this.resolveKey(idOrKey);
      ctx
        .stmt(
          `UPDATE wake_deliveries SET
             attempts = attempts + 1, state = ?, next_attempt_at = ?,
             last_error = ?, locked_at = NULL, locked_by = NULL, updated_at = ?
           WHERE space = ? AND ${key.clause}
             AND state IN (?, ?)`,
        )
        .run(
          state,
          nextAttemptAt,
          lastError,
          now,
          space,
          ...key.params,
          DELIVERY_STATE.IN_FLIGHT,
          DELIVERY_STATE.PENDING,
        );
      const row = ctx
        .stmt(
          `SELECT ${DELIVERY_COLS} FROM wake_deliveries
            WHERE space = ? AND ${key.clause}`,
        )
        .get(space, ...key.params);
      return deliveryRow(row);
    });
  }

  listPending(options = {}) {
    const ctx = this.ctx;
    const now = options.now !== undefined && options.now !== null ? Number(options.now) : ctx.clock();
    const limit = positiveLimit(options.limit, 100);
    return ctx.guard(() => {
      const rows = ctx
        .stmt(
          `SELECT ${DELIVERY_COLS} FROM wake_deliveries
            WHERE space = ? AND state = ? AND next_attempt_at <= ?
            ORDER BY seq ASC, id ASC LIMIT ?`,
        )
        .all(this.space, DELIVERY_STATE.PENDING, now, limit);
      return rows.map(deliveryRow);
    });
  }

  listByState(states, options = {}) {
    const ctx = this.ctx;
    const list = (Array.isArray(states) ? states : [states])
      .filter((state) => typeof state === 'string' && state.length > 0);
    if (list.length === 0) return [];
    const limit = positiveLimit(options.limit, 100);
    const placeholders = list.map(() => '?').join(', ');
    return ctx.guard(() => {
      const rows = ctx.db
        .prepare(
          `SELECT ${DELIVERY_COLS} FROM wake_deliveries
            WHERE space = ? AND state IN (${placeholders})
            ORDER BY seq ASC, id ASC LIMIT ?`,
        )
        .all(this.space, ...list, limit);
      return rows.map(deliveryRow);
    });
  }

  summary() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const counts = {
        pending: 0,
        inFlight: 0,
        dead: 0,
        delivered: 0,
      };
      const rows = ctx
        .stmt(
          `SELECT state, COUNT(*) AS n FROM wake_deliveries
            WHERE space = ? GROUP BY state`,
        )
        .all(this.space);
      for (const row of rows) {
        const count = Number(row.n) || 0;
        if (row.state === DELIVERY_STATE.IN_FLIGHT) counts.inFlight = count;
        else if (Object.hasOwn(counts, row.state)) counts[row.state] = count;
      }
      const deadRows = ctx
        .stmt(
          `SELECT seq, member_id, attempts, last_error, updated_at
             FROM wake_deliveries
            WHERE space = ? AND state = ?
            ORDER BY updated_at DESC, id DESC LIMIT 10`,
        )
        .all(this.space, DELIVERY_STATE.DEAD);
      const deadLetters = deadRows.map((row) => ({
        seq: nullableNumber(row.seq),
        memberId: row.member_id,
        attempts: Number(row.attempts) || 0,
        lastError: row.last_error ?? null,
        updatedAt: Number(row.updated_at) || 0,
      }));
      return { ...counts, deadLetters };
    });
  }

  clearForMember(memberId) {
    const ctx = this.ctx;
    const space = this.space;
    const now = ctx.clock();
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const result = ctx
        .stmt(
          `UPDATE wake_deliveries SET
             state = ?, last_error = COALESCE(last_error, 'member_killed'),
             locked_at = NULL, locked_by = NULL, updated_at = ?
           WHERE space = ? AND member_id = ? AND state = ?`,
        )
        .run(DELIVERY_STATE.DEAD, now, space, memberId, DELIVERY_STATE.PENDING);
      return Number(result.changes) || 0;
    });
  }
}
