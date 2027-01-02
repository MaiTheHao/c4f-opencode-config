import { MEMBER_STATE } from '../contract/constants.js';
import { LIMITS } from '../contract/board-schemas.js';
import { normalizeSubscriptions } from './helpers.js';

export function buildStatusSnapshot(backend, space, now, opts = {}) {
  const spaceRecord = backend.spaces.get(space);
  const roster = backend.roster(space);
  const channelStore = backend.channels(space);
  const ts = now();
  const rawThreshold = Number(opts?.stallThresholdMs);
  const stallThresholdMs = Number.isFinite(rawThreshold) && rawThreshold > 0
    ? rawThreshold
    : LIMITS.stallThresholdMs;
  const members = roster.list().map((member) => {
    const subs = normalizeSubscriptions(channelStore.listForMember(member.name));
    const channelNames = [];
    for (const sub of subs) {
      if (!channelNames.includes(sub.channel)) channelNames.push(sub.channel);
    }
    if (!channelNames.includes('main')) channelNames.push('main');
    channelNames.sort();
    const working = member.state === MEMBER_STATE.WORKING;
    const active = working || member.state === MEMBER_STATE.WAITING;
    const idleOrWorkingMs = active ? Math.max(0, ts - (Number(member.updatedAt) || 0)) : 0;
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
      idleOrWorkingMs,
      stalled: working && idleOrWorkingMs >= stallThresholdMs,
    };
  });
  let headSeq = 0;
  try {
    headSeq = Number(backend.log(space).lastSeq()) || 0;
  } catch {
    headSeq = 0;
  }
  const snapshot = {
    space: {
      id: spaceRecord.id,
      title: spaceRecord.title,
      state: spaceRecord.state,
    },
    members,
    headSeq,
  };
  if (typeof backend.deliveries === 'function') {
    try {
      const deliveries = backend.deliveries(space).summary();
      if (deliveries && (
        Number(deliveries.pending) > 0
        || Number(deliveries.inFlight) > 0
        || Number(deliveries.dead) > 0
      )) {
        snapshot.deliveries = deliveries;
      }
    } catch {
      // Status snapshots stay best effort when outbox data is unavailable.
    }
  }
  if (typeof backend.tasks === 'function') {
    try {
      const tasks = backend.tasks(space).summary();
      if (tasks && Number(tasks.total) > 0) {
        snapshot.tasks = tasks;
      }
    } catch {
      // Status snapshots stay best effort when task data is unavailable.
    }
  }
  return snapshot;
}
