import { BusError } from '../contract/domain-errors.js';
import { MEMBER_STATE, SPACE_STATE } from '../contract/constants.js';
import {
  channelMinSeqFor,
  messageMentionsMember,
  normalizeSubscriptions,
} from './helpers.js';

export function toDeliveryError(err, details = {}) {
  if (err instanceof BusError && err.code === 'DELIVERY_FAILED') return err;
  return new BusError('DELIVERY_FAILED', {
    ...details,
    cause: err?.message ?? String(err),
    ...(err?.code ? { code: err.code } : {}),
  });
}

export function callerNameOf(caller) {
  if (typeof caller === 'string') return caller;
  return caller?.name;
}

export function resolveCaller(backend, space, caller) {
  const name = callerNameOf(caller);
  const member = name ? backend.roster(space).get(name) : null;
  if (!member) throw new BusError('UNKNOWN_SENDER', { space, name: name ?? null });
  if (member.killed || member.state === MEMBER_STATE.KILLED) {
    throw new BusError('FORBIDDEN', { space, name: member.name, reason: MEMBER_STATE.KILLED });
  }
  return member;
}

export function assertSpaceOpen(backend, space) {
  const record = backend.spaces.get(space);
  if (record.state !== SPACE_STATE.OPEN) throw new BusError('SPACE_CLOSED', { space });
  return record;
}

export function isOwner(member) {
  return Boolean(member) && member.addedBy === null;
}

export function isDirectChild(caller, target) {
  return Boolean(caller) && Boolean(target)
    && target.name !== caller.name
    && target.addedBy === caller.name;
}

export function isDescendant(members, ancestorName, targetName) {
  if (!Array.isArray(members) || !ancestorName || !targetName || ancestorName === targetName) {
    return false;
  }
  const byName = new Map(members.map((member) => [member.name, member]));
  const visited = new Set();
  let current = targetName;
  while (current && !visited.has(current)) {
    visited.add(current);
    const member = byName.get(current);
    if (!member) return false;
    const parent = member.addedBy;
    if (parent === null || parent === undefined) return false;
    if (parent === ancestorName) return true;
    current = parent;
  }
  return false;
}

export function isSpaceOpen(backend, space) {
  try {
    const record = backend.spaces.get(space);
    return Boolean(record) && record.state === SPACE_STATE.OPEN;
  } catch {
    return false;
  }
}

export function ensureChannel(someChannels, space, channel) {
  const record = someChannels.get(channel);
  if (!record) {
    throw new BusError('INVALID_CHANNEL', { space, channel, reason: 'unknown' });
  }
  return record;
}

export function canManageTarget(caller, target) {
  if (isOwner(target)) return false;
  if (isOwner(caller)) return true;
  if (target.name === caller.name) return true;
  return isDirectChild(caller, target);
}

function scanAscendingPages(log, base, matches, pageSize) {
  let since = base.since;
  let latest = null;
  for (;;) {
    const page = log.readFiltered({
      since,
      channels: base.channels,
      channelMinSeq: base.channelMinSeq,
      limit: pageSize,
    });
    if (!Array.isArray(page) || page.length === 0) return latest;
    for (const message of page) {
      const seq = Number(message?.seq);
      if (!Number.isFinite(seq) || seq <= since) continue;
      if (matches(message)) {
        if (!latest || seq > Number(latest.seq)) latest = message;
      }
    }
    const lastSeq = Number(page[page.length - 1]?.seq);
    if (page.length < pageSize || !Number.isFinite(lastSeq) || lastSeq <= since) return latest;
    since = lastSeq;
  }
}

/**
 * Find the newest message matching `matches` with seq > since, using bounded
 * reverse pages (beforeSeq) so the whole history is never materialized.
 */
export function findLatestMatchingMessage(
  log,
  { since = 0, channels, channelMinSeq, matches, pageSize = 50 } = {},
) {
  if (!log || typeof log.readFiltered !== 'function' || typeof matches !== 'function') {
    return null;
  }
  const sinceRaw = Number(since);
  const baseSince = Number.isFinite(sinceRaw) ? Math.max(0, sinceRaw) : 0;
  const sizeRaw = Number(pageSize);
  const size = Number.isFinite(sizeRaw) && sizeRaw > 0 ? Math.floor(sizeRaw) : 50;
  const filterBase = { channels, channelMinSeq };
  let beforeSeq;
  for (;;) {
    const requestedBefore = beforeSeq;
    const filter = { limit: size, ...filterBase };
    if (requestedBefore !== undefined) filter.beforeSeq = requestedBefore;
    const page = log.readFiltered(filter);
    if (!Array.isArray(page) || page.length === 0) return null;
    const oldest = Number(page[0]?.seq);
    const newest = Number(page[page.length - 1]?.seq);
    // A store that ignores `beforeSeq` returns the same page again (or a page
    // at/after the cursor). Fall back to bounded ascending pages instead of
    // looping or trusting the wrong page.
    if (requestedBefore !== undefined && (
      (Number.isFinite(oldest) && oldest >= requestedBefore)
      || (Number.isFinite(newest) && newest >= requestedBefore)
    )) {
      return scanAscendingPages(log, { since: baseSince, ...filterBase }, matches, size);
    }
    for (let i = page.length - 1; i >= 0; i -= 1) {
      const message = page[i];
      const seq = Number(message?.seq);
      if (!Number.isFinite(seq) || seq <= baseSince) continue;
      if (matches(message)) return message;
    }
    if (page.length < size || !Number.isFinite(oldest) || oldest <= baseSince) return null;
    if (oldest <= baseSince + 1) return null;
    beforeSeq = oldest;
  }
}

export function findLatestUndeliveredCandidate(
  backend,
  space,
  member,
  baseSeen,
  { mentionsOnly = true } = {},
) {
  const channelStore = backend.channels(space);
  const subs = normalizeSubscriptions(channelStore.listForMember(member.name));
  const channels = subs.map((sub) => sub.channel);
  const membersByName = new Map(backend.roster(space).list().map((m) => [m.name, m]));
  const subscriptionChannels = new Set(channels);
  const sinceRaw = Number(baseSeen);
  const since = Number.isFinite(sinceRaw) ? sinceRaw : 0;
  return findLatestMatchingMessage(backend.log(space), {
    since,
    channels,
    channelMinSeq: channelMinSeqFor(subs),
    matches: (message) => {
      if (!message || message.from === member.name) return false;
      if (Number(message.seq) <= since) return false;
      if (mentionsOnly
        && !messageMentionsMember(message, member, membersByName, subscriptionChannels)) {
        return false;
      }
      return true;
    },
  });
}

export function findLatestUndeliveredMention(backend, space, member, baseSeen) {
  return findLatestUndeliveredCandidate(backend, space, member, baseSeen, { mentionsOnly: true });
}
