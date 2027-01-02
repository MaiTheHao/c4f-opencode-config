import { createHash } from 'node:crypto';
import path from 'node:path';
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

export function deriveProjectSpaceId(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
    throw new BusError('INVALID_ACTION', { field: 'rootDir' });
  }
  const resolved = path.resolve(rootDir);
  const digest = createHash('sha256').update(resolved).digest('hex').slice(0, 16);
  return validateSpaceId(`prj-${digest}`);
}

/**
 * Ensure the persistent repo/project-scoped space exists for rootDir.
 *
 * The project space is keyed by the repo root path hash (`prj-<sha256[:16]>`)
 * so multiple OpenCode sessions can attach to the same persistent board. The
 * coordinator member is reused across sessions; when a fresh session attaches
 * and no other member owns that session id, the coordinator's sessionID is
 * rebound so the new session resolves to the persistent project space.
 */
export function ensureProjectSpace(backend, opts = {}) {
  const rootDir = opts.rootDir;
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
    throw new BusError('INVALID_ACTION', { field: 'rootDir' });
  }
  const resolvedRoot = path.resolve(rootDir);
  const spaceId = deriveProjectSpaceId(resolvedRoot);
  const now = resolveClock(opts.clock, null);
  const defaultTitle = path.basename(resolvedRoot) || resolvedRoot;
  const title = typeof opts.title === 'string' && opts.title.length > 0
    ? opts.title
    : defaultTitle;
  const sessionID = typeof opts.sessionID === 'string' && opts.sessionID.length > 0
    ? opts.sessionID
    : null;

  return backend.transaction(() => {
    const attrs = { title, ...(now ? { createdAt: now() } : {}) };
    const result = backend.spaces.create(spaceId, attrs);
    if (result.space.state === SPACE_STATE.CLOSED) {
      throw new BusError('SPACE_CLOSED', { space: spaceId });
    }

    const channels = backend.channels(spaceId);
    channels.ensureMain();

    const roster = backend.roster(spaceId);
    const existing = roster.get('coordinator');
    let bindSession = null;
    if (sessionID) {
      const holder = backend.resolveSession(sessionID);
      if (!holder || (holder.space === spaceId && holder.member?.name === 'coordinator')) {
        bindSession = sessionID;
      }
    }

    let member;
    if (!existing) {
      member = roster.put({
        name: 'coordinator',
        sessionID: bindSession,
        model: null,
        wakeMode: 'mentions',
        state: MEMBER_STATE.WORKING,
        waitSince: null,
        lastReadSeq: 0,
        lastNudgedSeq: 0,
        killed: false,
        addedBy: null,
        workspace: 'inherit',
        workspacePath: resolvedRoot,
      });
    } else {
      const patch = {};
      if (existing.addedBy !== null) patch.addedBy = null;
      if (existing.workspace !== 'inherit') patch.workspace = 'inherit';
      if (existing.workspacePath !== resolvedRoot) patch.workspacePath = resolvedRoot;
      if (bindSession && existing.sessionID !== bindSession) {
        patch.sessionID = bindSession;
        patch.state = MEMBER_STATE.WORKING;
        patch.wakeMode = 'mentions';
        patch.waitSince = null;
      }
      member = Object.keys(patch).length > 0
        ? roster.update('coordinator', patch)
        : existing;
    }

    channels.subscribe('main', 'coordinator', 0, { home: true });

    return {
      space: result.space,
      member,
      created: result.created,
      pruned: result.pruned ?? [],
    };
  });
}

function existingCoordinatorResult(backend, { space, member }) {
  if (member.addedBy !== null) {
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
  if (opts.scope === 'project' && typeof opts.rootDir === 'string' && opts.rootDir.length > 0) {
    return ensureProjectSpace(backend, {
      rootDir: opts.rootDir,
      title: opts.title,
      sessionID: opts.sessionID,
      clock: opts.clock,
    });
  }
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
