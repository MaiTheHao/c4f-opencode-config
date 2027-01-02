import { BusError, StoreError } from '../../contract/domain-errors.js';
import { validateChannelName, validateDescription } from '../../contract/board-schemas.js';
import { rowToMember } from './roster.js';

const CHANNEL_COLS = 'space, name, topic, created_by, archived, created_at';
const SUB_COLS = 'channel, member_id, subscribed_at_seq, is_home';

function channelRow(row) {
  if (!row) return null;
  return {
    space: row.space,
    name: row.name,
    topic: row.topic ?? null,
    createdBy: row.created_by ?? null,
    archived: Boolean(row.archived),
    createdAt: Number(row.created_at) || 0,
  };
}

function subRow(row) {
  if (!row) return null;
  return {
    channel: row.channel,
    memberId: row.member_id,
    subscribedAtSeq: Number(row.subscribed_at_seq) || 0,
    isHome: Boolean(row.is_home),
  };
}

export class SqliteChannelStore {
  constructor(ctx, space) {
    this.ctx = ctx;
    this.space = space;
  }

  ensureMain() {
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      const existing = ctx
        .stmt(`SELECT ${CHANNEL_COLS} FROM channels WHERE space = ? AND name = 'main'`)
        .get(space);
      if (existing) return channelRow(existing);
      ctx.requireOpenSpace(space);
      ctx
        .stmt(
          `INSERT INTO channels(space, name, topic, created_by, archived, created_at)
           VALUES (?, 'main', NULL, NULL, 0, ?)`,
        )
        .run(space, ctx.clock());
      const row = ctx
        .stmt(`SELECT ${CHANNEL_COLS} FROM channels WHERE space = ? AND name = 'main'`)
        .get(space);
      return channelRow(row);
    });
  }

  create(channel, attrs = {}) {
    validateChannelName(channel);
    if (channel === 'main') throw new BusError('INVALID_CHANNEL', { channel });
    if (attrs.topic !== undefined && attrs.topic !== null) validateDescription(attrs.topic);
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = ctx
        .stmt('SELECT name FROM channels WHERE space = ? AND name = ?')
        .get(space, channel);
      if (existing) throw new StoreError('NAME_CONFLICT', { space, channel });
      ctx
        .stmt(
          `INSERT INTO channels(space, name, topic, created_by, archived, created_at)
           VALUES (?, ?, ?, ?, 0, ?)`,
        )
        .run(
          space,
          channel,
          attrs.topic ?? null,
          attrs.createdBy ?? null,
          attrs.createdAt !== undefined ? attrs.createdAt : ctx.clock(),
        );
      const row = ctx
        .stmt(`SELECT ${CHANNEL_COLS} FROM channels WHERE space = ? AND name = ?`)
        .get(space, channel);
      return channelRow(row);
    });
  }

  get(channel) {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt(`SELECT ${CHANNEL_COLS} FROM channels WHERE space = ? AND name = ?`)
        .get(this.space, channel);
      if (!row) throw new StoreError('NOT_FOUND', { space: this.space, channel });
      return channelRow(row);
    });
  }

  list() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx
        .stmt(`SELECT ${CHANNEL_COLS} FROM channels WHERE space = ? ORDER BY rowid ASC`)
        .all(this.space);
      return rows.map(channelRow);
    });
  }

  archive(channel) {
    validateChannelName(channel);
    if (channel === 'main') {
      throw new BusError('INVALID_CHANNEL', { channel, reason: 'main' });
    }
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = ctx
        .stmt(`SELECT ${CHANNEL_COLS} FROM channels WHERE space = ? AND name = ?`)
        .get(space, channel);
      if (!existing) throw new StoreError('NOT_FOUND', { space, channel });
      if (!existing.archived) {
        ctx
          .stmt('UPDATE channels SET archived = 1 WHERE space = ? AND name = ?')
          .run(space, channel);
      }
      const row = ctx
        .stmt(`SELECT ${CHANNEL_COLS} FROM channels WHERE space = ? AND name = ?`)
        .get(space, channel);
      return channelRow(row);
    });
  }

  subscribe(channel, memberId, atSeq = 0, opts = {}) {
    const seqRaw = Number(atSeq);
    const seq = Number.isFinite(seqRaw) ? seqRaw : 0;
    const home = opts?.home === true;
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const channelRowExists = ctx
        .stmt('SELECT name FROM channels WHERE space = ? AND name = ?')
        .get(space, channel);
      if (!channelRowExists) throw new StoreError('NOT_FOUND', { space, channel });
      const existing = ctx
        .stmt(
          `SELECT ${SUB_COLS} FROM channel_subscriptions
            WHERE space = ? AND channel = ? AND member_id = ?`,
        )
        .get(space, channel, memberId);
      if (home) {
        ctx
          .stmt(
            'UPDATE channel_subscriptions SET is_home = 0 WHERE space = ? AND member_id = ?',
          )
          .run(space, memberId);
      }
      if (existing) {
        const subscribedAtSeq = Math.min(Number(existing.subscribed_at_seq) || 0, seq);
        const isHome = home ? 1 : (existing.is_home ? 1 : 0);
        ctx
          .stmt(
            `UPDATE channel_subscriptions
                SET subscribed_at_seq = ?, is_home = ?
              WHERE space = ? AND channel = ? AND member_id = ?`,
          )
          .run(subscribedAtSeq, isHome, space, channel, memberId);
      } else {
        ctx
          .stmt(
            `INSERT INTO channel_subscriptions(space, channel, member_id, subscribed_at_seq, is_home)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(space, channel, memberId, seq, home ? 1 : 0);
      }
      const row = ctx
        .stmt(
          `SELECT ${SUB_COLS} FROM channel_subscriptions
            WHERE space = ? AND channel = ? AND member_id = ?`,
        )
        .get(space, channel, memberId);
      return subRow(row);
    });
  }

  unsubscribe(channel, memberId) {
    validateChannelName(channel);
    if (channel === 'main') {
      throw new StoreError('FORBIDDEN', { channel, memberId, reason: 'main' });
    }
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = ctx
        .stmt(
          `SELECT ${SUB_COLS} FROM channel_subscriptions
            WHERE space = ? AND channel = ? AND member_id = ?`,
        )
        .get(space, channel, memberId);
      if (!existing) return;
      if (existing.is_home) {
        throw new StoreError('FORBIDDEN', { channel, memberId, reason: 'home' });
      }
      ctx
        .stmt(
          `DELETE FROM channel_subscriptions
            WHERE space = ? AND channel = ? AND member_id = ?`,
        )
        .run(space, channel, memberId);
    });
  }

  listForMember(memberId) {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx
        .stmt(
          `SELECT ${SUB_COLS} FROM channel_subscriptions
            WHERE space = ? AND member_id = ?
            ORDER BY channel ASC`,
        )
        .all(this.space, memberId);
      return rows.map(subRow);
    });
  }

  listAllSubscriptions() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx
        .stmt(
          `SELECT member_id, channel, subscribed_at_seq, is_home
             FROM channel_subscriptions
            WHERE space = ?
            ORDER BY member_id ASC, channel ASC`,
        )
        .all(this.space);
      return rows.map((row) => ({
        member: row.member_id,
        memberId: row.member_id,
        channel: row.channel,
        subscribedAtSeq: Number(row.subscribed_at_seq) || 0,
        isHome: Boolean(row.is_home),
      }));
    });
  }

  getReads(memberId) {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx
        .stmt(
          `SELECT channel, last_read_seq FROM channel_reads
            WHERE space = ? AND member_id = ?`,
        )
        .all(this.space, memberId);
      const reads = {};
      for (const row of rows) {
        reads[row.channel] = Number(row.last_read_seq) || 0;
      }
      return reads;
    });
  }

  getReadSeq(memberId, channel) {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt(
          `SELECT last_read_seq FROM channel_reads
            WHERE space = ? AND member_id = ? AND channel = ?`,
        )
        .get(this.space, memberId, channel);
      return Number(row?.last_read_seq) || 0;
    });
  }

  advanceRead(memberId, channel, seq, ts) {
    const ctx = this.ctx;
    const space = this.space;
    const seqRaw = Number(seq);
    const lastReadSeq = Number.isFinite(seqRaw) ? Math.max(0, Math.floor(seqRaw)) : 0;
    const updatedAt = ts !== undefined && ts !== null && Number.isFinite(Number(ts))
      ? Number(ts)
      : ctx.clock();
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      ctx
        .stmt(
          `INSERT INTO channel_reads(space, member_id, channel, last_read_seq, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(space, member_id, channel) DO UPDATE SET
             last_read_seq = MAX(last_read_seq, excluded.last_read_seq),
             updated_at = excluded.updated_at`,
        )
        .run(space, memberId, channel, lastReadSeq, updatedAt);
      const row = ctx
        .stmt(
          `SELECT last_read_seq, updated_at FROM channel_reads
            WHERE space = ? AND member_id = ? AND channel = ?`,
        )
        .get(space, memberId, channel);
      return {
        channel,
        lastReadSeq: Number(row.last_read_seq) || 0,
        updatedAt: Number(row.updated_at) || 0,
      };
    });
  }

  removeMemberReads(memberId) {
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      ctx
        .stmt('DELETE FROM channel_reads WHERE space = ? AND member_id = ?')
        .run(space, memberId);
    });
  }

  homeChannel(memberId) {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx
        .stmt(
          `SELECT channel FROM channel_subscriptions
            WHERE space = ? AND member_id = ? AND is_home = 1
            LIMIT 1`,
        )
        .get(this.space, memberId);
      return row ? row.channel : null;
    });
  }

  subscribers(channel) {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx
        .stmt(
          `SELECT a.space, a.id, a.description, a.session_id, a.model,
                  a.wake_mode, a.state, a.wait_since, a.last_read_seq,
                  a.last_nudged_seq, a.killed, a.added_by, a.workspace,
                  a.workspace_path, a.cleanup_state, a.cleanup_error,
                  a.updated_at
             FROM agents a
             JOIN channel_subscriptions s
               ON s.space = a.space AND s.member_id = a.id
            WHERE s.space = ? AND s.channel = ?
            ORDER BY a.rowid ASC`,
        )
        .all(this.space, channel);
      return rows.map(rowToMember);
    });
  }

  removeMemberSubscriptions(memberId) {
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      ctx
        .stmt('DELETE FROM channel_subscriptions WHERE space = ? AND member_id = ?')
        .run(space, memberId);
      ctx
        .stmt('DELETE FROM channel_reads WHERE space = ? AND member_id = ?')
        .run(space, memberId);
    });
  }
}
