import { createHash } from 'node:crypto';
import { BusError } from '../contract/domain-errors.js';
import { MEMBER_STATE, SPACE_STATE } from '../contract/constants.js';
import { validateSpaceId } from '../contract/board-schemas.js';
import { resolveClock } from './helpers.js';

export function deriveSpaceId(sessionID) {
  if (typeof sessionID !== 'string' || sessionID.length === 0) {
    throw new BusError('INVALID_ID', { sessionID });
  }
  const digest = createHash('sha256').update(sessionID).digest('hex').slice(0, 16);
  return validateSpaceId(`sw-${digest}`);
}

function existingCoordinatorResult(backend, { space, member }) {
  if (member.role !== 'coordinator') {
    throw new BusError('FORBIDDEN', {
      sessionID: member.sessionID,
      space,
      member: member.name,
    });
  }
  const spaceRecord = backend.spaces.get(space);
  if (spaceRecord.state === SPACE_STATE.CLOSED) {
    throw new BusError('SPACE_CLOSED', { space });
  }
  return { space: spaceRecord, member, created: false, pruned: [] };
}

export function ensureCoordinatorSpace(backend, opts = {}) {
  const { sessionID, rootDir } = opts;
  if (typeof sessionID !== 'string' || sessionID.length === 0) {
    throw new BusError('INVALID_ID', { sessionID });
  }
  const now = resolveClock(opts.clock, null);

  const existing = backend.resolveSession(sessionID);
  if (existing) return existingCoordinatorResult(backend, existing);

  const spaceId = deriveSpaceId(sessionID);
  return backend.transaction(() => {
    const recheck = backend.resolveSession(sessionID);
    if (recheck) return existingCoordinatorResult(backend, recheck);

    const attrs = now ? { createdAt: now() } : {};
    const result = backend.spaces.create(spaceId, attrs);
    if (result.space.state === SPACE_STATE.CLOSED) {
      throw new BusError('SPACE_CLOSED', { space: spaceId });
    }

    const channels = backend.channels(spaceId);
    channels.ensureMain();

    const member = backend.roster(spaceId).put({
      name: 'coordinator',
      role: 'coordinator',
      sessionID,
      model: null,
      wakeMode: 'mentions',
      state: MEMBER_STATE.WORKING,
      waitSince: null,
      lastReadSeq: 0,
      lastNudgedSeq: 0,
      killed: false,
      addedBy: null,
      workspace: 'inherit',
      workspacePath: rootDir ?? null,
    });

    channels.subscribe('main', 'coordinator', 0, { home: true });

    return {
      space: result.space,
      member,
      created: result.created,
      pruned: result.pruned,
    };
  });
}
