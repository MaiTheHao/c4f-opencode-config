import { BusError, StoreError } from '../contract/domain-errors.js';
import { MEMBER_STATE, MESSAGE_KIND, SPACE_STATE } from '../contract/constants.js';
import {
  LIMITS,
  validateMemberName,
  validateTitle,
  validateBoardPost,
  validateSwarmAction,
  validateReadBoard,
  validateSwarmWait,
} from '../contract/board-schemas.js';
import { parseMentions } from './mentions.js';
import { ensureCoordinatorSpace } from './spaces.js';
import {
  resolveClock,
  matchesMemberName,
  normalizeSubscriptions,
  errorReason,
  toWorkspaceTarget,
  truncateMessages,
} from './helpers.js';
import { dispatchWakes } from './wake-dispatch.js';

function toDeliveryError(err, details = {}) {
  if (err instanceof BusError && err.code === 'DELIVERY_FAILED') return err;
  return new BusError('DELIVERY_FAILED', {
    ...details,
    cause: err?.message ?? String(err),
    ...(err?.code ? { code: err.code } : {}),
  });
}

/**
 * Board-backed swarm service.
 *
 * @param {Object} opts
 * @param {import('./ports.js').BoardBackend} opts.backend
 * @param {Object} opts.wakeEngine
 * @param {import('./ports.js').WorkerRuntimePort} opts.workerRuntime
 * @param {import('./ports.js').WorkspacePort} opts.workspaceManager
 * @param {Object} opts.rateLimiter
 * @param {Object} [opts.limits]
 * @param {Function | import('./ports.js').Clock} [opts.clock]
 * @param {string} [opts.rootDir]
 */
