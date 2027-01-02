import { BusError } from '../contract/domain-errors.js';
import { MESSAGE_KIND, SPACE_STATE } from '../contract/constants.js';
import {
  LIMITS,
  validateBoardPost,
  validateReadBoard,
  validateSwarmWait,
} from '../contract/board-schemas.js';
import { parseAllMentions } from './mentions.js';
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

const MENTION_SCAN_LIMIT = 100;

export function createMessageActions({
  backend,
  wakeEngine,
  peerRuntime,
  rateLimiter,
  limits: effectiveLimits,
  now,
  enqueue,
  enqueueDispatch,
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
      const parsedMentions = parseAllMentions(parsed.text);
      if (parsedMentions.outside.all) {
        rateLimiter.check(`${space}:${callerMember.name}:all`);
      }
      rateLimiter.check(`${space}:${callerMember.name}`);
      try {
        return backend.transaction(() => {
          const message = backend.log(space).append({
            kind: MESSAGE_KIND.POST,
            from: callerMember.name,
            text: parsed.text,
            channel,
            time: now(),
          });
          const wake = wakeEngine.onPost(space, message, { parsedMentions });
          const targets = wake?.targets ?? [];
          if (targets.length > 0 && typeof backend.deliveries === 'function') {
            const deliveryStore = backend.deliveries(space);
            if (deliveryStore && typeof deliveryStore.enqueue === 'function') {
              for (const target of targets) {
                deliveryStore.enqueue({
                  seq: message.seq,
                  deliveryKey: `msg:${message.seq}`,
                  memberId: target.name,
                  kind: 'wake',
                  payload: {
                    seq: message.seq,
                    channel: message.channel,
                    from: message.from,
                    text: message.text,
                  },
                  now: now(),
                });
              }
            }
          }
          return {
            message,
            targets,
            warnings: wake?.warnings ?? [],
            wakeWarning: wake?.wakeWarning ?? null,
          };
        });
      } catch (err) {
        wakeEngine.invalidateSpace(space);
        throw err;
      }
    });

    const { message, targets, warnings, wakeWarning } = committed;
    let woken = [];
    let deliveryWarnings = [];
    const schedule = typeof enqueueDispatch === 'function' ? enqueueDispatch : enqueue;
    try {
      const summary = await schedule(space, async () => {
        try {
          let deliveryStore = null;
          if (typeof backend.deliveries === 'function') {
            try {
              deliveryStore = backend.deliveries(space);
            } catch {
              deliveryStore = null;
            }
          }
          return await dispatchWakes({
            space,
            message,
            targets,
            wakeMember: (target) => peerRuntime.wakeMember(target),
            recoverWakeFailure,
            deliveries: deliveryStore,
            clock: now,
            lockOwner: `${space}:dispatch`,
          });
        } catch (err) {
          return {
            woken: [],
            deliveryWarnings: (targets ?? []).map((target) => ({
              name: target.name,
              reason: errorReason(err),
            })),
          };
        }
      });
      woken = summary.woken ?? [];
      deliveryWarnings = summary.deliveryWarnings ?? [];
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
      ...(wakeWarning ? { wakeWarning } : {}),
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
      const subscriptions = normalizeSubscriptions(channelStore.listForMember(callerMember.name));
      const subscriptionChannels = new Set(subscriptions.map((sub) => sub.channel));

      let explicitChannel = null;
      if (parsed.channel !== undefined && parsed.channel !== '*') {
        explicitChannel = parsed.channel;
        ensureChannel(allChannels, space, explicitChannel);
      }

      const existingLastRead = Number(callerMember.lastReadSeq) || 0;
      const maxBytes = Number(effectiveLimits.readBoardMaxBytes) || LIMITS.readBoardMaxBytes;
      const isSeqs = parsed.seqs !== undefined;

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

      let messages;
      if (isSeqs) {
        messages = logStore.readBySeqs(parsed.seqs);
        if (explicitChannel) {
          messages = messages.filter((message) => message.channel === explicitChannel);
        } else if (parsed.channel !== '*') {
          // Never leak unsubscribed channel messages via guessed seqs.
          const subByChannel = new Map(
            subscriptions.map((sub) => [sub.channel, sub]),
          );
          messages = messages.filter((message) => {
            if (!message) return false;
            const channel = message.channel ?? 'main';
            if (channel === 'main') return true;
            const sub = subByChannel.get(channel);
            if (!sub) return false;
            const seq = Number(message.seq) || 0;
            return seq > (Number(sub.subscribedAtSeq) || 0);
          });
        }
        messages.sort((a, b) => Number(a.seq) - Number(b.seq));
      } else {
        const since = parsed.since;
        messages = logStore.readFiltered({
          ...(since !== undefined ? { since } : {}),
          limit,
          channels,
          channelMinSeq,
        });
        messages.sort((a, b) => Number(a.seq) - Number(b.seq));
      }

      const previewCharsRaw = Number(effectiveLimits.readBoardMessageTextChars);
      const previewChars = Number.isFinite(previewCharsRaw) && previewCharsRaw > 0
        ? Math.floor(previewCharsRaw)
        : LIMITS.readBoardMessageTextChars;
      const previewMessages = messages.map((message) => {
        if (!message || typeof message.text !== 'string' || message.text.length <= previewChars) {
          return message;
        }
        return {
          ...message,
          text: `${message.text.slice(0, previewChars)}…`,
          textTruncated: true,
        };
      });
      const truncatedResult = truncateMessages(previewMessages, maxBytes);
      const kept = truncatedResult.messages;
      const byteTruncated = truncatedResult.truncated;

      let truncated = byteTruncated;
      let nextSince;
      let nextLastRead = existingLastRead;
      let doNotAdvance = false;

      if (isSeqs) {
        if (truncated) {
          nextSince = kept.length > 0
            ? kept[kept.length - 1].seq
            : (parsed.since ?? 0);
        }
      } else {
        const maxReturnedSeq = kept.length > 0
          ? Math.max(...kept.map((message) => Number(message.seq) || 0))
          : 0;
        const firstReturnedSeq = kept.length > 0 ? Number(kept[0].seq) || 0 : null;

        if (parsed.since !== undefined) {
          let remaining = false;
          if (kept.length > 0) {
            const more = logStore.readFiltered({
              since: maxReturnedSeq,
              limit: 1,
              channels,
              channelMinSeq,
            });
            remaining = Array.isArray(more) && more.length > 0;
          }
          truncated = Boolean(byteTruncated || remaining);
          if (truncated) {
            nextSince = kept.length > 0 ? maxReturnedSeq : parsed.since;
          }
          nextLastRead = Math.max(existingLastRead, maxReturnedSeq);
        } else {
          let olderUnread = false;
          if (firstReturnedSeq !== null) {
            const older = logStore.readFiltered({
              since: existingLastRead,
              limit: 1,
              channels,
              channelMinSeq,
            });
            olderUnread = Array.isArray(older)
              && older.length > 0
              && (Number(older[0].seq) || 0) < firstReturnedSeq;
          }
          if (olderUnread) {
            truncated = true;
            nextSince = existingLastRead;
            nextLastRead = existingLastRead;
            doNotAdvance = true;
          } else {
            truncated = Boolean(byteTruncated);
            if (truncated && kept.length > 0) {
              nextSince = maxReturnedSeq;
            }
            nextLastRead = Math.max(existingLastRead, maxReturnedSeq);
          }
        }
      }

      if (
        spaceRecord.state === SPACE_STATE.OPEN
        && !isSeqs
        && !doNotAdvance
        && kept.length > 0
      ) {
        const maxSeqByChannel = new Map();
        for (const message of kept) {
          if (!message) continue;
          const channel = message.channel ?? 'main';
          const seq = Number(message.seq) || 0;
          const previous = maxSeqByChannel.get(channel) ?? 0;
          if (seq > previous) maxSeqByChannel.set(channel, seq);
        }
        const ts = now();
        const updated = backend.transaction(() => {
          if (typeof channelStore.advanceRead === 'function') {
            for (const [channel, maxSeq] of maxSeqByChannel.entries()) {
              channelStore.advanceRead(callerMember.name, channel, maxSeq, ts);
            }
          }
          return backend.roster(space).update(callerMember.name, {
            lastReadSeq: nextLastRead,
            updatedAt: ts,
          });
        });
        for (const [channel, maxSeq] of maxSeqByChannel.entries()) {
          wakeEngine.noteRead(space, callerMember.name, maxSeq, channel);
        }
        wakeEngine.noteMember(updated);
      }

      const response = {
        messages: kept,
        headSeq: logStore.lastSeq(),
        lastReadSeq: isSeqs ? existingLastRead : nextLastRead,
      };

      if (truncated) {
        response.truncated = true;
        response.nextSince = isSeqs
          ? nextSince
          : (nextSince !== undefined ? nextSince : existingLastRead);
        if (!isSeqs) {
          let mentionRemaining = false;
          try {
            const after = logStore.readFiltered({
              since: response.nextSince,
              limit: MENTION_SCAN_LIMIT,
              channels,
              channelMinSeq,
            });
            const membersByName = new Map(backend.roster(space).list().map((m) => [m.name, m]));
            mentionRemaining = after.some((message) => {
              if (message.kind && message.kind !== MESSAGE_KIND.POST) return false;
              if (message.from === callerMember.name) return false;
              return messageMentionsMember(
                message,
                callerMember,
                membersByName,
                subscriptionChannels,
              );
            });
          } catch {
            mentionRemaining = false;
          }
          if (mentionRemaining) response.unreadMentionWarning = true;
        }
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
          message: 'Answer the user directly and end your turn without calling swarm_wait — the owner is not parked on the board; ending your turn returns control to the user.',
        });
      }
      const result = wakeEngine.park(space, callerMember.name, {
        since: parsed.since,
        mentionsOnly: parsed.mentions_only,
        limit: effectiveLimits.defaultReadLimit,
        previewChars: effectiveLimits.readBoardMessageTextChars,
        maxBytes: effectiveLimits.readBoardMaxBytes,
      });
      if (result?.parked) return { parked: true };
      return {
        parked: false,
        messages: result?.messages ?? [],
        ...(result?.truncated ? { truncated: true, nextSince: result.nextSince } : {}),
      };
    });
  }

  return { postMessage, readBoard, swarmWait };
}
