import { BusError } from '../contract/domain-errors.js';
import { MEMBER_STATE, MESSAGE_KIND } from '../contract/constants.js';
import {
  assertSpaceOpen,
  ensureChannel,
  isDirectChild,
  isOwner,
} from './board-support.js';

export function createChannelActions({ backend, wakeEngine, now }) {
  async function handleChannel(space, caller, action) {
    if (action.op === 'list') {
      return { channels: backend.channels(space).list() };
    }
    assertSpaceOpen(backend, space);
    const channelStore = backend.channels(space);
    const roster = backend.roster(space);
    const logStore = backend.log(space);
    const channelMap = new Map(channelStore.list().map((record) => [record.name, record]));
    const channel = action.channel;

    if (action.op === 'create') {
      const result = backend.transaction(() => {
        const created = channelStore.create(channel, {
          topic: action.topic,
          createdBy: caller.name,
          createdAt: now(),
        });
        const control = {
          op: 'create',
          channel,
          created_by: caller.name,
          ...(action.topic !== undefined ? { topic: action.topic } : {}),
        };
        const record = logStore.append({
          kind: MESSAGE_KIND.CONTROL,
          from: caller.name,
          text: `channel create ${channel}`,
          channel: 'main',
          control,
          time: now(),
        });
        return { channel: created, control: record };
      });
      wakeEngine.noteAppend(space, result.control);
      return result;
    }

    if (action.op === 'archive') {
      if (channel === 'main') {
        throw new BusError('INVALID_CHANNEL', { space, channel, reason: 'main' });
      }
      const existing = ensureChannel(channelMap, space, channel);
      if (!isOwner(caller) && existing.createdBy !== caller.name) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          channel,
          caller: caller.name,
        });
      }
      const result = backend.transaction(() => {
        const archived = channelStore.archive(channel);
        const control = {
          op: 'archive',
          channel,
          created_by: caller.name,
          archived: true,
        };
        const record = logStore.append({
          kind: MESSAGE_KIND.CONTROL,
          from: caller.name,
          text: `channel archive ${channel}`,
          channel: 'main',
          control,
          time: now(),
        });
        return { channel: archived, control: record };
      });
      wakeEngine.noteAppend(space, result.control);
      return result;
    }

    const targetName = action.name ?? caller.name;
    const target = roster.get(targetName);
    if (!target) throw new BusError('UNKNOWN_TARGET', { space, name: targetName });
    if (target.killed || target.state === MEMBER_STATE.KILLED) {
      throw new BusError('FORBIDDEN', { space, name: targetName, reason: MEMBER_STATE.KILLED });
    }
    if (targetName !== caller.name && !isOwner(caller) && !isDirectChild(caller, target)) {
      throw new BusError('OWNERSHIP_DENIED', {
        space,
        name: targetName,
        caller: caller.name,
      });
    }

    if (action.op === 'subscribe') {
      const record = ensureChannel(channelMap, space, channel);
      if (record.archived) {
        throw new BusError('INVALID_CHANNEL', { space, channel, reason: 'archived' });
      }
      const result = backend.transaction(() => {
        const control = {
          op: 'subscribe',
          channel,
          created_by: caller.name,
          member: targetName,
        };
        const controlRecord = logStore.append({
          kind: MESSAGE_KIND.CONTROL,
          from: caller.name,
          text: `channel subscribe ${channel} ${targetName}`,
          channel: 'main',
          control,
          time: now(),
        });
        const atSeq = backend.log(space).lastSeq();
        const subscription = channelStore.subscribe(channel, targetName, atSeq, {
          home: false,
        });
        return { subscription, control: controlRecord };
      });
      wakeEngine.invalidateSpace(space);
      wakeEngine.noteAppend(space, result.control);
      return result;
    }

    if (action.op === 'unsubscribe') {
      if (channel === 'main') {
        throw new BusError('FORBIDDEN', {
          space,
          channel,
          memberId: targetName,
          reason: 'main',
        });
      }
      ensureChannel(channelMap, space, channel);
      const result = backend.transaction(() => {
        channelStore.unsubscribe(channel, targetName);
        const control = {
          op: 'unsubscribe',
          channel,
          created_by: caller.name,
          member: targetName,
        };
        const controlRecord = logStore.append({
          kind: MESSAGE_KIND.CONTROL,
          from: caller.name,
          text: `channel unsubscribe ${channel} ${targetName}`,
          channel: 'main',
          control,
          time: now(),
        });
        return {
          channel,
          member: targetName,
          unsubscribed: true,
          control: controlRecord,
        };
      });
      wakeEngine.invalidateSpace(space);
      wakeEngine.noteAppend(space, result.control);
      return result;
    }

    throw new BusError('INVALID_ACTION', { field: 'op', op: action.op });
  }

  return { handleChannel };
}
