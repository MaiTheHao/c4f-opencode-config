import { BusError } from '../contract/domain-errors.js';
import { MEMBER_STATE, MESSAGE_KIND, SPACE_STATE } from '../contract/constants.js';
import { LIMITS } from '../contract/board-schemas.js';
import { createBoundedLru } from '../../../shared/index.js';
import { parseAllMentions } from './mentions.js';
import { findLatestMatchingMessage } from './board-support.js';
import {
  resolveClock,
  matchesMemberName,
  normalizeSubscriptions,
  messageMentionsMember,
  channelMinSeqFor,
  truncateMessages,
} from './helpers.js';

const NO_WAKE_WARNING =
  'Message saved, but no one was woken. Mention @name, @group, or @#channel in a later post to notify someone; do not repost.';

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
  /** Bounded RAM cache of open space status, cleared by invalidations. */
  const openSpaces = createBoundedLru({ max: 256 });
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
      const raw = backend.log(space).channelHeads({ kinds: ['POST'] });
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
    openSpaces.set(resolved.space, true);
    if (resolved.member?.killed || resolved.member?.state === MEMBER_STATE.KILLED) {
      markNegative(sessionID);
      return null;
    }
    const channelStore = backend.channels(resolved.space);
    const subscriptions = normalizeSubscriptions(
      channelStore.listForMember(resolved.member.name),
    );
    let channelReads = {};
    if (typeof channelStore.getReads === 'function') {
      try {
        const reads = channelStore.getReads(resolved.member.name);
        if (reads && typeof reads === 'object') channelReads = { ...reads };
      } catch {
        channelReads = {};
      }
    }
    const entry = {
      space: resolved.space,
      member: { ...resolved.member },
      subscriptions,
      channelReads,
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
      channelReads: { ...(entry.channelReads ?? {}) },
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
    if (message.kind && message.kind !== MESSAGE_KIND.POST) return;
    const seq = Number(message.seq);
    if (!Number.isFinite(seq)) return;
    openSpaces.set(space, true);
    const channel = message.channel ?? 'main';
    const state = getHeadState(space);
    const previous = state.heads.get(channel) ?? 0;
    if (seq > previous) state.heads.set(channel, seq);
  }

  function noteMember(member) {
    if (!member || !member.space || !member.name) return;
    openSpaces.set(member.space, true);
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

  function noteRead(space, name, seq, channel = null) {
    const value = Number(seq);
    if (!Number.isFinite(value)) return;
    const cached = findCachedBySpaceName(space, name);
    if (!cached) return;
    const current = Number(cached.entry.member.lastReadSeq) || 0;
    if (value > current) {
      cached.entry.member = { ...cached.entry.member, lastReadSeq: value };
    }
    if (channel) {
      const reads = cached.entry.channelReads ?? (cached.entry.channelReads = {});
      const existing = Number(reads[channel]) || 0;
      if (value > existing) reads[channel] = value;
    }
  }

  function invalidateSpace(space) {
    headStates.delete(space);
    openSpaces.delete(space);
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

    if (openSpaces.get(entry.space) === undefined) {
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
      openSpaces.set(entry.space, true);
    }

    const member = entry.member;
    const reads = entry.channelReads && typeof entry.channelReads === 'object'
      ? entry.channelReads
      : {};
    const hasChannelReads = Object.keys(reads).length > 0;
    const legacySeen = Math.max(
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
    const candidates = [];
    for (const sub of entry.subscriptions) {
      const head = heads.get(sub.channel) ?? 0;
      if (!(head > sub.subscribedAtSeq)) continue;
      const seenSeq = hasChannelReads
        ? Math.max(Number(sub.subscribedAtSeq) || 0, Number(reads[sub.channel]) || 0)
        : legacySeen;
      if (head > seenSeq) {
        candidates.push({ channel: sub.channel, headSeq: head, seenSeq });
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.headSeq - a.headSeq);
    const chosen = candidates[0];
    return {
      space: entry.space,
      name: member.name,
      headSeq: chosen.headSeq,
      seenSeq: chosen.seenSeq,
      channel: chosen.channel,
      unreadChannels: candidates.map((candidate) => ({ ...candidate })),
    };
  }

  function onPost(space, message, opts = {}) {
    const changedMembers = [];
    const result = backend.transaction(() => {
      const seq = Number(message?.seq);
      const channel = message?.channel ?? 'main';
      const from = message?.from ?? null;
      const text = typeof message?.text === 'string' ? message.text : '';
      const parsedMentions = opts?.parsedMentions ?? parseAllMentions(text);
      const parsed = parsedMentions.outside;
      const codeMentions = parsedMentions.code;

      const roster = backend.roster(space);
      const channelStore = backend.channels(space);
      const members = roster.list();
      const memberMap = new Map(members.map((member) => [member.name, member]));
      const channelSet = new Set(channelStore.list().map((record) => record.name));
      const nowTs = now();
      const subscriptionsByMember = new Map();
      const useAllSubscriptions = typeof channelStore.listAllSubscriptions === 'function';
      if (useAllSubscriptions) {
        const allSubscriptions = channelStore.listAllSubscriptions();
        if (Array.isArray(allSubscriptions)) {
          for (const sub of allSubscriptions) {
            const memberName = sub?.memberId ?? sub?.member_id ?? sub?.memberName
              ?? sub?.member ?? sub?.name;
            if (typeof memberName !== 'string') continue;
            let list = subscriptionsByMember.get(memberName);
            if (!list) {
              list = [];
              subscriptionsByMember.set(memberName, list);
            }
            list.push(sub);
          }
        } else if (allSubscriptions instanceof Map) {
          for (const [memberName, subs] of allSubscriptions.entries()) {
            if (typeof memberName === 'string' && Array.isArray(subs)) {
              subscriptionsByMember.set(memberName, subs);
            }
          }
        } else if (allSubscriptions && typeof allSubscriptions === 'object') {
          for (const [memberName, subs] of Object.entries(allSubscriptions)) {
            if (Array.isArray(subs)) subscriptionsByMember.set(memberName, subs);
          }
        }
      }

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

        const rawSubscriptions = useAllSubscriptions
          ? (subscriptionsByMember.get(member.name) ?? [])
          : channelStore.listForMember(member.name);
        const subscriptions = normalizeSubscriptions(rawSubscriptions);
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

      let wakeWarning = null;
      if (
        targets.length === 0
        && warnings.length === 0
        && author
        && author.addedBy !== null
        && members.some((member) => (
          member.name !== from
          && !member.killed
          && member.state !== MEMBER_STATE.KILLED
        ))
      ) {
        wakeWarning = NO_WAKE_WARNING;
      }

      return { targets, warnings, wakeWarning };
    });

    noteAppend(space, message);
    for (const member of changedMembers) noteMember(member);
    return result;
  }

  function readVisibleCandidates(space, subscriptions, since, limit, channelMinSeqOverride) {
    if (subscriptions.length === 0) return [];
    const channels = subscriptions.map((sub) => sub.channel);
    const channelMinSeq = channelMinSeqOverride ?? channelMinSeqFor(subscriptions);
    return backend.log(space).readFiltered({
      since,
      channels,
      channelMinSeq,
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  function positiveInt(value, fallback) {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw <= 0) return fallback;
    return Math.floor(raw);
  }

  function previewMessage(message, previewChars) {
    if (!message || typeof message.text !== 'string' || message.text.length <= previewChars) {
      return message;
    }
    return {
      ...message,
      text: `${message.text.slice(0, previewChars)}…`,
      textTruncated: true,
    };
  }

  function readChannelReads(channelStore, name) {
    if (!channelStore || typeof channelStore.getReads !== 'function') return {};
    try {
      const reads = channelStore.getReads(name);
      return reads && typeof reads === 'object' ? reads : {};
    } catch {
      return {};
    }
  }

  function park(space, name, opts = {}) {
    let updatedMember = null;
    let nextReadSeq = null;
    const readAdvances = [];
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
      const channelReads = readChannelReads(channelStore, name);
      const channelReadEntries = Object.entries(channelReads);
      const hasChannelReads = channelReadEntries.length > 0;

      // Per-channel minimum cursor: a scalar `since` from reading one channel
      // must never hide unread messages in another subscribed channel.
      const channelMinSeq = {};
      for (const sub of subscriptions) {
        const ch = sub.channel;
        const readSeq = hasChannelReads ? (Number(channelReads[ch]) || 0) : 0;
        const subMin = Number(sub.subscribedAtSeq) || 0;
        let base = effectiveSince;
        if (hasChannelReads) {
          const otherReadPastSince = channelReadEntries.some(([otherCh, value]) => (
            otherCh !== ch && (Number(value) || 0) >= effectiveSince
          ));
          if (otherReadPastSince && readSeq < effectiveSince) {
            base = readSeq;
          }
        }
        channelMinSeq[ch] = Math.max(subMin, base, readSeq);
      }
      const scanStart = subscriptions.length > 0
        ? Math.min(...Object.values(channelMinSeq))
        : effectiveSince;

      const mentionsOnly = opts?.mentionsOnly !== false;
      const limit = opts?.limit === undefined
        ? LIMITS.defaultReadLimit
        : positiveInt(opts.limit, LIMITS.defaultReadLimit);
      const previewChars = opts?.previewChars === undefined
        ? LIMITS.readBoardMessageTextChars
        : positiveInt(opts.previewChars, LIMITS.readBoardMessageTextChars);
      const maxBytesRaw = Number(opts?.maxBytes);
      const maxBytes = Number.isFinite(maxBytesRaw) && maxBytesRaw >= 0
        ? maxBytesRaw
        : LIMITS.readBoardMaxBytes;
      const pageSize = Math.max(limit * 2, 50);
      const nowTs = now();

      const matching = [];
      let cursor = scanStart;
      for (;;) {
        const page = readVisibleCandidates(
          space,
          subscriptions,
          cursor,
          pageSize,
          channelMinSeq,
        );
        if (!Array.isArray(page) || page.length === 0) break;
        for (const candidate of page) {
          const candidateSeq = Number(candidate?.seq);
          const candidateChannel = candidate?.channel ?? 'main';
          if (Number.isFinite(candidateSeq)
            && candidateSeq <= (channelMinSeq[candidateChannel] ?? 0)) {
            continue;
          }
          if (candidate.from === name) continue;
          if (mentionsOnly
            && !messageMentionsMember(candidate, name, null, subscriptionChannels)) {
            continue;
          }
          matching.push(candidate);
          if (matching.length >= limit + 1) break;
        }
        if (matching.length >= limit + 1) break;
        const lastSeq = Number(page[page.length - 1]?.seq);
        if (!Number.isFinite(lastSeq) || lastSeq <= cursor) break;
        cursor = lastSeq;
        if (page.length < pageSize) break;
      }

      if (matching.length > 0) {
        const hasMoreByLimit = matching.length > limit;
        const eligible = matching.slice(0, limit);
        const previews = eligible.map((message) => previewMessage(message, previewChars));
        const truncatedResult = truncateMessages(previews, maxBytes);
        const kept = truncatedResult.messages;
        const truncated = Boolean(hasMoreByLimit || truncatedResult.truncated);
        const lastKeptSeq = kept.length > 0 ? Number(kept[kept.length - 1].seq) || 0 : effectiveSince;
        const maxSeqByChannel = new Map();
        for (const message of kept) {
          if (!message) continue;
          const channel = message.channel ?? 'main';
          const seq = Number(message.seq) || 0;
          if (seq > (maxSeqByChannel.get(channel) ?? 0)) {
            maxSeqByChannel.set(channel, seq);
          }
        }
        if (typeof channelStore.advanceRead === 'function') {
          for (const [channel, maxSeq] of maxSeqByChannel.entries()) {
            channelStore.advanceRead(name, channel, maxSeq, nowTs);
            readAdvances.push({ channel, seq: maxSeq });
          }
        }
        nextReadSeq = Math.max(Number(member.lastReadSeq) || 0, lastKeptSeq);
        updatedMember = roster.update(name, {
          lastReadSeq: nextReadSeq,
          updatedAt: nowTs,
        });
        return {
          parked: false,
          messages: kept,
          ...(truncated ? { truncated: true, nextSince: lastKeptSeq } : {}),
        };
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
    for (const advance of readAdvances) {
      noteRead(space, name, advance.seq, advance.channel);
    }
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
      const channelReads = readChannelReads(channelStore, name);
      const hasChannelReads = Object.keys(channelReads).length > 0;
      const channelMinSeq = {};
      for (const sub of subscriptions) {
        const ch = sub.channel;
        const subMin = Number(sub.subscribedAtSeq) || 0;
        const readSeq = hasChannelReads ? (Number(channelReads[ch]) || 0) : 0;
        channelMinSeq[ch] = hasChannelReads ? Math.max(subMin, readSeq) : subMin;
      }
      const baseSince = hasChannelReads
        ? Math.min(...Object.values(channelMinSeq))
        : seenSeq;
      const nowTs = now();

      const latest = findLatestMatchingMessage(backend.log(space), {
        since: baseSince,
        channels: subscriptions.map((sub) => sub.channel),
        channelMinSeq,
        matches: (candidate) => (
          Number(candidate?.seq) > (channelMinSeq[candidate?.channel ?? 'main'] ?? 0)
          && candidate.from !== name
          && messageMentionsMember(candidate, name, null, subscriptionChannels)
        ),
      });

      if (latest) {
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
        return { parked: false, target, fallback };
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
