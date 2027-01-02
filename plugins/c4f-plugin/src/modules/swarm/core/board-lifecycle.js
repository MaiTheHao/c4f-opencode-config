import { BusError } from '../contract/domain-errors.js';
import { CLEANUP_STATE, MEMBER_STATE, SPACE_STATE } from '../contract/constants.js';
import { ensureCoordinatorSpace } from './spaces.js';
import { findLatestUndeliveredCandidate, isOwner, resolveCaller } from './board-support.js';
import { toWorkspaceTarget, withBusyRetry } from './helpers.js';

export function createBoardLifecycle({
  backend,
  wakeEngine,
  now,
  root,
  enqueue,
  instructions,
  sessionHooks,
  workspaceManager,
  peerRuntime,
  limits,
}) {
  const schedule = typeof enqueue === 'function'
    ? enqueue
    : (_key, fn) => Promise.resolve().then(fn);
  async function putRole(sessionID, role) {
    if (!instructions || typeof instructions.putRole !== 'function') return;
    try {
      await instructions.putRole(sessionID, role);
    } catch {
      // Instructions are best effort; context hook remains the fallback.
    }
  }

  async function removeRole(sessionID) {
    if (!instructions || typeof instructions.removeRole !== 'function') return;
    try {
      await instructions.removeRole(sessionID);
    } catch {
      // Instructions are best effort; context hook remains the fallback.
    }
  }

  async function ensureCoordinator(opts = {}) {
    const sessionID = opts.sessionID;
    const dir = opts.rootDir ?? root;
    const result = await enqueue(`session:${sessionID}`, async () =>
      ensureCoordinatorSpace(backend, { sessionID, rootDir: dir, clock: now }));
    if (Array.isArray(result.pruned) && result.pruned.length > 0) {
      wakeEngine.invalidateSpaces(result.pruned);
      for (const prunedSpace of result.pruned) {
        try {
          sessionHooks?.onSpaceClosed?.(prunedSpace);
        } catch {
          // Activation callbacks are best effort.
        }
      }
    }
    wakeEngine.noteMember(result.member);
    wakeEngine.resolveSession(sessionID);
    try {
      sessionHooks?.onMemberAdded?.(
        result.space && typeof result.space === 'object' ? result.space.id : result.space,
        result.member,
      );
    } catch {
      // Activation callbacks are best effort.
    }
    await putRole(sessionID, 'owner');
    return {
      space: result.space,
      member: result.member,
      created: result.created,
    };
  }

  async function reconcileBoot() {
    const spaces = backend.spaces.list();
    let repaired = 0;
    let resetDeliveries = 0;
    let releasedTasks = 0;
    let cleanedWorkspaces = 0;
    for (const spaceRecord of spaces) {
      if (spaceRecord.state !== SPACE_STATE.OPEN) continue;
      let outcome;
      try {
        outcome = await schedule(spaceRecord.id, async () =>
          withBusyRetry(() => backend.transaction(() => {
            const record = backend.spaces.get(spaceRecord.id);
            if (record.state !== SPACE_STATE.OPEN) {
              return {
                changed: [],
                resetDeliveries: 0,
                releasedTasks: 0,
                cleanupMembers: [],
              };
            }
            const roster = backend.roster(spaceRecord.id);
            const ts = now();
            const changed = [];
            const stoppedNames = new Set();
            for (const member of roster.list()) {
              if (member.killed || member.state === MEMBER_STATE.KILLED) continue;
              if (member.state !== MEMBER_STATE.WORKING
                && member.state !== MEMBER_STATE.WAITING) continue;
              const next = roster.update(member.name, {
                state: MEMBER_STATE.STOPPED,
                wakeMode: 'mentions',
                waitSince: null,
                lastNudgedSeq: Math.min(
                  Number(member.lastNudgedSeq) || 0,
                  Number(member.lastReadSeq) || 0,
                ),
                updatedAt: ts,
              });
              changed.push(next);
              stoppedNames.add(next.name);
            }
            let resetCount = 0;
            if (typeof backend.deliveries === 'function') {
              const deliveryStore = backend.deliveries(spaceRecord.id);
              if (deliveryStore && typeof deliveryStore.resetStaleInFlight === 'function') {
                resetCount = Number(deliveryStore.resetStaleInFlight({
                  now: ts,
                  staleLockMs: 0,
                })) || 0;
              }
            }
            let releasedCount = 0;
            if (typeof backend.tasks === 'function'
              && typeof backend.tasks(spaceRecord.id).releaseByOwner === 'function') {
              const taskStore = backend.tasks(spaceRecord.id);
              const owners = new Set(stoppedNames);
              for (const member of roster.list()) {
                if (member.killed || member.state === MEMBER_STATE.KILLED) {
                  owners.add(member.name);
                }
              }
              for (const owner of owners) {
                const released = taskStore.releaseByOwner(owner, {
                  actor: 'system',
                  actorType: 'system',
                  reason: 'boot_reconcile',
                  now: ts,
                });
                if (Array.isArray(released)) releasedCount += released.length;
              }
            }
            let cleanupMembers = [];
            if (workspaceManager && typeof roster.listCleanupPending === 'function') {
              cleanupMembers = roster.listCleanupPending();
            }
            return {
              changed,
              resetDeliveries: resetCount,
              releasedTasks: releasedCount,
              cleanupMembers,
            };
          })));
      } catch (err) {
        if (err?.code === 'UNKNOWN_SPACE') continue;
        throw err;
      }
      for (const member of outcome.changed ?? []) wakeEngine.noteMember(member);
      repaired += (outcome.changed ?? []).length;
      resetDeliveries += outcome.resetDeliveries || 0;
      releasedTasks += outcome.releasedTasks || 0;

      for (const member of outcome.cleanupMembers ?? []) {
        if (!workspaceManager || typeof workspaceManager.cleanup !== 'function') continue;
        let cleanupState;
        let cleanupError = null;
        try {
          await workspaceManager.cleanup(toWorkspaceTarget({
            space: spaceRecord.id,
            mode: member.workspace,
            path: member.workspacePath,
            name: member.name,
            rootDir: root,
          }));
          cleanupState = CLEANUP_STATE.DONE;
          cleanedWorkspaces += 1;
        } catch (err) {
          cleanupState = CLEANUP_STATE.FAILED;
          cleanupError = err?.message ?? String(err);
        }
        try {
          const updated = await schedule(spaceRecord.id, async () =>
            withBusyRetry(() => backend.transaction(() => {
              const rosterStore = backend.roster(spaceRecord.id);
              const current = rosterStore.get(member.name);
              if (!current) return null;
              return rosterStore.update(member.name, {
                cleanupState,
                cleanupError,
                updatedAt: now(),
              });
            })));
          if (updated) wakeEngine.noteMember(updated);
        } catch {
          // Cleanup outcome recording is best effort; boot still completes.
        }
      }
    }
    return { repaired, resetDeliveries, releasedTasks, cleanedWorkspaces };
  }

  async function markSessionStopped(sessionID, reason) {
    const initial = backend.resolveSession(sessionID);
    if (!initial) return { stopped: false };
    return enqueue(initial.space, async () => {
      const fresh = backend.resolveSession(sessionID);
      if (!fresh) return { stopped: false };
      const { space } = fresh;
      let updatedMember = null;
      let output = { stopped: false };
      try {
        output = await withBusyRetry(() => backend.transaction(() => {
          const record = backend.spaces.get(space);
          if (record.state !== SPACE_STATE.OPEN) return { stopped: false };
          const roster = backend.roster(space);
          const member = roster.get(fresh.member.name);
          if (!member) return { stopped: false };
          if (member.killed || member.state === MEMBER_STATE.KILLED) return { stopped: false };
          if (member.state !== MEMBER_STATE.WORKING) return { stopped: false };
          updatedMember = roster.update(member.name, {
            state: MEMBER_STATE.STOPPED,
            wakeMode: 'mentions',
            waitSince: null,
            lastNudgedSeq: Math.min(
              Number(member.lastNudgedSeq) || 0,
              Number(member.lastReadSeq) || 0,
            ),
            updatedAt: now(),
          });
          return {
            space,
            name: member.name,
            stopped: true,
            reason: reason ?? null,
          };
        }));
      } catch (err) {
        if (err?.code === 'SPACE_CLOSED' || err?.code === 'UNKNOWN_SPACE') {
          return { stopped: false };
        }
        throw err;
      }
      if (updatedMember) wakeEngine.noteMember(updatedMember);
      if (!output.stopped) return { stopped: false };
      return { space: output.space, name: output.name, stopped: true };
    });
  }

  async function recoverWakeFailure(space, name, opts = {}) {
    const seq = Number(opts?.seq);
    const previous = opts?.previous ?? {};
    const allowRetry = opts?.allowRetry !== false;
    return schedule(space, async () => {
      let updatedMember = null;
      const result = await withBusyRetry(() => backend.transaction(() => {
        const spaceRecord = backend.spaces.get(space);
        if (spaceRecord.state !== SPACE_STATE.OPEN) return { restored: false, retryTarget: null };
        const roster = backend.roster(space);
        const member = roster.get(name);
        if (!member) return { restored: false, retryTarget: null };
        if (member.killed || member.state === MEMBER_STATE.KILLED) return { restored: false, retryTarget: null };
        if (member.state !== MEMBER_STATE.WORKING) return { restored: false, retryTarget: null };
        if (Number(member.lastNudgedSeq) !== seq) return { restored: false, retryTarget: null };
        if (!(Number(member.lastReadSeq) < seq)) return { restored: false, retryTarget: null };

        const baseSeen = Math.max(
          Number(member.lastReadSeq) || 0,
          Number(previous?.lastNudgedSeq) || 0,
        );
        const previousAnything = previous?.state === MEMBER_STATE.WAITING
          && previous?.wakeMode === 'anything';
        const latest = allowRetry
          ? findLatestUndeliveredCandidate(backend, space, member, baseSeen, {
            mentionsOnly: !previousAnything,
          })
          : null;
        if (latest && allowRetry) {
          const updated = roster.update(name, {
            state: MEMBER_STATE.WORKING,
            wakeMode: 'mentions',
            waitSince: null,
            lastNudgedSeq: latest.seq,
            updatedAt: now(),
          });
          updatedMember = updated;
          return {
            restored: false,
            retryTarget: {
              name: updated.name,
              sessionID: updated.sessionID,
              space,
              seq: latest.seq,
              channel: latest.channel,
              from: latest.from,
              text: latest.text,
              delivery: 'steer',
              previous,
            },
          };
        }

        const updated = roster.update(name, {
          state: previous?.state ?? MEMBER_STATE.STOPPED,
          wakeMode: previous?.wakeMode ?? 'mentions',
          waitSince: previous?.waitSince === undefined ? null : previous.waitSince,
          lastNudgedSeq: previous?.lastNudgedSeq ?? 0,
          updatedAt: now(),
        });
        updatedMember = updated;
        return { restored: true, retryTarget: null };
      }));
      if (updatedMember) wakeEngine.noteMember(updatedMember);
      return result;
    });
  }

  async function closeSpace(space, caller) {
    return enqueue(space, async () => {
      const callerMember = resolveCaller(backend, space, caller);
      if (!isOwner(callerMember)) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: callerMember.name,
          reason: 'owner_only',
        });
      }
      const sessionIDs = backend.roster(space).list()
        .map((member) => member?.sessionID)
        .filter((sessionID) => typeof sessionID === 'string' && sessionID.length > 0);
      const closed = backend.transaction(() => {
        const record = backend.spaces.get(space);
        if (record.state !== SPACE_STATE.OPEN) throw new BusError('SPACE_CLOSED', { space });
        const livePeers = backend.roster(space).countLivePeers();
        if (livePeers > 0) {
          throw new BusError('FORBIDDEN', {
            space,
            message: 'Kill all live peers before closing the space',
            livePeers,
          });
        }
        return backend.spaces.close(space, { closedAt: now() });
      });
      wakeEngine.invalidateSpace(space);
      try {
        sessionHooks?.onSpaceClosed?.(space);
      } catch {
        // Activation callbacks are best effort.
      }
      for (const sessionID of sessionIDs) {
        await removeRole(sessionID);
      }
      return closed;
    });
  }

  return {
    ensureCoordinator,
    reconcileBoot,
    markSessionStopped,
    recoverWakeFailure,
    closeSpace,
  };
}
