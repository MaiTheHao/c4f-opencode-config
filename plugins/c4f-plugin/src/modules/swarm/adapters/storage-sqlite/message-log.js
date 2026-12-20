import { BusError, StoreError } from '../../contract/domain-errors.js';
import { MESSAGE_KIND, MESSAGE_KINDS } from '../../contract/constants.js';
import { LIMITS } from '../../contract/board-schemas.js';

const MESSAGE_COLS = `space, seq, kind, "from", text, channel, control_json, time, byte_size`;

function buildRecord({ seq, kind, from, text, channel, control, time }) {
  const record = { seq, from, text, kind, channel };
  if (control !== undefined) record.control = control;
  record.time = time;
  return record;
}

function messageByteSize(record) {
  return Buffer.byteLength(`${JSON.stringify(record)}\n`, 'utf8');
}

function rowToMessage(row) {
  if (!row) return null;
  const record = {
    seq: Number(row.seq),
    from: row.from ?? null,
    text: row.text,
    kind: row.kind,
    channel: row.channel,
    time: Number(row.time) || 0,
  };
  if (row.control_json !== null && row.control_json !== undefined) {
    try {
      const parsed = JSON.parse(row.control_json);
      if (parsed !== null) record.control = parsed;
    } catch {
      // ignore malformed control payloads
    }
  }
  return record;
}

export class SqliteMessageLogStore {
  constructor(ctx, space) {
    this.ctx = ctx;
    this.space = space;
  }

