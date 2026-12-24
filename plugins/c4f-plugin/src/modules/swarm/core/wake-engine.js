import { BusError } from '../contract/domain-errors.js';
import { MEMBER_STATE, SPACE_STATE } from '../contract/constants.js';
import { createBoundedLru } from '../../../shared/index.js';
import { parseCodeMentions, parseMentions } from './mentions.js';
import {
  resolveClock,
  matchesMemberName,
  normalizeSubscriptions,
  messageMentionsMember,
  channelMinSeqFor,
} from './helpers.js';

/**
 * Synchronous wake/park engine with a RAM projection of channel heads and
 * session/member/subscription state.
 *
 * @param {{ backend: import('./ports.js').BoardBackend, clock?: Function | import('./ports.js').Clock }} opts
 */
export function createWakeEngine({ backend, clock } = {}) {
  if (!backend) throw new BusError('INVALID_ACTION', { field: 'backend' });
  const now = resolveClock(clock);

  /** @type {import('../../../shared/lru.js')....} */
  const headStates = createBoundedLru({ max: 64 });
  /** @type bounded LRU of cached member sessions */
  const sessions = createBoundedLru({ max: 2000 });
  // Negative cache for closed/killed/non-member sessions (bounded TTL).
  const negative = createBoundedLru({ max: 2000, ttlMs: 60000 });

  function markNegative(sessionID) {
    if (typeof sessionID === 'string' && sessionID.length > 0) {
      sessions.delete(sessionID);
      negative.set(sessionID, true);
    }
  }

  function getHeadState(space) {
    let state = headStates.get(space);
    if (!state) {
      state = { loaded: false, heads: new Map() };
      headStates.set(space, state);
    }
    return state;
  }

  function ensureHeadsLoaded(space) {
    const state = getHeadState(space);
    if (!state.loaded) {
      const raw = backend.log(space).channelHeads();
      for (const [channel, rawHead] of Object.entries(raw ?? {})) {
        const head = Number(rawHead);
        if (!Number.isFinite(head)) continue;
        const previous = state.heads.get(channel) ?? 0;
        if (head > previous) state.heads.set(channel, head);
      }
      state.loaded = true;
    }
    return state.heads;
  }

  function loadSession(sessionID) {
    const resolved = backend.resolveSession(sessionID);
    if (!resolved) {
      markNegative(sessionID);
      return null;
    }
    let spaceRecord;
    try {
      spaceRecord = backend.spaces.get(resolved.space);
    } catch (err) {
      if (err && (err.code === 'UNKNOWN_SPACE' || err.code === 'SPACE_CLOSED')) {
        markNegative(sessionID);
        return null;
      }
      throw err;
    }
    if (!spaceRecord || spaceRecord.state !== SPACE_STATE.OPEN) {
      markNegative(sessionID);
      return null;
    }
    if (resolved.member?.killed || resolved.member?.state === MEMBER_STATE.KILLED) {
      markNegative(sessionID);
      return null;
    }
    const subscriptions = normalizeSubscriptions(
      backend.channels(resolved.space).listForMember(resolved.member.name),
    );
    const entry = {
      space: resolved.space,
      member: { ...resolved.member },
      subscriptions,
    };
    negative.delete(sessionID);
    sessions.set(sessionID, entry);
    return entry;
  }

  function cloneSession(entry) {
    return {
      space: entry.space,
      member: { ...entry.member },
      subscriptions: entry.subscriptions.map((sub) => ({ ...sub })),
    };
  }

  function findCachedBySpaceName(space, name) {
    for (const [sessionID, entry] of sessions.entries()) {
      if (entry.space === space && entry.member?.name === name) {
        return { sessionID, entry };
      }
    }
    return null;
  }

  function syncCachedSubscriptions(space, name, subscriptions) {
    const cached = findCachedBySpaceName(space, name);
    if (!cached) return;
    cached.entry.subscriptions = subscriptions.map((sub) => ({ ...sub }));
  }

  function resolveSession(sessionID) {
    if (sessionID === null || sessionID === undefined) return null;
    if (negative.get(sessionID) !== undefined) return null;
    const cached = sessions.get(sessionID);
    if (cached) {
      let spaceRecord;
      try {
        spaceRecord = backend.spaces.get(cached.space);
      } catch (err) {
        if (err && (err.code === 'UNKNOWN_SPACE' || err.code === 'SPACE_CLOSED')) {
          markNegative(sessionID);
          return null;
        }
        throw err;
      }
      if (!spaceRecord || spaceRecord.state !== SPACE_STATE.OPEN) {
        markNegative(sessionID);
        return null;
      }
      if (cached.member?.killed || cached.member?.state === MEMBER_STATE.KILLED) {
        markNegative(sessionID);
        return null;
      }
      return cloneSession(cached);
    }
    const entry = loadSession(sessionID);
    return entry ? cloneSession(entry) : null;
  }

  function noteAppend(space, message) {
    if (!space || !message) return;
    const seq = Number(message.seq);
    if (!Number.isFinite(seq)) return;
    const channel = message.channel ?? 'main';
    const state = getHeadState(space);
    const previous = state.heads.get(channel) ?? 0;
    if (seq > previous) state.heads.set(channel, seq);
  }

  function noteMember(member) {
    if (!member || !member.space || !member.name) return;
    const cached = findCachedBySpaceName(member.space, member.name);
    if (!cached) return;
    const oldSessionID = cached.sessionID;
    const nextSessionID = member.sessionID ?? null;
    cached.entry.member = { ...member };
    if (member.killed || member.state === MEMBER_STATE.KILLED) {
      markNegative(oldSessionID);
      if (nextSessionID) markNegative(nextSessionID);
      return;
    }
    if (nextSessionID && nextSessionID !== oldSessionID) {
      sessions.delete(oldSessionID);
      negative.delete(nextSessionID);
      const existing = sessions.get(nextSessionID);
      if (existing && existing.space === cached.entry.space
        && existing.member?.name !== cached.entry.member.name) {
        return;
      }
      sessions.set(nextSessionID, cached.entry);
    }
  }

  function noteRead(space, name, seq) {
    const value = Number(seq);
    if (!Number.isFinite(value)) return;
    const cached = findCachedBySpaceName(space, name);
    if (!cached) return;
    const current = Number(cached.entry.member.lastReadSeq) || 0;
    if (value > current) {
      cached.entry.member = { ...cached.entry.member, lastReadSeq: value };
    }
  }

  function invalidateSpace(space) {
    headStates.delete(space);
    for (const [sessionID, entry] of sessions.entries()) {
      if (entry.space === space) sessions.delete(sessionID);
    }
    negative.clear();
  }

  function invalidateSpaces(spaces) {
    if (!spaces) return;
    for (const space of spaces) invalidateSpace(space);
  }

  function unreadHead(sessionID) {
    if (sessionID === null || sessionID === undefined) return null;
    if (negative.get(sessionID) !== undefined) return null;
    let entry = sessions.get(sessionID);
    if (!entry) {
      const fresh = resolveSession(sessionID);
      if (!fresh) return null;
      entry = sessions.get(sessionID) ?? fresh;
    }

    let spaceRecord;
    try {
      spaceRecord = backend.spaces.get(entry.space);
    } catch (err) {
      if (err && err.code === 'UNKNOWN_SPACE') {
        invalidateSpace(entry.space);
        return null;
      }
      throw err;
    }
    if (!spaceRecord || spaceRecord.state !== SPACE_STATE.OPEN) {
      invalidateSpace(entry.space);
      return null;
    }

    const member = entry.member;
    const seenSeq = Math.max(
      Number(member.lastReadSeq) || 0,
      Number(member.lastNudgedSeq) || 0,
    );
    let heads;
    try {
      heads = ensureHeadsLoaded(entry.space);
    } catch (err) {
      if (err && err.code === 'UNKNOWN_SPACE') {
        invalidateSpace(entry.space);
        return null;
      }
      throw err;
    }
    let visibleHead = 0;
    for (const sub of entry.subscriptions) {
      const head = heads.get(sub.channel) ?? 0;
      if (head > sub.subscribedAtSeq && head > visibleHead) visibleHead = head;
    }
    if (visibleHead > seenSeq) {
      return { space: entry.space, name: member.name, headSeq: visibleHead, seenSeq };
    }
    return null;
  }

  function onPost(space, message) {
    const changedMembers = [];
    const result = backend.transaction(() => {
      const seq = Number(message?.seq);
      const channel = message?.channel ?? 'main';
      const from = message?.from ?? null;
      const text = typeof message?.text === 'string' ? message.text : '';
      const parsed = parseMentions(text);
      const codeMentions = parseCodeMentions(text);

      const roster = backend.roster(space);
      const channelStore = backend.channels(space);
      const members = roster.list();
      const memberMap = new Map(members.map((member) => [member.name, member]));
      const channelSet = new Set(channelStore.list().map((record) => record.name));
      const nowTs = now();

      const author = from ? memberMap.get(from) : null;
      let escalationMention = null;
      if (author && author.addedBy !== null && author.addedBy) {
        const parent = memberMap.get(author.addedBy);
        if (parent && parent.killed && parsed.names.includes(author.addedBy)) {
          escalationMention = author.addedBy;
        }
      }

      const warnings = [];
      for (const mention of parsed.names) {
        const direct = memberMap.get(mention);
        if (direct) {
          if (direct.killed) {
            if (mention === escalationMention) {
              warnings.push({ mention, reason: 'killed', escalatedTo: 'coordinator' });
            } else {
              warnings.push({ mention, reason: 'killed' });
            }
          }
          continue;
        }
        const group = members.filter(
          (member) => member.name !== mention && matchesMemberName(member.name, mention),
        );
        if (group.length === 0) {
          warnings.push({ mention, reason: 'unknown' });
        } else if (group.every((member) => member.killed)) {
          if (mention === escalationMention) {
            warnings.push({ mention, reason: 'killed', escalatedTo: 'coordinator' });
          } else {
            warnings.push({ mention, reason: 'killed' });
          }
        }
      }
      for (const mentionChannel of parsed.channels) {
        if (!channelSet.has(mentionChannel)) {
          warnings.push({ channel: mentionChannel, reason: 'unknown' });
        }
      }

      if (!parsed.all) {
        const liveMembers = members.filter(
          (member) => !member.killed && member.state !== MEMBER_STATE.KILLED,
        );
        for (const mention of codeMentions.names) {
          if (parsed.names.includes(mention)) continue;
          if (liveMembers.some((member) => matchesMemberName(member.name, mention))) {
            warnings.push({ mention, reason: 'in-code' });
          }
        }
        if (codeMentions.all) {
          warnings.push({ mention: 'all', reason: 'in-code' });
        }
        for (const mentionChannel of codeMentions.channels) {
          if (parsed.channels.includes(mentionChannel)) continue;
          if (channelSet.has(mentionChannel)) {
            warnings.push({ channel: mentionChannel, reason: 'in-code' });
          }
        }
      }

      const targets = [];
      for (const member of members) {
        if (member.name === from) continue;
        if (member.killed || member.state === MEMBER_STATE.KILLED) continue;

        const subscriptions = normalizeSubscriptions(
          channelStore.listForMember(member.name),
        );
        syncCachedSubscriptions(space, member.name, subscriptions);
        const subscriptionChannels = new Set(subscriptions.map((sub) => sub.channel));
        const directByName = parsed.names.some((mention) =>
          matchesMemberName(member.name, mention));
        const escalated = member.name === 'coordinator' && escalationMention !== null;
        const directByChannel = parsed.channels.some((mentionChannel) =>
          subscriptionChannels.has(mentionChannel));
        const directMention = directByName || parsed.all || directByChannel || escalated;
        const subscription = subscriptions.find((sub) => sub.channel === channel);
        const channelRelated = Boolean(subscription)
          && Number.isFinite(seq)
          && seq > subscription.subscribedAtSeq;

        if (member.state === MEMBER_STATE.WAITING || member.state === MEMBER_STATE.STOPPED) {
          const anythingWake = member.state === MEMBER_STATE.WAITING
            && member.wakeMode === 'anything'
            && channelRelated;
          if (!directMention && !anythingWake) continue;
          const updated = roster.update(member.name, {
            state: MEMBER_STATE.WORKING,
            wakeMode: 'mentions',
            waitSince: null,
            lastNudgedSeq: seq,
            updatedAt: nowTs,
          });
          changedMembers.push(updated);
          targets.push({
            name: updated.name,
            sessionID: updated.sessionID,
            space,
            seq,
            channel,
            from,
            text,
            delivery: 'steer',
            previous: { ...member },
          });
          continue;
        }

        if (member.state === MEMBER_STATE.WORKING) {
          if (!directMention) continue;
          const updated = roster.update(member.name, {
            lastNudgedSeq: seq,
            updatedAt: nowTs,
          });
          changedMembers.push(updated);
          targets.push({
            name: updated.name,
            sessionID: updated.sessionID,
            space,
            seq,
            channel,
            from,
            text,
            delivery: 'steer',
            previous: { ...member },
          });
        }
      }

      return { targets, warnings };
    });

    noteAppend(space, message);
    for (const member of changedMembers) noteMember(member);
    return result;
  }

  function readVisibleCandidates(space, subscriptions, since) {
    if (subscriptions.length === 0) return [];
    const channels = subscriptions.map((sub) => sub.channel);
    const channelMinSeq = channelMinSeqFor(subscriptions);
    return backend.log(space).readFiltered({ since, channels, channelMinSeq });
  }

  function park(space, name, opts = {}) {
    let updatedMember = null;
    let nextReadSeq = null;
    const result = backend.transaction(() => {
      const spaceRecord = backend.spaces.get(space);
      if (spaceRecord.state !== SPACE_STATE.OPEN) throw new BusError('SPACE_CLOSED', { space });
      const roster = backend.roster(space);
      const member = roster.get(name);
      if (!member) throw new BusError('UNKNOWN_TARGET', { space, name });
      if (member.killed || member.state === MEMBER_STATE.KILLED) {
        throw new BusError('FORBIDDEN', { space, name, reason: MEMBER_STATE.KILLED });
      }

      const channelStore = backend.channels(space);
      const subscriptions = normalizeSubscriptions(channelStore.listForMember(name));
      syncCachedSubscriptions(space, name, subscriptions);
      const subscriptionChannels = new Set(subscriptions.map((sub) => sub.channel));
      const log = backend.log(space);
      const headSeq = log.lastSeq();
      const rawSince = Number(opts?.since);
      const since = Number.isFinite(rawSince) ? rawSince : 0;
      const effectiveSince = Math.min(Math.max(0, since), headSeq);
      const mentionsOnly = opts?.mentionsOnly !== false;
      const nowTs = now();

      const candidates = readVisibleCandidates(space, subscriptions, effectiveSince)
        .filter((candidate) => candidate.from !== name)
        .filter((candidate) => !mentionsOnly
          || messageMentionsMember(candidate, name, null, subscriptionChannels));

      if (candidates.length > 0) {
        const maxSeq = candidates.reduce(
          (max, candidate) => Math.max(max, Number(candidate.seq) || 0),
          0,
        );
        nextReadSeq = Math.max(Number(member.lastReadSeq) || 0, effectiveSince, maxSeq);
        updatedMember = roster.update(name, {
          lastReadSeq: nextReadSeq,
          updatedAt: nowTs,
        });
        return { parked: false, messages: candidates };
      }

      nextReadSeq = Math.max(Number(member.lastReadSeq) || 0, effectiveSince);
      updatedMember = roster.update(name, {
        state: MEMBER_STATE.WAITING,
        wakeMode: mentionsOnly === false ? 'anything' : 'mentions',
        waitSince: effectiveSince,
        lastReadSeq: nextReadSeq,
        updatedAt: nowTs,
      });
      return { parked: true, member: updatedMember };
    });

    if (updatedMember) noteMember(updatedMember);
    if (nextReadSeq !== null) noteRead(space, name, nextReadSeq);
    return result;
  }

  function parkOnStop(space, name) {
    let updatedMember = null;
    const result = backend.transaction(() => {
      const spaceRecord = backend.spaces.get(space);
      if (spaceRecord.state !== SPACE_STATE.OPEN) throw new BusError('SPACE_CLOSED', { space });
      const roster = backend.roster(space);
      const member = roster.get(name);
      if (!member) throw new BusError('UNKNOWN_TARGET', { space, name });
      if (member.addedBy === null) return { parked: true };
      if (member.killed || member.state === MEMBER_STATE.KILLED) return { parked: true };
      if (member.state === MEMBER_STATE.WAITING) return { parked: true };

      const seenSeq = Math.max(
        Number(member.lastReadSeq) || 0,
        Number(member.lastNudgedSeq) || 0,
      );
      const channelStore = backend.channels(space);
      const subscriptions = normalizeSubscriptions(channelStore.listForMember(name));
      syncCachedSubscriptions(space, name, subscriptions);
      const subscriptionChannels = new Set(subscriptions.map((sub) => sub.channel));
      const nowTs = now();

      const candidates = readVisibleCandidates(space, subscriptions, seenSeq)
        .filter((candidate) => candidate.from !== name)
        .filter((candidate) =>
          messageMentionsMember(candidate, name, null, subscriptionChannels));

      if (candidates.length > 0) {
        let latest = candidates[0];
        for (const candidate of candidates) {
          if (Number(candidate.seq) > Number(latest.seq)) latest = candidate;
        }
        const maxSeq = Number(latest.seq) || 0;
        const fallback = {
          state: MEMBER_STATE.WAITING,
          wakeMode: 'mentions',
          waitSince: seenSeq,
          lastNudgedSeq: Number(member.lastNudgedSeq) || 0,
        };
        updatedMember = roster.update(name, {
          state: MEMBER_STATE.WORKING,
          wakeMode: 'mentions',
          waitSince: null,
          lastNudgedSeq: maxSeq,
          updatedAt: nowTs,
        });
        const target = {
          name: updatedMember.name,
          sessionID: updatedMember.sessionID,
          space,
          seq: maxSeq,
          channel: latest.channel,
          from: latest.from,
          text: latest.text,
          delivery: 'steer',
          previous: { ...member },
        };
        return { parked: false, target, messages: candidates, fallback };
      }

      updatedMember = roster.update(name, {
        state: MEMBER_STATE.WAITING,
        waitSince: seenSeq,
        wakeMode: 'mentions',
        updatedAt: nowTs,
      });
      return { parked: true, member: updatedMember };
    });

    if (updatedMember) noteMember(updatedMember);
    return result;
  }

  return {
    resolveSession,
    unreadHead,
    noteAppend,
    noteMember,
    noteRead,
    invalidateSpace,
    invalidateSpaces,
    onPost,
    park,
    parkOnStop,
  };
}