export function createBoardService({
  backend,
  wakeEngine,
  workerRuntime,
  workspaceManager,
  rateLimiter,
  limits,
  clock,
  rootDir,
} = {}) {
  if (!backend) throw new BusError('INVALID_ACTION', { field: 'backend' });
  if (!wakeEngine) throw new BusError('INVALID_ACTION', { field: 'wakeEngine' });
  if (!workerRuntime) throw new BusError('INVALID_ACTION', { field: 'workerRuntime' });
  if (!workspaceManager) throw new BusError('INVALID_ACTION', { field: 'workspaceManager' });

  const effectiveLimits = { ...LIMITS, ...(limits ?? {}) };
  const now = resolveClock(clock);
  const root = rootDir ?? null;

  /** @type {Map<string, Promise<void>>} */
  const queues = new Map();

  function enqueue(space, fn) {
    const key = typeof space === 'string' ? space : String(space);
    const prev = queues.get(key) ?? Promise.resolve();
    const run = prev.then(() => fn());
    const tail = run.then(() => undefined, () => undefined);
    queues.set(key, tail);
    tail.then(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    return run;
  }

  function callerNameOf(caller) {
    if (typeof caller === 'string') return caller;
    return caller?.name;
  }

  function resolveCaller(space, caller) {
    const name = callerNameOf(caller);
    const member = name ? backend.roster(space).get(name) : null;
    if (!member) throw new BusError('UNKNOWN_SENDER', { space, name: name ?? null });
    if (member.killed || member.state === MEMBER_STATE.KILLED) {
      throw new BusError('FORBIDDEN', { space, name: member.name, reason: MEMBER_STATE.KILLED });
    }
    return member;
  }

  function assertSpaceOpen(space) {
    const record = backend.spaces.get(space);
    if (record.state !== SPACE_STATE.OPEN) throw new BusError('SPACE_CLOSED', { space });
    return record;
  }

  function ensureChannel(someChannels, space, channel) {
    const record = someChannels.get(channel);
    if (!record) {
      throw new BusError('INVALID_CHANNEL', { space, channel, reason: 'unknown' });
    }
    return record;
  }

  function messageMentionsMember(message, member, membersByName, subscriptionChannels) {
    const parsed = parseMentions(message?.text ?? '');
    if (parsed.all) return true;
    if (parsed.names.some((name) => matchesMemberName(member.name, name))) return true;
    if (parsed.channels.some((channel) => subscriptionChannels.has(channel))) return true;
    if (member.name === 'coordinator') {
      const author = membersByName.get(message?.from);
      if (author && author.role === 'worker' && author.addedBy) {
        const parent = membersByName.get(author.addedBy);
        if (parent && parent.killed && parsed.names.includes(author.addedBy)) return true;
      }
    }
    return false;
  }

  function buildStatusSnapshot(space) {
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
        role: member.role,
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
    return {
      space: {
        id: spaceRecord.id,
        title: spaceRecord.title,
        state: spaceRecord.state,
      },
      members,
    };
  }

  function resolveSession(sessionID) {
    return wakeEngine.resolveSession(sessionID);
  }

  async function ensureCoordinator(opts = {}) {
    const sessionID = opts.sessionID;
    const dir = opts.rootDir ?? root;
    const result = await enqueue(`session:${sessionID}`, async () =>
      ensureCoordinatorSpace(backend, { sessionID, rootDir: dir, clock: now }));
    if (Array.isArray(result.pruned) && result.pruned.length > 0) {
      wakeEngine.invalidateSpaces(result.pruned);
    }
    wakeEngine.noteMember(result.member);
    wakeEngine.resolveSession(sessionID);
    return {
      space: result.space,
      member: result.member,
      created: result.created,
    };
  }

  async function reconcileBoot() {
    const spaces = backend.spaces.list();
    let repaired = 0;
    for (const spaceRecord of spaces) {
      if (spaceRecord.state !== SPACE_STATE.OPEN) continue;
      const updated = await enqueue(spaceRecord.id, async () => backend.transaction(() => {
        const record = backend.spaces.get(spaceRecord.id);
        if (record.state !== SPACE_STATE.OPEN) return [];
        const roster = backend.roster(spaceRecord.id);
        const changed = [];
        for (const member of roster.list()) {
          if (member.killed || member.state === MEMBER_STATE.KILLED) continue;
          if (member.state !== MEMBER_STATE.WORKING && member.state !== MEMBER_STATE.WAITING) continue;
          const next = roster.update(member.name, {
            state: MEMBER_STATE.STOPPED,
            waitSince: null,
            updatedAt: now(),
          });
          changed.push(next);
        }
        return changed;
      }));
      for (const member of updated) wakeEngine.noteMember(member);
      repaired += updated.length;
    }
    return { repaired };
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
        output = backend.transaction(() => {
          const record = backend.spaces.get(space);
          if (record.state !== SPACE_STATE.OPEN) return { stopped: false };
          const roster = backend.roster(space);
          const member = roster.get(fresh.member.name);
          if (!member) return { stopped: false };
          if (member.killed || member.state === MEMBER_STATE.KILLED) return { stopped: false };
          if (member.state !== MEMBER_STATE.WORKING) return { stopped: false };
          updatedMember = roster.update(member.name, {
            state: MEMBER_STATE.STOPPED,
            waitSince: null,
            updatedAt: now(),
          });
          return {
            space,
            name: member.name,
            stopped: true,
            reason: reason ?? null,
          };
        });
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

  function findLatestUndeliveredMention(space, member, baseSeen) {
    const channelStore = backend.channels(space);
    const subs = normalizeSubscriptions(channelStore.listForMember(member.name));
    const channels = subs.map((sub) => sub.channel);
    const channelMinSeq = {};
    for (const sub of subs) channelMinSeq[sub.channel] = sub.subscribedAtSeq;
    const messages = backend.log(space).readFiltered({
      since: baseSeen,
      channels,
      channelMinSeq,
    });
    const membersByName = new Map(backend.roster(space).list().map((m) => [m.name, m]));
    const subscriptionChannels = new Set(channels);
    let latest = null;
    for (const message of messages) {
      if (message.kind && message.kind !== MESSAGE_KIND.POST) continue;
      if (message.from === member.name) continue;
      if (Number(message.seq) <= baseSeen) continue;
      if (!messageMentionsMember(message, member, membersByName, subscriptionChannels)) continue;
      if (!latest || Number(message.seq) > Number(latest.seq)) latest = message;
    }
    return latest;
  }

  async function recoverWakeFailure(space, name, opts = {}) {
    const seq = Number(opts?.seq);
    const previous = opts?.previous ?? {};
    const allowRetry = opts?.allowRetry !== false;
    return enqueue(space, async () => {
      let updatedMember = null;
      const result = backend.transaction(() => {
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
        const latest = allowRetry ? findLatestUndeliveredMention(space, member, baseSeen) : null;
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
              delivery: 'queue',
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
      });
      if (updatedMember) wakeEngine.noteMember(updatedMember);
      return result;
    });
  }

  async function closeSpace(space, caller) {
    return enqueue(space, async () => {
      const callerMember = resolveCaller(space, caller);
      if (callerMember.role !== 'coordinator') {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: callerMember.name,
          reason: 'coordinator_only',
        });
      }
      const closed = backend.transaction(() => {
        const record = backend.spaces.get(space);
        if (record.state !== SPACE_STATE.OPEN) throw new BusError('SPACE_CLOSED', { space });
        const liveWorkers = backend.roster(space).countLiveWorkers();
        if (liveWorkers > 0) {
          throw new BusError('FORBIDDEN', {
            space,
            message: 'Kill all live workers before closing the space',
            liveWorkers,
          });
        }
        return backend.spaces.close(space, { closedAt: now() });
      });
      wakeEngine.invalidateSpace(space);
      return closed;
    });
  }

  function computeWorkers(action) {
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
    const workers = [];
    for (let i = 0; i < count; i += 1) {
      const index = i + 1;
      const name = grouped ? `${base}-${index}` : base;
      validateMemberName(name);
      const brief = action.tasks !== undefined
        ? `${action.brief}\n\n${action.tasks[i]}`
        : action.brief;
      workers.push({
        name,
        base,
        index,
        count,
        brief,
        groupInfo: { base, index, count },
      });
    }
    return workers;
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
    } else if (caller.role === 'coordinator') {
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

  async function handleAdd(space, caller, action) {
    assertSpaceOpen(space);
    const roster = backend.roster(space);
    const workers = computeWorkers(action);
    if (workers.length > effectiveLimits.maxAddBatch) {
      throw new BusError('INVALID_ACTION', {
        field: action.tasks !== undefined ? 'tasks' : 'n',
        maxAddBatch: effectiveLimits.maxAddBatch,
      });
    }

    const existingByName = new Map(roster.list().map((member) => [member.name, member]));
    for (const worker of workers) {
      if (existingByName.has(worker.name)) {
        throw new BusError('NAME_CONFLICT', { space, name: worker.name });
      }
    }

    const maxLiveWorkers = Number(effectiveLimits.maxLiveWorkers) || 0;
    if (maxLiveWorkers > 0) {
      const liveWorkers = roster.countLiveWorkers();
      if (liveWorkers + workers.length > maxLiveWorkers) {
        throw new BusError('WORKER_CAP', {
          space,
          maxLiveWorkers,
          liveWorkers,
          requested: workers.length,
        });
      }
    }

    const { effectiveChannels, home } = computeAddChannels(space, caller, action);

    // Phase 1: prepare workspaces.
    const prepared = [];
    try {
      for (const worker of workers) {
        let result;
        try {
          result = await workspaceManager.prepare({
            space,
            mode: action.workspace,
            name: worker.name,
            rootDir: root,
          });
        } catch (err) {
          throw toDeliveryError(err, { phase: 'prepare', name: worker.name });
        }
        prepared.push(toWorkspaceTarget({
          space,
          name: worker.name,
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

    // Phase 2: create worker sessions (no prompt yet).
    const created = [];
    try {
      for (let i = 0; i < prepared.length; i += 1) {
        const entry = prepared[i];
        const worker = workers[i];
        let result;
        try {
          result = await workerRuntime.createWorkerSession({
            space,
            name: entry.name,
            model: action.model,
            agent: action.agent,
            workspacePath: entry.path,
            rootDir: entry.rootDir,
          });
        } catch (err) {
          throw toDeliveryError(err, { phase: 'create', name: entry.name });
        }
        created.push({
          entry: { ...entry, ...worker, workspacePath: result?.workspacePath ?? entry.path },
          sessionID: result?.sessionID,
        });
      }
    } catch (err) {
      await cleanupPrepared(prepared);
      throw toDeliveryError(err, { phase: 'create' });
    }

    // Phase 3: one transaction for BRIEF + roster + subscriptions.
    let committed;
    try {
      committed = backend.transaction(() => {
        const logStore = backend.log(space);
        const rosterStore = backend.roster(space);
        const channelStore = backend.channels(space);
        const out = [];
        for (const item of created) {
          const entry = item.entry;
          const briefRecord = logStore.append({
            kind: MESSAGE_KIND.BRIEF,
            from: caller.name,
            text: `@${entry.name} ${entry.brief}`,
            channel: home,
            time: now(),
          });
          const rosterRecord = rosterStore.put({
            name: entry.name,
            role: 'worker',
            sessionID: item.sessionID,
            model: action.model ?? null,
            wakeMode: 'mentions',
            state: MEMBER_STATE.WORKING,
            waitSince: null,
            lastReadSeq: briefRecord.seq,
            lastNudgedSeq: 0,
            killed: false,
            addedBy: caller.name,
            workspace: entry.mode,
            workspacePath: entry.workspacePath,
          });
          channelStore.subscribe('main', entry.name, briefRecord.seq, {
            home: home === 'main',
          });
          if (home !== 'main') {
            channelStore.subscribe(home, entry.name, briefRecord.seq, { home: true });
          }
          for (const channel of effectiveChannels) {
            if (channel === 'main' || channel === home) continue;
            channelStore.subscribe(channel, entry.name, briefRecord.seq, { home: false });
          }
          out.push({
            entry,
            sessionID: item.sessionID,
            briefRecord,
            rosterRecord,
          });
        }
        return out;
      });
    } catch (err) {
      await cleanupPrepared(prepared);
      if (err instanceof BusError || err instanceof StoreError) throw err;
      if (err && (err.name === 'BusError' || err.name === 'StoreError')) throw err;
      throw new StoreError('PERSIST_FAILED', {
        cause: err?.message ?? String(err),
      });
    }

    // Phase 4: brief each worker.
    const briefedSessions = [];
    try {
      for (const item of committed) {
        try {
          await workerRuntime.briefWorker({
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
            from: caller.name,
          });
        } catch (err) {
          throw toDeliveryError(err, { phase: 'brief', name: item.entry.name });
        }
        briefedSessions.push(item.sessionID);
      }
    } catch (err) {
      for (const sessionID of briefedSessions) {
        try {
          await workerRuntime.interruptTurn(sessionID);
        } catch {
          // best effort interrupt
        }
      }
      await cleanupPrepared(prepared);
      try {
        backend.transaction(() => {
          const rosterStore = backend.roster(space);
          const channelStore = backend.channels(space);
          for (const item of committed) {
            rosterStore.delete(item.entry.name);
            channelStore.removeMemberSubscriptions(item.entry.name);
          }
        });
      } catch {
        // best effort rollback
      }
      wakeEngine.invalidateSpace(space);
      throw toDeliveryError(err, { phase: 'brief' });
    }

    for (const item of committed) {
      wakeEngine.noteAppend(space, item.briefRecord);
      wakeEngine.noteMember(item.rosterRecord);
    }

    return {
      workers: committed.map((item) => ({
        name: item.entry.name,
        sessionID: item.sessionID,
        seq: item.briefRecord.seq,
        workspace: item.entry.mode,
        workspacePath: item.entry.workspacePath,
        channels: [...effectiveChannels],
        agent: action.agent ?? null,
      })),
    };
  }

  function canManageTarget(caller, target) {
    if (caller.role === 'coordinator') return true;
    if (target.name === caller.name) return true;
    return target.role === 'worker' && target.addedBy === caller.name;
  }

  async function handleKill(space, caller, action) {
    assertSpaceOpen(space);
    const roster = backend.roster(space);
    const members = roster.list();
    const targets = members.filter((member) => matchesMemberName(member.name, action.name));
    if (targets.length === 0) {
      throw new BusError('UNKNOWN_TARGET', { space, name: action.name });
    }
    for (const target of targets) {
      if (target.role === 'coordinator' || target.name === 'coordinator') {
        throw new BusError('FORBIDDEN', {
          space,
          name: target.name,
          reason: 'coordinator',
        });
      }
      if (caller.role !== 'coordinator' && target.addedBy !== caller.name) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: target.name,
          caller: caller.name,
        });
      }
    }

    let discarded = false;
    for (const target of targets) {
      if (target.killed || target.state === MEMBER_STATE.KILLED) continue;
      if (target.workspace !== 'share' && target.workspace !== 'branch') continue;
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
    }

    for (const target of targets) {
      if (target.killed || target.state === MEMBER_STATE.KILLED) continue;
      try {
        await workspaceManager.cleanup(toWorkspaceTarget({
          space,
          mode: target.workspace,
          path: target.workspacePath,
          name: target.name,
          rootDir: root,
        }));
      } catch (err) {
        throw toDeliveryError(err, { phase: 'cleanup', name: target.name });
      }
    }

    let outcome;
    try {
      outcome = backend.transaction(() => {
        const rosterStore = backend.roster(space);
        const updated = [];
        for (const target of targets) {
          updated.push(rosterStore.update(target.name, {
            killed: true,
            state: MEMBER_STATE.KILLED,
            updatedAt: now(),
          }));
        }
        const killedNames = new Set(targets.map((target) => target.name));
        const orphanedHelpers = rosterStore.list()
          .filter((member) => member.role === 'worker'
            && !member.killed
            && member.state !== MEMBER_STATE.KILLED
            && member.addedBy
            && killedNames.has(member.addedBy))
          .map((member) => member.name);
        return { updated, orphanedHelpers };
      });
    } catch (err) {
      if (err instanceof BusError || err instanceof StoreError) throw err;
      throw new StoreError('PERSIST_FAILED', { cause: err?.message ?? String(err) });
    }
    for (const member of outcome.updated) wakeEngine.noteMember(member);
    return {
      killed: targets.map((target) => target.name),
      orphanedHelpers: outcome.orphanedHelpers,
      discarded,
    };
  }

  async function handleModel(space, caller, action) {
    assertSpaceOpen(space);
    const roster = backend.roster(space);
    const members = roster.list();
    let targets;
    if (action.all) {
      if (caller.role === 'coordinator') {
        targets = members.filter((member) => member.role === 'worker'
          && !member.killed
          && member.state !== MEMBER_STATE.KILLED);
      } else {
        targets = members.filter((member) => !member.killed
          && member.state !== MEMBER_STATE.KILLED
          && (member.name === caller.name
            || (member.role === 'worker' && member.addedBy === caller.name)));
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
      if (!canManageTarget(caller, target)) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: target.name,
          caller: caller.name,
        });
      }
    }
    const updated = backend.transaction(() => targets.map((target) => roster.update(target.name, {
      model: action.model,
      updatedAt: now(),
    })));
    for (const member of updated) wakeEngine.noteMember(member);
    return {
      updated: updated.map((member) => member.name),
      model: action.model,
    };
  }

  async function handleChannel(space, caller, action) {
    if (action.op === 'list') {
      return { channels: backend.channels(space).list() };
    }
    assertSpaceOpen(space);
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
      ensureChannel(channelMap, space, channel);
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
    if (targetName !== caller.name && caller.role !== 'coordinator') {
      if (target.role !== 'worker' || target.addedBy !== caller.name) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: targetName,
          caller: caller.name,
        });
      }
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

  async function handleSwarmAction(space, caller, action) {
    const callerMember = resolveCaller(space, caller);
    if (action.action === 'status') {
      return buildStatusSnapshot(space);
    }
    if (action.action === 'title') {
      if (callerMember.role !== 'coordinator') {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: callerMember.name,
          reason: 'coordinator_only',
        });
      }
      assertSpaceOpen(space);
      const title = validateTitle(action.title);
      return backend.spaces.setTitle(space, title);
    }
    if (action.action === 'add') {
      return handleAdd(space, callerMember, action);
    }
    if (action.action === 'kill') {
      return handleKill(space, callerMember, action);
    }
    if (action.action === 'model') {
      return handleModel(space, callerMember, action);
    }
    if (action.action === 'channel') {
      return handleChannel(space, callerMember, action);
    }
    throw new BusError('INVALID_ACTION', { action: action.action });
  }

  async function fetchPrimaryAgents() {
    const list = workerRuntime?.listPrimaryAgents;
    if (typeof list !== 'function') return [];
    try {
      const agents = await list.call(workerRuntime);
      return Array.isArray(agents) ? agents : [];
    } catch {
      return [];
    }
  }

  async function swarm(space, caller, input) {
    const action = validateSwarmAction(input);
    if (action.action === 'models') {
      const models = await workerRuntime.listModels();
      const primaryAgents = await fetchPrimaryAgents();
      return { models, primaryAgents };
    }
    const result = await enqueue(space, async () => handleSwarmAction(space, caller, action));
    const primaryAgents = await fetchPrimaryAgents();
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      return { ...result, primaryAgents };
    }
    return { result, primaryAgents };
  }

  async function postMessage(space, caller, input) {
    const parsed = validateBoardPost(input);
    const committed = await enqueue(space, async () => {
      const callerMember = resolveCaller(space, caller);
      assertSpaceOpen(space);
      const channelStore = backend.channels(space);
      const channel = parsed.channel ?? channelStore.homeChannel(callerMember.name) ?? 'main';
      const channelMap = new Map(channelStore.list().map((record) => [record.name, record]));
      const record = ensureChannel(channelMap, space, channel);
      if (record.archived) {
        throw new BusError('INVALID_CHANNEL', { space, channel, reason: 'archived' });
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
        wakeMember: (target) => workerRuntime.wakeMember(target),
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
      const callerMember = resolveCaller(space, caller);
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
          channelMinSeq = {};
          for (const sub of subscriptions) {
            channelMinSeq[sub.channel] = sub.subscribedAtSeq;
          }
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
          const visibleMinSeq = {};
          for (const sub of subscriptions) {
            visibleMinSeq[sub.channel] = sub.subscribedAtSeq;
          }
          const subSet = new Set(visibleChannels);
          const after = logStore.readFiltered({
            since: nextSince,
            channels: visibleChannels,
            channelMinSeq: visibleMinSeq,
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
        response.status = buildStatusSnapshot(space);
      }

      return response;
    });
  }

  async function swarmWait(space, caller, input) {
    const parsed = validateSwarmWait(input);
    return enqueue(space, async () => {
      const callerMember = resolveCaller(space, caller);
      assertSpaceOpen(space);
      if (callerMember.role === 'coordinator') {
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

  return {
    resolveSession,
    ensureCoordinator,
    reconcileBoot,
    markSessionStopped,
    recoverWakeFailure,
    closeSpace,
    swarm,
    postMessage,
    readBoard,
    swarmWait,
  };
}