  append(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new StoreError('INVALID_POST', {});
    }
    const kind = input.kind === undefined ? MESSAGE_KIND.POST : input.kind;
    if (!MESSAGE_KINDS.has(kind)) {
      throw new StoreError('INVALID_POST', { kind });
    }
    const from = input.from === undefined ? null : input.from;
    const text = typeof input.text === 'string' ? input.text : (input.text == null ? '' : String(input.text));
    const channel = input.channel === undefined || input.channel === null || input.channel === ''
      ? 'main'
      : input.channel;
    const ctx = this.ctx;
    const space = this.space;
    return ctx.transaction(() => {
      const time = input.time !== undefined && input.time !== null && Number.isFinite(Number(input.time))
        ? Number(input.time)
        : ctx.clock();
      let control;
      let controlJson = null;
      if (input.control !== undefined && input.control !== null) {
        const json = JSON.stringify(input.control);
        if (json !== undefined) {
          controlJson = json;
          control = JSON.parse(json);
        }
      }
      const seq = ctx.spaceStore.allocateSeq(space);
      const record = buildRecord({ seq, kind, from, text, channel, control, time });
      const byteSize = messageByteSize(record);

      const db = ctx.db;
      const channelRow = db
        .prepare('SELECT archived FROM channels WHERE space = ? AND name = ?')
        .get(space, channel);
      if (channelRow && channelRow.archived) {
        throw new BusError('INVALID_CHANNEL', { space, channel, reason: 'archived' });
      }
      const stats = db
        .prepare(
          `SELECT COUNT(*) AS count, COALESCE(SUM(byte_size), 0) AS bytes
             FROM messages WHERE space = ?`,
        )
        .get(space);
      const count = Number(stats.count) || 0;
      const bytes = Number(stats.bytes) || 0;
      const maxMessages = ctx.limits.maxMessagesPerSpace ?? LIMITS.maxMessagesPerSpace;
      if (count >= maxMessages) {
        throw new StoreError('SPACE_FULL', {
          space,
          limit: 'messages',
          maxMessagesPerSpace: maxMessages,
          count,
        });
      }
      const maxBytes = ctx.limits.maxSpaceBytes ?? LIMITS.maxSpaceBytes;
      if (bytes + byteSize > maxBytes) {
        throw new StoreError('SPACE_FULL', {
          space,
          limit: 'bytes',
          maxSpaceBytes: maxBytes,
          bytes,
          byteSize,
        });
      }

      db.prepare(
        `INSERT INTO messages(space, seq, kind, "from", text, channel, control_json, time, byte_size)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        space,
        record.seq,
        record.kind,
        record.from,
        record.text,
        record.channel,
        controlJson,
        record.time,
        byteSize,
      );
      return record;
    });
  }

  readAfter(after = 0, limit = 500) {
    const ctx = this.ctx;
    const afterSeq = Number.isFinite(Number(after)) ? Number(after) : 0;
    const lim = limit === undefined || limit === null ? 500 : Number(limit);
    return ctx.guard(() => {
      const rows = ctx.db
        .prepare(
          `SELECT ${MESSAGE_COLS} FROM messages
            WHERE space = ? AND seq > ?
            ORDER BY seq ASC LIMIT ?`,
        )
        .all(this.space, afterSeq, Number.isFinite(lim) ? lim : 500);
      return rows.map(rowToMessage);
    });
  }

  readBySeqs(seqs) {
    if (!Array.isArray(seqs) || seqs.length === 0) return [];
    const unique = [...new Set(seqs.map(Number).filter((n) => Number.isFinite(n)))];
    if (unique.length === 0) return [];
    const ctx = this.ctx;
    return ctx.guard(() => {
      const placeholders = unique.map(() => '?').join(', ');
      const rows = ctx.db
        .prepare(
          `SELECT ${MESSAGE_COLS} FROM messages
            WHERE space = ? AND seq IN (${placeholders})
            ORDER BY seq ASC`,
        )
        .all(this.space, ...unique);
      return rows.map(rowToMessage);
    });
  }

  readFiltered(filter = {}) {
    const { since, limit, channels, channelMinSeq } = filter ?? {};
    const hasSince = typeof since === 'number' && Number.isFinite(since);
    const where = ['space = ?'];
    const params = [this.space];

    if (hasSince) {
      where.push('seq > ?');
      params.push(since);
    }

    if (channels !== undefined && channels !== null && channels !== '*') {
      const list = channels instanceof Set
        ? [...channels]
        : (Array.isArray(channels) ? channels : [channels]);
      if (list.length === 0) return [];
      where.push(`channel IN (${list.map(() => '?').join(', ')})`);
      params.push(...list);
    }

    if (channelMinSeq && typeof channelMinSeq === 'object') {
      const entries = channelMinSeq instanceof Map
        ? [...channelMinSeq.entries()]
        : Object.entries(channelMinSeq);
      for (const [channel, min] of entries) {
        if (typeof min === 'number' && Number.isFinite(min)) {
          where.push('(channel <> ? OR seq > ?)');
          params.push(channel, min);
        }
      }
    }

    const lim = limit === undefined || limit === null
      ? -1
      : (Number.isInteger(Number(limit)) && Number(limit) >= 0 ? Number(limit) : -1);
    const ctx = this.ctx;
    return ctx.guard(() => {
      const base = `SELECT ${MESSAGE_COLS} FROM messages WHERE ${where.join(' AND ')}`;
      if (hasSince) {
        const rows = ctx.db
          .prepare(`${base} ORDER BY seq ASC LIMIT ?`)
          .all(...params, lim);
        return rows.map(rowToMessage);
      }
      const rows = ctx.db
        .prepare(`${base} ORDER BY seq DESC LIMIT ?`)
        .all(...params, lim);
      rows.reverse();
      return rows.map(rowToMessage);
    });
  }

  channelHeads() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const rows = ctx.db
        .prepare(
          `SELECT channel, MAX(seq) AS head
             FROM messages WHERE space = ?
            GROUP BY channel`,
        )
        .all(this.space);
      const heads = {};
      for (const row of rows) heads[row.channel] = Number(row.head);
      return heads;
    });
  }

  lastSeq() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM messages WHERE space = ?')
        .get(this.space);
      return Number(row.last) || 0;
    });
  }

  oldestSeq() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const row = ctx.db
        .prepare('SELECT COALESCE(MIN(seq), 0) AS oldest FROM messages WHERE space = ?')
        .get(this.space);
      return Number(row.oldest) || 0;
    });
  }
}
