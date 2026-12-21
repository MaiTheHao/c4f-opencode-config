import { MEMBER_STATE } from '../contract/constants.js';
import { normalizeSubscriptions } from './helpers.js';

export function buildStatusSnapshot(backend, space, now) {
  const spaceRecord = backend.spaces.get(space);
  const roster = backend.roster(space);
  const channelStore = backend.channels(space);
  const ts = now();
  const members = roster.list().map((member) => {
    const subs = normalizeSubscriptions(channelStore.listForMember(member.name));
    const channelNames = [];
    for (const sub of subs) {
      if (!channelNames.includes(sub.channel)) channelNames.push(sub.channel);
    }
    if (!channelNames.includes('main')) channelNames.push('main');
    channelNames.sort();
    const active = member.state === MEMBER_STATE.WORKING || member.state === MEMBER_STATE.WAITING;
    return {
      name: member.name,
      model: member.model,
      state: member.state,
      wakeMode: member.wakeMode,
      waitSince: member.waitSince,
      lastReadSeq: member.lastReadSeq,
      lastNudgedSeq: member.lastNudgedSeq,
      killed: member.killed,
      addedBy: member.addedBy,
      workspace: member.workspace,
      workspacePath: member.workspacePath,
      channels: channelNames,
      updatedAt: member.updatedAt,
      idleOrWorkingMs: active ? Math.max(0, ts - (Number(member.updatedAt) || 0)) : 0,
    };
  });
  let headSeq = 0;
  try {
    headSeq = Number(backend.log(space).lastSeq()) || 0;
  } catch {
    headSeq = 0;
  }
  return {
    space: {
      id: spaceRecord.id,
      title: spaceRecord.title,
      state: spaceRecord.state,
    },
    members,
    headSeq,
  };
}
