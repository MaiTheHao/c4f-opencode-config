import { BusError, StoreError } from '../contract/domain-errors.js';
import { CLEANUP_STATE, MEMBER_STATE, MESSAGE_KIND } from '../contract/constants.js';
import { validateMemberName } from '../contract/board-schemas.js';
import {
  mapConcurrent,
  matchesMemberName,
  normalizeSubscriptions,
  toWorkspaceTarget,
} from './helpers.js';
import {
  normalizeVariantId,
  stripPersistentVariantString,
} from './model-capabilities.js';
import {
  assertSpaceOpen,
  canManageTarget,
  ensureChannel,
  isDescendant,
  isDirectChild,
  isOwner,
  resolveCaller,
  toDeliveryError,
} from './board-support.js';

export function createPeerActions({
  backend,
  wakeEngine,
  peerRuntime,
  workspaceManager,
  limits: effectiveLimits,
  now,
  root,
  instructions,
  enqueue,
  sessionHooks,
}) {
  const schedule = typeof enqueue === 'function'
    ? enqueue
    : (_space, fn) => Promise.resolve().then(fn);
  function computePeers(action) {
    const base = action.name;
    let count;
    let grouped;
    if (action.tasks !== undefined) {
      count = action.tasks.length;
      grouped = true;
    } else if (action.n !== undefined) {
      count = action.n;
      grouped = count > 1;
    } else {
      count = 1;
      grouped = false;
    }
    const peers = [];
    for (let i = 0; i < count; i += 1) {
      const index = i + 1;
      const name = grouped ? `${base}-${index}` : base;
      validateMemberName(name);
      const brief = action.tasks !== undefined
        ? `${action.brief}\n\n${action.tasks[i]}`
        : action.brief;
      peers.push({
        name,
        base,
        index,
        count,
        brief,
        groupInfo: { base, index, count },
      });
    }
    return peers;
  }

  function computeAddChannels(space, caller, action) {
    const channelStore = backend.channels(space);
    const allChannels = new Map(channelStore.list().map((record) => [record.name, record]));
    let effective;
    if (action.channels !== undefined) {
      effective = [];
      for (const channel of action.channels) {
        const record = ensureChannel(allChannels, space, channel);
        if (record.archived) {
          throw new BusError('INVALID_CHANNEL', { space, channel, reason: 'archived' });
        }
        if (!effective.includes(channel)) effective.push(channel);
      }
    } else if (isOwner(caller)) {
      effective = ['main'];
    } else {
      const subs = normalizeSubscriptions(channelStore.listForMember(caller.name));
      const callerHome = channelStore.homeChannel(caller.name) ?? 'main';
      effective = [];
      if (subs.some((sub) => sub.channel === callerHome) || callerHome === 'main') {
        effective.push(callerHome);
      }
      for (const sub of subs) {
        if (!effective.includes(sub.channel)) effective.push(sub.channel);
      }
      if (!effective.includes('main')) effective.push('main');
    }
    const callerHome = channelStore.homeChannel(caller.name) ?? 'main';
    const home = effective.length > 0 ? effective[0] : callerHome;
    return { effectiveChannels: effective, home };
  }

  async function cleanupPrepared(preparedList) {
    for (const entry of preparedList) {
      try {
        await workspaceManager.cleanup(toWorkspaceTarget(entry));
      } catch {
        // best effort cleanup
      }
    }
  }

  function canonicalModelRef(ref) {
    if (!ref) return undefined;
    const variant = ref.variant !== undefined && ref.variant !== ''
      ? normalizeVariantId(ref.variant)
      : undefined;
    return {
      id: ref.id,
      providerID: ref.providerID,
      ...(variant !== undefined && variant !== ''
        ? { variant }
        : {}),
    };
  }

  function canonicalModelString(ref) {
    if (!ref) return null;
    const canonical = canonicalModelRef(ref);
    const base = `${canonical.providerID}/${canonical.id}`;
    return canonical.variant !== undefined
      ? `${base}#${canonical.variant}`
      : base;
  }

  async function resolveActionModel(action) {
    const resolved = await peerRuntime.resolveModel(
      action.model,
      action.variant !== undefined ? { variant: action.variant } : undefined,
    );
    if (!resolved) {
      throw new BusError('INVALID_ACTION', {
        field: 'model',
        reason: 'model must be a non-empty string',
      });
    }
    return canonicalModelRef(resolved);
  }

  async function resolveAddedModel(caller, action) {
    if (action.model !== undefined) return resolveActionModel(action);
    const inherited = typeof caller?.model === 'string' ? caller.model.trim() : '';
    if (inherited.length === 0) return undefined;
    const stripped = stripPersistentVariantString(inherited);
    if (stripped === inherited) return undefined;
    if (typeof stripped !== 'string' || stripped.length === 0) return undefined;
    try {
      return await resolveActionModel({ model: stripped });
    } catch {
      return undefined;
    }
  }

  async function putRoleInstruction(sessionID, role) {
    if (!instructions || typeof instructions.putRole !== 'function') return;
    try {
      await instructions.putRole(sessionID, role);
    } catch {
      // Best effort; hooks also attach instructions on context.
    }
  }

  async function removeRoleInstruction(sessionID) {
    if (!instructions || typeof instructions.removeRole !== 'function') return;
    try {
      await instructions.removeRole(sessionID);
    } catch {
      // Best effort cleanup.
    }
  }

  async function removeRoleInstructions(sessionIDs) {
    for (const sessionID of sessionIDs) {
      if (typeof sessionID !== 'string' || sessionID.length === 0) continue;
      await removeRoleInstruction(sessionID);
    }
  }

  async function interruptSessionsBestEffort(sessionIDs) {
    const valid = (sessionIDs ?? []).filter(
      (sessionID) => typeof sessionID === 'string' && sessionID.length > 0,
    );
    await mapConcurrent(valid, 4, async (sessionID) => {
      try {
        await peerRuntime.interruptTurn(sessionID);
      } catch {
        // best effort interrupt
      }
    });
  }

  async function handleAdd(space, caller, action) {
    assertSpaceOpen(backend, space);
    const roster = backend.roster(space);
    const peers = computePeers(action);
    if (peers.length > effectiveLimits.maxAddBatch) {
      throw new BusError('INVALID_ACTION', {
        field: action.tasks !== undefined ? 'tasks' : 'n',
        maxAddBatch: effectiveLimits.maxAddBatch,
      });
    }

    const existingByName = new Map(roster.list().map((member) => [member.name, member]));
    for (const peer of peers) {
      if (existingByName.has(peer.name)) {
        throw new BusError('NAME_CONFLICT', { space, name: peer.name });
      }
    }

    const maxLivePeers = Number(effectiveLimits.maxLivePeers) || 0;
    if (maxLivePeers > 0) {
      const livePeers = roster.countLivePeers();
      if (livePeers + peers.length > maxLivePeers) {
        throw new BusError('PEER_CAP', {
          space,
          maxLivePeers,
          livePeers,
          requested: peers.length,
        });
      }
    }

    const initialChannels = computeAddChannels(space, caller, action);
    const resolvedAgentId = action.agent !== undefined
      ? await peerRuntime.resolveAgentId(action.agent)
      : undefined;

    let resolvedModel = await resolveAddedModel(caller, action);
    let skipParentModelLookup = false;
    if (resolvedModel === undefined && typeof peerRuntime.resolveInheritedModel === 'function') {
      skipParentModelLookup = true;
      const inherited = await peerRuntime.resolveInheritedModel(caller.sessionID);
      if (inherited !== undefined) resolvedModel = inherited;
    }
    const rosterModel = canonicalModelString(resolvedModel);

    // Phase 1: prepare workspaces outside the space mutation queue.
    const prepared = [];
    try {
      for (const peer of peers) {
        let result;
        try {
          result = await workspaceManager.prepare({
            space,
            mode: action.workspace,
            name: peer.name,
            rootDir: root,
          });
        } catch (err) {
          throw toDeliveryError(err, { phase: 'prepare', name: peer.name });
        }
        prepared.push(toWorkspaceTarget({
          space,
          name: peer.name,
          mode: result?.mode ?? action.workspace,
          path: result?.path,
          branch: result?.branch ?? null,
          rootDir: result?.rootDir ?? root,
        }));
      }
    } catch (err) {
      await cleanupPrepared(prepared);
      throw toDeliveryError(err, { phase: 'prepare' });
    }

    // Phase 2: create peer sessions outside the space mutation queue.
    const createdByIndex = new Array(prepared.length);
    try {
      await mapConcurrent(prepared, 4, async (entry, i) => {
        const peer = peers[i];
        let result;
        try {
          result = await peerRuntime.createPeerSession({
            space,
            name: entry.name,
            model: resolvedModel,
            agent: resolvedAgentId,
            workspacePath: entry.path,
            rootDir: entry.rootDir,
            parentSessionID: caller.sessionID,
            ...(skipParentModelLookup ? { skipParentModelLookup: true } : {}),
          });
        } catch (err) {
          throw toDeliveryError(err, { phase: 'create', name: entry.name });
        }
        createdByIndex[i] = {
          entry: { ...entry, ...peer, workspacePath: result?.workspacePath ?? entry.path },
          sessionID: result?.sessionID,
        };
      });
    } catch (err) {
      const createdSoFar = createdByIndex.filter(Boolean);
      await interruptSessionsBestEffort(createdSoFar.map((item) => item.sessionID));
      await cleanupPrepared(prepared);
      throw toDeliveryError(err, { phase: 'create' });
    }
    const created = createdByIndex;

    // Phase 3: one short enqueue + transaction for BRIEF + roster + subscriptions,
    // re-validating space/caller/names/caps/channels inside the transaction.
    let committed;
    try {
      committed = await schedule(space, async () => backend.transaction(() => {
        assertSpaceOpen(backend, space);
        const freshCaller = resolveCaller(backend, space, caller);
        const rosterStore = backend.roster(space);
        const currentNames = new Set(rosterStore.list().map((member) => member.name));
        for (const peer of peers) {
          if (currentNames.has(peer.name)) {
            throw new BusError('NAME_CONFLICT', { space, name: peer.name });
          }
        }
        const cap = Number(effectiveLimits.maxLivePeers) || 0;
        if (cap > 0) {
          const livePeers = rosterStore.countLivePeers();
          if (livePeers + peers.length > cap) {
            throw new BusError('PEER_CAP', {
              space,
              maxLivePeers: cap,
              livePeers,
              requested: peers.length,
            });
          }
        }
        const freshChannels = computeAddChannels(space, freshCaller, action);
        const logStore = backend.log(space);
        const channelStore = backend.channels(space);
        const out = [];
        for (const item of created) {
          const entry = item.entry;
          const briefRecord = logStore.append({
            kind: MESSAGE_KIND.BRIEF,
            from: freshCaller.name,
            text: `@${entry.name} ${entry.brief}`,
            channel: freshChannels.home,
            time: now(),
          });
          const rosterRecord = rosterStore.put({
            name: entry.name,
            sessionID: item.sessionID,
            model: rosterModel,
            wakeMode: 'mentions',
            state: MEMBER_STATE.WORKING,
            waitSince: null,
            lastReadSeq: briefRecord.seq,
            lastNudgedSeq: 0,
            killed: false,
            addedBy: freshCaller.name,
            workspace: entry.mode,
            workspacePath: entry.workspacePath,
          });
          channelStore.subscribe('main', entry.name, briefRecord.seq, {
            home: freshChannels.home === 'main',
          });
          if (freshChannels.home !== 'main') {
            channelStore.subscribe(freshChannels.home, entry.name, briefRecord.seq, { home: true });
          }
          for (const channel of freshChannels.effectiveChannels) {
            if (channel === 'main' || channel === freshChannels.home) continue;
            channelStore.subscribe(channel, entry.name, briefRecord.seq, { home: false });
          }
          out.push({
            entry,
            sessionID: item.sessionID,
            briefRecord,
            rosterRecord,
          });
        }
        return {
          items: out,
          effectiveChannels: freshChannels.effectiveChannels,
          home: freshChannels.home,
          callerName: freshCaller.name,
        };
      }));
    } catch (err) {
      await interruptSessionsBestEffort(created.map((item) => item.sessionID));
      await cleanupPrepared(prepared);
      if (err instanceof BusError || err instanceof StoreError) throw err;
      if (err && (err.name === 'BusError' || err.name === 'StoreError')) throw err;
      throw new StoreError('PERSIST_FAILED', {
        cause: err?.message ?? String(err),
      });
    }

    const committedItems = committed.items;
    const effectiveChannels = committed.effectiveChannels;
    const home = committed.home;
    const callerName = committed.callerName;
    for (const item of committedItems) {
      try {
        sessionHooks?.onMemberAdded?.(space, item.rosterRecord);
      } catch {
        // Activation callbacks are best effort.
      }
    }

    // Phase 4: attach the role instruction and brief each peer outside the lock.
    try {
      await mapConcurrent(committedItems, 4, async (item) => {
        await putRoleInstruction(item.sessionID, 'peer');
        try {
          await peerRuntime.briefPeer({
            sessionID: item.sessionID,
            space,
            name: item.entry.name,
            brief: item.entry.brief,
            channel: home,
            seq: item.briefRecord.seq,
            groupInfo: item.entry.groupInfo,
            channels: [...effectiveChannels],
            groupIndex: item.entry.index,
            groupCount: item.entry.count,
            from: callerName,
          });
        } catch (err) {
          throw toDeliveryError(err, { phase: 'brief', name: item.entry.name });
        }
      });
    } catch (err) {
      await interruptSessionsBestEffort(committedItems.map((item) => item.sessionID));
      await removeRoleInstructions(committedItems.map((item) => item.sessionID));
      await cleanupPrepared(prepared);
      try {
        await schedule(space, async () => backend.transaction(() => {
          const rosterStore = backend.roster(space);
          const channelStore = backend.channels(space);
          for (const item of committedItems) {
            rosterStore.delete(item.entry.name);
            channelStore.removeMemberSubscriptions(item.entry.name);
          }
        }));
      } catch {
        // best effort rollback
      }
      wakeEngine.invalidateSpace(space);
      try {
        sessionHooks?.onMembersRemoved?.(space, committedItems.map((item) => item.rosterRecord));
      } catch {
        // Activation callbacks are best effort.
      }
      throw toDeliveryError(err, { phase: 'brief' });
    }

    for (const item of committedItems) {
      wakeEngine.noteAppend(space, item.briefRecord);
      wakeEngine.noteMember(item.rosterRecord);
    }

    return {
      peers: committedItems.map((item) => ({
        name: item.entry.name,
        sessionID: item.sessionID,
        seq: item.briefRecord.seq,
        workspace: item.entry.mode,
        workspacePath: item.entry.workspacePath,
        channels: [...effectiveChannels],
        agent: resolvedAgentId ?? null,
      })),
    };
  }

  async function handleKill(space, caller, action) {
    assertSpaceOpen(backend, space);
    const roster = backend.roster(space);
    const members = roster.list();
    const targets = members.filter((member) => matchesMemberName(member.name, action.name));
    if (targets.length === 0) {
      throw new BusError('UNKNOWN_TARGET', { space, name: action.name });
    }
    for (const target of targets) {
      if (isOwner(target) || target.name === 'coordinator') {
        throw new BusError('FORBIDDEN', {
          space,
          name: target.name,
          reason: 'coordinator',
        });
      }
      if (target.name === caller.name) {
        throw new BusError('FORBIDDEN', {
          space,
          name: target.name,
          reason: 'self',
        });
      }
      if (!isOwner(caller) && !isDirectChild(caller, target)) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: target.name,
          caller: caller.name,
        });
      }
    }

    const snapshot = new Map(targets.map((target) => [target.name, {
      sessionID: target.sessionID,
      killed: target.killed,
      state: target.state,
      workspace: target.workspace,
      workspacePath: target.workspacePath,
    }]));

    // Workspace inspection / cleanup and session interruption happen outside
    // the short DB mutation queue.
    let discarded = false;
    const inspectTargets = targets.filter(
      (target) => !(target.killed || target.state === MEMBER_STATE.KILLED)
        && target.workspace === 'share',
    );
    await mapConcurrent(inspectTargets, 4, async (target) => {
      let info;
      try {
        info = await workspaceManager.inspect(toWorkspaceTarget({
          space,
          mode: target.workspace,
          path: target.workspacePath,
          name: target.name,
          rootDir: root,
        }));
      } catch (err) {
        throw toDeliveryError(err, { phase: 'inspect', name: target.name });
      }
      const dirty = Boolean(info?.dirty);
      const unmerged = Boolean(info?.unmerged);
      if (dirty || unmerged) {
        if (action.discard_changes !== true) {
          throw new BusError('WORKSPACE_DIRTY', {
            space,
            name: target.name,
            dirty,
            unmerged,
          });
        }
        discarded = true;
      }
    });

    const activeTargets = targets.filter(
      (target) => !(target.killed || target.state === MEMBER_STATE.KILLED),
    );

    // Phase 2: commit the kill atomically FIRST (roster + owned tasks + wake
    // outbox) so a crash during cleanup never leaves DB state diverged from
    // deleted worktrees.
    let outcome;
    try {
      outcome = await schedule(space, async () => backend.transaction(() => {
        assertSpaceOpen(backend, space);
        const freshCaller = resolveCaller(backend, space, caller);
        const rosterStore = backend.roster(space);
        for (const target of targets) {
          const current = rosterStore.get(target.name);
          const prior = snapshot.get(target.name);
          if (
            !current
            || current.killed
            || current.state === MEMBER_STATE.KILLED
            || current.sessionID !== prior.sessionID
            || current.workspace !== prior.workspace
            || current.workspacePath !== prior.workspacePath
          ) {
            throw new BusError('PERSIST_FAILED', {
              space,
              name: target.name,
              cause: 'CONCURRENT_MODIFICATION',
            });
          }
          if (isOwner(current) || current.name === 'coordinator') {
            throw new BusError('FORBIDDEN', {
              space,
              name: current.name,
              reason: 'coordinator',
            });
          }
          if (current.name === freshCaller.name) {
            throw new BusError('FORBIDDEN', {
              space,
              name: current.name,
              reason: 'self',
            });
          }
          if (!isOwner(freshCaller) && !isDirectChild(freshCaller, current)) {
            throw new BusError('OWNERSHIP_DENIED', {
              space,
              name: current.name,
              caller: freshCaller.name,
            });
          }
        }
        const ts = now();
        const updated = [];
        const channelStore = backend.channels(space);
        for (const target of targets) {
          const current = rosterStore.get(target.name);
          const cleanupState = (current?.workspace ?? target.workspace) === 'share'
            ? CLEANUP_STATE.PENDING
            : CLEANUP_STATE.DONE;
          updated.push(rosterStore.update(target.name, {
            killed: true,
            state: MEMBER_STATE.KILLED,
            cleanupState,
            cleanupError: null,
            updatedAt: ts,
          }));
          if (channelStore && typeof channelStore.removeMemberSubscriptions === 'function') {
            channelStore.removeMemberSubscriptions(target.name);
          }
        }
        const killedNames = new Set(targets.map((target) => target.name));
        const orphanedHelpers = rosterStore.list()
          .filter((member) => !member.killed
            && member.state !== MEMBER_STATE.KILLED
            && member.addedBy !== null
            && member.addedBy
            && killedNames.has(member.addedBy))
          .map((member) => member.name);

        const releasedTasks = [];
        if (typeof backend.tasks === 'function') {
          const taskStore = backend.tasks(space);
          if (taskStore && typeof taskStore.releaseByOwner === 'function') {
            for (const target of targets) {
              const released = taskStore.releaseByOwner(target.name, {
                actor: freshCaller.name,
                reason: 'peer_killed',
                now: ts,
              });
              if (Array.isArray(released) && released.length > 0) {
                releasedTasks.push(...released);
              }
            }
          }
        }
        if (typeof backend.deliveries === 'function') {
          const deliveryStore = backend.deliveries(space);
          if (deliveryStore && typeof deliveryStore.clearForMember === 'function') {
            for (const target of targets) {
              deliveryStore.clearForMember(target.name);
            }
          }
        }
        return { updated, orphanedHelpers, releasedTasks };
      }));
    } catch (err) {
      if (err instanceof BusError || err instanceof StoreError) throw err;
      throw new StoreError('PERSIST_FAILED', { cause: err?.message ?? String(err) });
    }
    for (const member of outcome.updated) wakeEngine.noteMember(member);
    try {
      sessionHooks?.onMembersRemoved?.(space, outcome.updated);
    } catch {
      // Activation callbacks are best effort.
    }

    // Phase 3: best-effort runtime/session interruption and workspace cleanup.
    await interruptSessionsBestEffort(activeTargets.map((target) => target.sessionID));
    const cleanupWarnings = [];
    async function recordCleanupOutcome(target, cleanupState, cleanupError) {
      try {
        await schedule(space, async () => backend.transaction(() => {
          const rosterStore = backend.roster(space);
          const current = rosterStore.get(target.name);
          if (!current) return;
          const updatedMember = rosterStore.update(target.name, {
            cleanupState,
            cleanupError,
            updatedAt: now(),
          });
          wakeEngine.noteMember(updatedMember);
        }));
      } catch {
        // Cleanup outcome recording is best effort; warnings still surface.
      }
    }
    for (const target of activeTargets) {
      try {
        await workspaceManager.cleanup(toWorkspaceTarget({
          space,
          mode: target.workspace,
          path: target.workspacePath,
          name: target.name,
          rootDir: root,
        }));
        await recordCleanupOutcome(target, CLEANUP_STATE.DONE, null);
      } catch (err) {
        const errMessage = err?.message ?? String(err);
        cleanupWarnings.push({
          name: target.name,
          phase: 'cleanup',
          message: errMessage,
          ...(err?.code ? { code: err.code } : {}),
        });
        await recordCleanupOutcome(target, CLEANUP_STATE.FAILED, errMessage);
      }
    }
    await removeRoleInstructions(targets.map((target) => target.sessionID));
    return {
      killed: targets.map((target) => target.name),
      orphanedHelpers: outcome.orphanedHelpers,
      discarded,
      releasedTasks: outcome.releasedTasks,
      ...(cleanupWarnings.length ? { cleanupWarnings } : {}),
    };
  }

  async function handleModel(space, caller, action) {
    assertSpaceOpen(backend, space);
    const roster = backend.roster(space);
    const members = roster.list();
    let targets;
    if (action.all) {
      if (isOwner(caller)) {
        targets = members.filter((member) => !isOwner(member)
          && !member.killed
          && member.state !== MEMBER_STATE.KILLED);
      } else {
        targets = members.filter((member) => !member.killed
          && member.state !== MEMBER_STATE.KILLED
          && (member.name === caller.name
            || isDescendant(members, caller.name, member.name)));
      }
    } else {
      targets = members.filter((member) => matchesMemberName(member.name, action.name));
      if (targets.length === 0) {
        throw new BusError('UNKNOWN_TARGET', { space, name: action.name });
      }
    }
    for (const target of targets) {
      if (target.killed || target.state === MEMBER_STATE.KILLED) {
        throw new BusError('FORBIDDEN', {
          space,
          name: target.name,
          reason: MEMBER_STATE.KILLED,
        });
      }
      const allowed = action.all
        ? !isOwner(target) && (isOwner(caller)
          || target.name === caller.name
          || isDescendant(members, caller.name, target.name))
        : canManageTarget(caller, target);
      if (!allowed) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: target.name,
          caller: caller.name,
        });
      }
    }
    const resolvedModel = await resolveActionModel(action);
    const canonicalModel = canonicalModelString(resolvedModel);
    const snapshot = new Map(targets.map((target) => [target.name, target.sessionID]));

    // Session switching happens outside the short DB mutation queue.
    await mapConcurrent(targets, 4, async (target) => {
      try {
        await peerRuntime.switchModel({
          sessionID: target.sessionID,
          model: canonicalModelRef(resolvedModel),
        });
      } catch (err) {
        throw toDeliveryError(err, { phase: 'switchModel', name: target.name });
      }
    });

    let updated;
    try {
      updated = await schedule(space, async () => backend.transaction(() => {
        assertSpaceOpen(backend, space);
        const freshCaller = resolveCaller(backend, space, caller);
        const rosterStore = backend.roster(space);
        const freshMembers = rosterStore.list();
        for (const target of targets) {
          const current = rosterStore.get(target.name);
          if (
            !current
            || current.killed
            || current.state === MEMBER_STATE.KILLED
            || current.sessionID !== snapshot.get(target.name)
          ) {
            throw new BusError('PERSIST_FAILED', {
              space,
              name: target.name,
              cause: 'CONCURRENT_MODIFICATION',
            });
          }
          const allowed = action.all
            ? !isOwner(current) && (isOwner(freshCaller)
              || current.name === freshCaller.name
              || isDescendant(freshMembers, freshCaller.name, current.name))
            : canManageTarget(freshCaller, current);
          if (!allowed) {
            throw new BusError('OWNERSHIP_DENIED', {
              space,
              name: current.name,
              caller: freshCaller.name,
            });
          }
        }
        return targets.map((target) => rosterStore.update(target.name, {
          model: canonicalModel,
          updatedAt: now(),
        }));
      }));
    } catch (err) {
      if (err instanceof BusError || err instanceof StoreError) throw err;
      throw new StoreError('PERSIST_FAILED', { cause: err?.message ?? String(err) });
    }
    for (const member of updated) wakeEngine.noteMember(member);
    return {
      updated: updated.map((member) => member.name),
      model: canonicalModel,
    };
  }

  return { handleAdd, handleKill, handleModel };
}
