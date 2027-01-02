import { parseMentions } from './mentions.js';

export function resolveClock(clock, fallback = () => Date.now()) {
  if (typeof clock === 'function') return clock;
  if (clock && typeof clock.now === 'function') return () => clock.now();
  return fallback;
}

/**
 * Run an async mapper over items with bounded concurrency, preserving input
 * order in the returned results. On the first failure, no new items are
 * started and the first error is rethrown after in-flight items settle.
 */
export async function mapConcurrent(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  const rawLimit = Number(concurrency);
  const limit = Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 1);
  const results = Array.from({ length: list.length });
  let nextIndex = 0;
  let failed = false;
  let firstError;

  async function worker() {
    for (;;) {
      if (failed) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= list.length) return;
      try {
        results[index] = await fn(list[index], index);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  }

  const workerCount = Math.min(limit, list.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failed) throw firstError;
  return results;
}

export function matchesMemberName(memberName, mentionName) {
  if (memberName === mentionName) return true;
  if (!memberName.startsWith(`${mentionName}-`)) return false;
  const suffix = memberName.slice(mentionName.length + 1);
  if (!/^\d+$/.test(suffix)) return false;
  return Number(suffix) > 0;
}

export function messageMentionsMember(message, member, membersByName = null, subscriptionChannels = null) {
  const memberName = typeof member === 'string' ? member : member?.name;
  const parsed = parseMentions(message?.text ?? '');
  if (parsed.all) return true;
  if (memberName && parsed.names.some((name) => matchesMemberName(memberName, name))) return true;
  if (subscriptionChannels
    && parsed.channels.some((channel) => subscriptionChannels.has(channel))) {
    return true;
  }
  if (memberName === 'coordinator' && membersByName) {
    const author = membersByName.get(message?.from);
    if (author && author.addedBy !== null && author.addedBy) {
      const parent = membersByName.get(author.addedBy);
      if (parent && parent.killed && parsed.names.includes(author.addedBy)) return true;
    }
  }
  return false;
}

export function channelMinSeqFor(subscriptions = []) {
  const channelMinSeq = {};
  for (const sub of subscriptions) {
    channelMinSeq[sub.channel] = sub.subscribedAtSeq;
  }
  return channelMinSeq;
}

export function normalizeSubscriptions(list) {
  const out = [];
  const seen = new Set();
  for (const sub of list ?? []) {
    if (!sub || typeof sub.channel !== 'string' || seen.has(sub.channel)) continue;
    seen.add(sub.channel);
    const threshold = Number(sub.subscribedAtSeq ?? sub.subscribed_at_seq ?? 0);
    out.push({
      channel: sub.channel,
      subscribedAtSeq: Number.isFinite(threshold) ? threshold : 0,
      isHome: Boolean(sub.isHome ?? sub.is_home),
    });
  }
  if (!seen.has('main')) {
    out.push({ channel: 'main', subscribedAtSeq: 0, isHome: false });
  }
  return out;
}

export function errorReason(err) {
  if (!err) return 'wake_failed';
  return err.message ?? String(err);
}

export function workspaceBranch(space, name) {
  return `swarm/${space}/${name}`;
}

export function toWorkspaceTarget({ space, mode, path, name, branch, rootDir }) {
  return {
    space,
    mode,
    path,
    name,
    branch: branch === undefined ? workspaceBranch(space, name) : branch,
    rootDir,
  };
}

export function truncateMessages(messages, maxBytes) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return { messages: [], truncated: false };
  const limit = Number.isFinite(maxBytes) ? Math.max(0, maxBytes) : 0;
  const kept = [list[0]];
  let bytes = 2 + Buffer.byteLength(JSON.stringify(list[0]), 'utf8');
  for (let i = 1; i < list.length; i += 1) {
    const item = list[i];
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    // Array serialization adds one comma between items.
    if (bytes + 1 + itemBytes > limit) {
      return { messages: kept, truncated: true };
    }
    kept.push(item);
    bytes += 1 + itemBytes;
  }
  return { messages: kept, truncated: false };
}

const BUSY_ERROR_RE = /SQLITE_BUSY|database is locked|SQLITE_LOCKED|database table is locked/i;

export function isBusyError(err) {
  if (!err) return false;
  if (err.code !== 'PERSIST_FAILED' && err.code !== 'SQLITE_BUSY') return false;
  const details = err.details ?? {};
  const errcode = details.errcode ?? err.errcode;
  if (errcode === 5 || errcode === 6) return true;
  const texts = [
    details.errstr,
    details.cause,
    details.message,
    err.cause,
    err.message,
  ];
  return texts.some((value) => typeof value === 'string' && BUSY_ERROR_RE.test(value));
}

/**
 * Retry an async write with jittered exponential backoff when SQLite reports BUSY/LOCKED.
 */
export async function withBusyRetry(fn, { retries = 3, delayMs = 40 } = {}) {
  const maxRetries = Number.isInteger(retries) && retries >= 0 ? retries : 3;
  const baseDelay = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 40;
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isBusyError(err)) throw err;
      const exponential = baseDelay * (2 ** attempt);
      const jitter = baseDelay > 0 ? Math.floor(Math.random() * baseDelay) : 0;
      const waitMs = Math.min(exponential + jitter, 5000);
      attempt += 1;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      });
    }
  }
}
