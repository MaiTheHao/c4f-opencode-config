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
  const messages = backend.log(space).readFiltered({
    since: baseSeen,
    channels,
    channelMinSeq: channelMinSeqFor(subs),
  });
  const membersByName = new Map(backend.roster(space).list().map((m) => [m.name, m]));
  const subscriptionChannels = new Set(channels);
  let latest = null;
  for (const message of messages) {
    if (message.from === member.name) continue;
    if (Number(message.seq) <= baseSeen) continue;
    if (mentionsOnly
      && !messageMentionsMember(message, member, membersByName, subscriptionChannels)) {
      continue;
    }
    if (!latest || Number(message.seq) > Number(latest.seq)) latest = message;
  }
  return latest;
}

export function findLatestUndeliveredMention(backend, space, member, baseSeen) {
  return findLatestUndeliveredCandidate(backend, space, member, baseSeen, { mentionsOnly: true });
}
