import { BusError } from '../contract/domain-errors.js';
import { ACTOR_TYPE, MEMBER_STATE, TASK_STATE } from '../contract/constants.js';
import {
  isDirectChild,
  isOwner,
} from './board-support.js';

/**
 * Structured task board actions with an explicit authorization matrix.
 *
 * Every authorization decision lives here (never in prompt text):
 * - create: owner may accept (default) or draft; peers may only create drafts.
 * - accept / approve / reject / cancel: owner only.
 * - claim: any live member atomically claims a ready task.
 * - complete / fail: task owner or coordinator.
 * - release: task owner, direct parent of the task owner, or coordinator.
 * - land: owner only (git merge + verify gate outside the DB queue).
 * - list / get: any live member (also works on a closed space).
 */
export function createTaskActions({
  backend,
  wakeEngine,
  now,
  enqueue,
  workspaceManager,
  root,
  limits,
  verifyCommand,
  actorType,
}) {
  const clock = typeof now === 'function' ? now : () => Date.now();
  const schedule = typeof enqueue === 'function'
    ? enqueue
    : (_key, fn) => Promise.resolve().then(fn);

  function withTransaction(fn) {
    if (typeof backend.transaction === 'function') return backend.transaction(fn);
    return fn();
  }

  function normalizeCaller(space, caller) {
    if (caller && typeof caller === 'object' && typeof caller.name === 'string') {
      return caller;
    }
    const name = typeof caller === 'string' ? caller : caller?.name;
    const member = name ? backend.roster(space).get(name) : null;
    if (!member) {
      throw new BusError('UNKNOWN_SENDER', { space, name: name ?? null });
    }
    if (member.killed || member.state === MEMBER_STATE.KILLED) {
      throw new BusError('FORBIDDEN', {
        space,
        name: member.name,
        reason: MEMBER_STATE.KILLED,
      });
    }
    return member;
  }

  function requireOwner(space, caller) {
    if (!isOwner(caller)) {
      throw new BusError('OWNERSHIP_DENIED', {
        space,
        name: caller.name,
        reason: 'owner_only',
      });
    }
  }

  function requireTaskId(input) {
    if (typeof input?.id !== 'string' || input.id.trim().length === 0) {
      throw new BusError('INVALID_TASK', { field: 'id' });
    }
    return input.id;
  }

  function taskStore(space) {
    if (typeof backend.tasks !== 'function') {
      throw new BusError('INVALID_ACTION', { field: 'task_op', reason: 'tasks_unavailable' });
    }
    return backend.tasks(space);
  }

  function actorTypeFor(caller) {
    return isOwner(caller) ? ACTOR_TYPE.OWNER : ACTOR_TYPE.PEER;
  }

  function pickDeliveryTargets(space) {
    let members;
    try {
      members = backend.roster(space).list();
    } catch {
      return [];
    }
    const live = members.filter(
      (member) => !member.killed && member.state !== MEMBER_STATE.KILLED,
    );
    const idlePeers = live.filter(
      (member) => member.addedBy !== null
        && member.name !== 'coordinator'
        && (member.state === MEMBER_STATE.WAITING || member.state === MEMBER_STATE.STOPPED),
    );
    if (idlePeers.length > 0) return idlePeers;
    const coordinator = live.find((member) => member.addedBy === null);
    return coordinator ? [coordinator] : [];
  }

  function enqueueReadyDeliveries(space, readyTasks, ts) {
    if (typeof backend.deliveries !== 'function') return [];
    const list = (Array.isArray(readyTasks) ? readyTasks : [readyTasks])
      .filter((task) => task && task.status === TASK_STATE.READY);
    if (list.length === 0) return [];
    let deliveryStore;
    try {
      deliveryStore = backend.deliveries(space);
    } catch {
      return [];
    }
    if (!deliveryStore || typeof deliveryStore.enqueue !== 'function') return [];
    const targets = pickDeliveryTargets(space);
    if (targets.length === 0) return [];
    const created = [];
    for (const task of list) {
      for (const target of targets) {
        try {
          const row = deliveryStore.enqueue({
            seq: null,
            deliveryKey: `task:${task.id}:ready`,
            memberId: target.name,
            kind: 'task_ready',
            payload: { taskId: task.id, title: task.title },
            now: ts,
          });
          if (row) created.push(row);
        } catch {
          // Task-ready outbox enqueue is best effort; the task mutation stands.
        }
      }
    }
    return created;
  }

  function respond(task, extra = {}) {
    if (!task) return { ...(extra ?? {}), task: null };
    return { ...(extra ?? {}), ...task, task };
  }

  function respondResult(result) {
    if (!result || typeof result !== 'object') return result;
    if (result.task === undefined) return result;
    return respond(result.task, result);
  }

  function resolveLandPeerName(space, task, branch, input) {
    if (typeof input.name === 'string' && input.name.length > 0) return input.name;
    if (typeof task.owner === 'string' && task.owner.length > 0) return task.owner;
    if (typeof branch === 'string' && branch.length > 0) {
      const prefix = `swarm/${space}/`;
      if (branch.startsWith(prefix)) {
        const candidate = branch.slice(prefix.length);
        if (candidate.length > 0 && !candidate.includes('/')) return candidate;
      }
    }
    return null;
  }

  async function handleLand(space, caller, input) {
    requireOwner(space, caller);
    const id = requireTaskId(input);
    const phase1 = await schedule(space, async () => {
      const store = taskStore(space);
      const task = store.get(id);
      if (!task) {
        throw new BusError('NOT_FOUND', { space, taskId: id });
      }
      if (task.status !== TASK_STATE.REVIEW && task.status !== TASK_STATE.IN_PROGRESS) {
        throw new BusError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_landable',
          status: task.status,
        });
      }
      const inputBranch = typeof input.branch === 'string' && input.branch.length > 0
        ? input.branch
        : null;
      const taskBranch = typeof task.branch === 'string' && task.branch.length > 0
        ? task.branch
        : null;
      const branch = inputBranch ?? taskBranch;
      const peerName = resolveLandPeerName(space, task, branch, input);
      if (!peerName) {
        throw new BusError('INVALID_TASK', {
          space,
          taskId: id,
          field: 'name',
          reason: 'missing_peer_name',
        });
      }
      return {
        task,
        name: peerName,
        branch: branch ?? `swarm/${space}/${peerName}`,
      };
    });

    if (!workspaceManager || typeof workspaceManager.land !== 'function') {
      throw new BusError('INVALID_ACTION', {
        field: 'task_op',
        reason: 'land_unavailable',
      });
    }
    const configuredVerify = limits && limits.verifyCommand !== undefined && limits.verifyCommand !== null
      ? limits.verifyCommand
      : verifyCommand;
    let landResult;
    try {
      landResult = await workspaceManager.land({
        space,
        name: phase1.name,
        branch: phase1.branch,
        rootDir: root,
        baseHead: input.base_head ?? input.baseHead,
        verifyCommand: configuredVerify,
      });
    } catch (err) {
      throw toLandDeliveryError(err, { space, taskId: id, name: phase1.name });
    }

    return schedule(space, async () => withTransaction(() => {
      const store = taskStore(space);
      const current = store.get(id);
      if (!current) {
        throw new BusError('NOT_FOUND', { space, taskId: id });
      }
      const ts = clock();
      const landActorType = actorType ?? ACTOR_TYPE.OWNER;
      if (!landResult || landResult.landed !== true) {
        if (typeof store.logEvent === 'function') {
          try {
            store.logEvent(id, 'land_failed', caller.name, {
              reason: 'verify_failed',
              rolledBack: landResult?.rolledBack === true,
              verifyExitCode: landResult?.verifyExitCode ?? null,
              verifyOutput: landResult?.verifyOutput ?? null,
              previousHead: landResult?.previousHead ?? null,
              attemptedBranch: landResult?.attemptedBranch ?? phase1.branch,
            }, ts, landActorType);
          } catch {
            // Recording the land failure event is best effort.
          }
        }
        const latest = store.get(id) ?? current;
        return respond(latest, {
          landed: false,
          rolledBack: landResult?.rolledBack === true,
          verifyOutput: landResult?.verifyOutput ?? null,
        });
      }

      const baseResult = current.result && typeof current.result === 'object' && !Array.isArray(current.result)
        ? current.result
        : {};
      const changedFiles = Array.isArray(landResult.changedFiles) ? landResult.changedFiles : [];
      const resultPayload = {
        ...baseResult,
        landed: true,
        verified: landResult.verified ?? null,
        commitSha: landResult.commitSha,
        changedFiles,
      };
      let outcome;
      if (current.status === TASK_STATE.REVIEW) {
        outcome = store.approve(id, {
          actor: caller.name,
          actorType: landActorType,
          result: resultPayload,
          commitSha: landResult.commitSha,
          now: ts,
        });
      } else if (current.status === TASK_STATE.IN_PROGRESS) {
        outcome = store.complete(id, {
          actor: caller.name,
          actorType: landActorType,
          isOwner: true,
          status: TASK_STATE.COMPLETED,
          branch: landResult.branch ?? phase1.branch,
          commitSha: landResult.commitSha,
          result: resultPayload,
          now: ts,
        });
      } else {
        throw new BusError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_landable',
          status: current.status,
        });
      }
      enqueueReadyDeliveries(space, outcome.unblocked, ts);
      return respond(outcome.task, {
        landed: true,
        commitSha: landResult.commitSha,
        verified: landResult.verified ?? null,
        changedFiles,
        unblocked: outcome.unblocked ?? [],
      });
    }));
  }

  function toLandDeliveryError(err, extra) {
    if (err instanceof BusError) return err;
    return new BusError('DELIVERY_FAILED', {
      ...extra,
      cause: err?.message ?? String(err),
      ...(err?.code ? { code: err.code } : {}),
    });
  }

  async function handleTask(space, callerInput, action) {
    const caller = normalizeCaller(space, callerInput);
    const op = action.task_op;
    const input = action.task && typeof action.task === 'object' ? action.task : {};

    if (op === 'list') {
      const store = taskStore(space);
      const options = {};
      if (input.status !== undefined) options.status = input.status;
      if (input.owner !== undefined) options.owner = input.owner;
      if (input.label !== undefined) options.label = input.label;
      if (input.limit !== undefined) options.limit = input.limit;
      if (input.include_details !== undefined) options.includeDetails = Boolean(input.include_details);
      else if (input.includeDetails !== undefined) options.includeDetails = Boolean(input.includeDetails);
      const tasks = store.list(options);
      let summary = null;
      if (typeof store.summary === 'function') {
        try {
          summary = store.summary();
        } catch {
          summary = null;
        }
      }
      return { tasks, ...(summary ? { summary } : {}) };
    }

    if (op === 'get') {
      const id = requireTaskId(input);
      const store = taskStore(space);
      const task = store.get(id);
      if (!task) return respond(null);
      return respond(task);
    }

    if (op === 'create') {
      const owner = isOwner(caller);
      if (!owner && input.accept === true) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: caller.name,
          reason: 'owner_only',
          field: 'accept',
        });
      }
      const accept = owner ? input.accept !== false : false;
      const store = taskStore(space);
      const ts = clock();
      const createInput = {
        title: input.title,
        description: input.description,
        acceptanceCriteria: input.acceptance_criteria ?? input.acceptanceCriteria,
        dependsOn: input.depends_on ?? input.dependsOn,
        priority: input.priority,
        labels: input.labels,
        accept,
        status: input.status,
        source: input.source,
        externalRef: input.external_ref ?? input.externalRef,
        metadata: input.metadata,
        createdBy: caller.name,
        actorType: actorTypeFor(caller),
        now: ts,
      };
      if (input.id !== undefined) createInput.id = input.id;
      const task = withTransaction(() => store.create(createInput));
      return respond(task);
    }

    if (op === 'land') {
      return handleLand(space, caller, input);
    }

    const id = requireTaskId(input);
    const store = taskStore(space);
    const ts = clock();
    const owner = isOwner(caller);

    if (op === 'accept') {
      requireOwner(space, caller);
      const result = withTransaction(() => {
        const task = store.accept(id, {
          actor: caller.name,
          actorType: ACTOR_TYPE.OWNER,
          now: ts,
        });
        enqueueReadyDeliveries(space, [task], ts);
        return task;
      });
      return respond(result);
    }

    if (op === 'claim') {
      const task = withTransaction(() => store.claim(id, {
        member: caller.name,
        actorType: actorTypeFor(caller),
        now: ts,
      }));
      return respond(task);
    }

    if (op === 'complete') {
      const completed = withTransaction(() => {
        const result = store.complete(id, {
          actor: caller.name,
          actorType: actorTypeFor(caller),
          isOwner: owner,
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.result !== undefined ? { result: input.result } : {}),
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.commit_sha !== undefined
            ? { commitSha: input.commit_sha }
            : input.commitSha !== undefined
              ? { commitSha: input.commitSha }
              : {}),
          ...(input.expected_version !== undefined
            ? { expectedVersion: input.expected_version }
            : input.expectedVersion !== undefined
              ? { expectedVersion: input.expectedVersion }
              : {}),
          now: ts,
        });
        enqueueReadyDeliveries(space, result.unblocked, ts);
        return result;
      });
      return respondResult(completed);
    }

    if (op === 'approve') {
      requireOwner(space, caller);
      const approved = withTransaction(() => {
        const result = store.approve(id, {
          actor: caller.name,
          actorType: ACTOR_TYPE.OWNER,
          ...(input.result !== undefined ? { result: input.result } : {}),
          ...(input.commit_sha !== undefined
            ? { commitSha: input.commit_sha }
            : input.commitSha !== undefined
              ? { commitSha: input.commitSha }
              : {}),
          now: ts,
        });
        enqueueReadyDeliveries(space, result.unblocked, ts);
        return result;
      });
      return respondResult(approved);
    }

    if (op === 'reject') {
      requireOwner(space, caller);
      const rejected = withTransaction(() => {
        const task = store.reject(id, {
          actor: caller.name,
          actorType: ACTOR_TYPE.OWNER,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(input.reopen_to !== undefined
            ? { reopenTo: input.reopen_to }
            : input.reopenTo !== undefined
              ? { reopenTo: input.reopenTo }
              : {}),
          now: ts,
        });
        enqueueReadyDeliveries(space, [task], ts);
        return task;
      });
      return respond(rejected);
    }

    if (op === 'fail') {
      const failed = withTransaction(() => {
        const result = store.fail(id, {
          actor: caller.name,
          actorType: actorTypeFor(caller),
          isOwner: owner,
          ...(input.reopen !== undefined ? { reopen: input.reopen === true } : {}),
          ...(input.error !== undefined
            ? { error: input.error }
            : input.reason !== undefined
              ? { error: input.reason }
              : {}),
          now: ts,
        });
        return result;
      });
      return respondResult(failed);
    }

    if (op === 'release') {
      const task = store.get(id);
      if (!task) {
        throw new BusError('NOT_FOUND', { space, taskId: id });
      }
      const ownerName = task.owner;
      const isCallerOwner = isOwner(caller);
      const isTaskOwner = Boolean(ownerName) && ownerName === caller.name;
      let isParentOfOwner = false;
      if (!isCallerOwner && !isTaskOwner && ownerName) {
        const ownerMember = backend.roster(space).get(ownerName);
        isParentOfOwner = isDirectChild(caller, ownerMember);
      }
      if (!isCallerOwner && !isTaskOwner && !isParentOfOwner) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          taskId: id,
          actor: caller.name,
          owner: ownerName,
          reason: 'not_owner_or_parent',
        });
      }
      const released = withTransaction(() => {
        const result = store.release(id, {
          actor: caller.name,
          actorType: isCallerOwner ? ACTOR_TYPE.OWNER : ACTOR_TYPE.PEER,
          isOwner: isCallerOwner || isParentOfOwner,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          now: ts,
        });
        enqueueReadyDeliveries(space, [result], ts);
        return result;
      });
      return respond(released);
    }

    if (op === 'cancel') {
      requireOwner(space, caller);
      const cancelled = withTransaction(() => {
        const result = store.cancel(id, {
          actor: caller.name,
          actorType: ACTOR_TYPE.OWNER,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          now: ts,
        });
        return result;
      });
      return respondResult(cancelled);
    }

    throw new BusError('INVALID_ACTION', { field: 'task_op', task_op: op });
  }

  return { handleTask };
}
