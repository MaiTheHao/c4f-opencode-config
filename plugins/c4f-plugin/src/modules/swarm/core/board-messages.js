import { BusError } from '../contract/domain-errors.js';
import { MESSAGE_KIND, SPACE_STATE } from '../contract/constants.js';
import {
  LIMITS,
  validateBoardPost,
  validateReadBoard,
  validateSwarmWait,
} from '../contract/board-schemas.js';
import { parseMentions } from './mentions.js';
import {
  channelMinSeqFor,
  errorReason,
  messageMentionsMember,
  normalizeSubscriptions,
  truncateMessages,
} from './helpers.js';
import {
  assertSpaceOpen,
  ensureChannel,
  isOwner,
  resolveCaller,
} from './board-support.js';
import { buildStatusSnapshot } from './board-status.js';
import { dispatchWakes } from './wake-dispatch.js';

export function createMessageActions({
  backend,
  wakeEngine,
  peerRuntime,
  rateLimiter,
  limits: effectiveLimits,
  now,
  enqueue,
  recoverWakeFailure,
}) {
  async function postMessage(space, caller, input) {
    const parsed = validateBoardPost(input);
    const committed = await enqueue(space, async () => {
      const callerMember = resolveCaller(backend, space, caller);
      assertSpaceOpen(backend, space);
      const channelStore = backend.channels(space);
      const channel = parsed.channel ?? channelStore.homeChannel(callerMember.name) ?? 'main';
      const channelMap = new Map(channelStore.list().map((record) => [record.name, record]));
      const record = ensureChannel(channelMap, space, channel);
      if (record.archived) {
        throw new BusError('INVALID_CHANNEL', { space, channel, reason: 'archived' });
      }
      const mentions = parseMentions(parsed.text);
      if (mentions.all && !isOwner(callerMember)) {
        throw new BusError('FORBIDDEN', {
          space,
          name: callerMember.name,
          reason: 'broadcast_all',
        });
      }
      if (mentions.all) {
        rateLimiter.check(`${callerMember.name}:all`);
      }
      rateLimiter.check(callerMember.name);
      try {
        return backend.transaction(() => {
          const message = backend.log(space).append({
            kind: MESSAGE_KIND.POST,
            from: callerMember.name,
            text: parsed.text,
            channel,
            time: now(),
          });
          const wake = wakeEngine.onPost(space, message);
          return {
            message,
            targets: wake?.targets ?? [],
            warnings: wake?.warnings ?? [],
          };
        });
      } catch (err) {
        wakeEngine.invalidateSpace(space);
        throw err;
      }
    });

    const { message, targets, warnings } = committed;
    let woken = [];
    let deliveryWarnings = [];
    try {
      const summary = await dispatchWakes({
        space,
        message,
        targets,
        wakeMember: (target) => peerRuntime.wakeMember(target),
        recoverWakeFailure,
      });
      woken = summary.woken;
      deliveryWarnings = summary.deliveryWarnings;
    } catch (err) {
      deliveryWarnings = (targets ?? []).map((target) => ({
        name: target.name,
        reason: errorReason(err),
      }));
    }
    return {
      seq: message.seq,
      channel: message.channel,
      woken,
      deliveryWarnings,
      warnings,
    };
  }

  async function readBoard(space, caller, input) {
    const rawInput = input ?? {};
    const parsed = validateReadBoard(input);
    const limit = rawInput.limit === undefined
      ? Math.min(Number(effectiveLimits.defaultReadLimit) || 1, 500)
      : parsed.limit;

    return enqueue(space, async () => {
      const callerMember = resolveCaller(backend, space, caller);
      const spaceRecord = backend.spaces.get(space);
      const channelStore = backend.channels(space);
      const logStore = backend.log(space);
      const allChannels = new Map(channelStore.list().map((record) => [record.name, record]));

      let explicitChannel = null;
      if (parsed.channel !== undefined && parsed.channel !== '*') {
        explicitChannel = parsed.channel;
        ensureChannel(allChannels, space, explicitChannel);
      }

      const subscriptions = normalizeSubscriptions(channelStore.listForMember(callerMember.name));

      let messages;
      if (parsed.seqs !== undefined) {
        messages = logStore.readBySeqs(parsed.seqs);
        if (explicitChannel) {
          messages = messages.filter((message) => message.channel === explicitChannel);
        }
        messages.sort((a, b) => Number(a.seq) - Number(b.seq));
      } else {
        let channels;
        let channelMinSeq;
        if (explicitChannel) {
          channels = [explicitChannel];
          channelMinSeq = {};
        } else if (parsed.channel === '*') {
          channels = '*';
          channelMinSeq = {};
        } else {
          channels = subscriptions.map((sub) => sub.channel);
          channelMinSeq = channelMinSeqFor(subscriptions);
        }
        const since = parsed.since;
        messages = logStore.readFiltered({
          ...(since !== undefined ? { since } : {}),
          limit,
          channels,
          channelMinSeq,
        });
        messages.sort((a, b) => Number(a.seq) - Number(b.seq));
      }

      const maxBytes = Number(effectiveLimits.readBoardMaxBytes) || LIMITS.readBoardMaxBytes;
      const truncatedResult = truncateMessages(messages, maxBytes);
      const kept = truncatedResult.messages;
      const truncated = truncatedResult.truncated;

      const existingLastRead = Number(callerMember.lastReadSeq) || 0;
      const maxReturnedSeq = kept.length > 0
        ? Math.max(...kept.map((message) => Number(message.seq) || 0))
        : 0;
      const nextLastRead = Math.max(existingLastRead, maxReturnedSeq);

      if (spaceRecord.state === SPACE_STATE.OPEN && kept.length > 0) {
        const updated = backend.transaction(() => backend.roster(space).update(callerMember.name, {
          lastReadSeq: nextLastRead,
          updatedAt: now(),
        }));
        wakeEngine.noteRead(space, callerMember.name, nextLastRead);
        wakeEngine.noteMember(updated);
      }

      const response = {
        messages: kept,
        headSeq: logStore.lastSeq(),
        lastReadSeq: nextLastRead,
      };

      if (truncated) {
        const nextSince = kept.length > 0 ? kept[kept.length - 1].seq : (parsed.since ?? 0);
        response.truncated = true;
        response.nextSince = nextSince;
        let mentionRemaining = false;
        try {
          const visibleChannels = subscriptions.map((sub) => sub.channel);
          const subSet = new Set(visibleChannels);
          const after = logStore.readFiltered({
            since: nextSince,
            channels: visibleChannels,
            channelMinSeq: channelMinSeqFor(subscriptions),
          });
          const membersByName = new Map(backend.roster(space).list().map((m) => [m.name, m]));
          mentionRemaining = after.some((message) => {
            if (message.kind && message.kind !== MESSAGE_KIND.POST) return false;
            if (message.from === callerMember.name) return false;
            return messageMentionsMember(message, callerMember, membersByName, subSet);
          });
        } catch {
          mentionRemaining = false;
        }
        if (mentionRemaining) response.unreadMentionWarning = true;
      }

      if (parsed.status) {
        response.status = buildStatusSnapshot(backend, space, now);
      }

      return response;
    });
  }

  async function swarmWait(space, caller, input) {
    const parsed = validateSwarmWait(input);
    return enqueue(space, async () => {
      const callerMember = resolveCaller(backend, space, caller);
      assertSpaceOpen(backend, space);
      if (isOwner(callerMember)) {
        throw new BusError('FORBIDDEN', {
          message: 'Answer the user directly and end your turn without calling swarm_wait — ending your turn already parks you on the board.',
        });
      }
      const result = wakeEngine.park(space, callerMember.name, {
        since: parsed.since,
        mentionsOnly: parsed.mentions_only,
      });
      if (result?.parked) return { parked: true };
      return { parked: false, messages: result?.messages ?? [] };
    });
  }

  return { postMessage, readBoard, swarmWait };
}
