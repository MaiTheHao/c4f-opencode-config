import { BusError } from '../contract/domain-errors.js';
import {
  LIMITS,
  TASK_OPS,
  validateSwarmAction,
  validateTitle,
} from '../contract/board-schemas.js';
import { enrichModelRow } from './model-capabilities.js';
import { matchesMemberName, resolveClock, toWorkspaceTarget } from './helpers.js';
import {
  assertSpaceOpen,
  isOwner,
  isSpaceOpen,
  resolveCaller,
  toDeliveryError,
} from './board-support.js';
import { buildStatusSnapshot } from './board-status.js';
import { createBoardLifecycle } from './board-lifecycle.js';
import { createPeerActions } from './board-peer-actions.js';
import { createChannelActions } from './board-channel-actions.js';
import { createMessageActions } from './board-messages.js';
import { createTaskActions } from './board-tasks.js';
import { ensureProjectSpace as ensureProjectSpaceRecord } from './spaces.js';

const USAGE_HINTS = Object.freeze({
  actions:
    'action must be one of: status, models, title, add, kill, model, channel, task, inspect; example: swarm{action:"status"} or swarm{action:"add", name:"builder", brief:"..."}',
  op: 'op must be one of: create, archive, subscribe, unsubscribe, list; example: swarm{action:"channel", op:"list"}',
  task_op:
    'task_op must be one of: create, accept, list, get, claim, complete, approve, reject, fail, release, cancel, land; example: swarm{action:"task", task_op:"create", task:{title:"..."}}',
  task:
    'task must be a plain object of task fields (id, title, description, depends_on, priority, labels, acceptance_criteria, accept, status, result, branch, commit_sha, reason, reopen, reopen_to, expected_version, owner, label, limit, include_details, source, external_ref, metadata); example: swarm{action:"task", task_op:"list", task:{status:"ready"}}',
  inspect:
    'inspect requires name (valid member name); example: swarm{action:"inspect", name:"builder"}',
  workspace:
    'workspace must be one of: inherit, share; example: swarm{action:"add", name:"builder", brief:"...", workspace:"share"}',
  model:
    'model format is provider/id or provider/id#variant (variant requires model and must not contain #); example: model:"opencode-go/deepseek-v4.1-flash#high"',
  agent:
    'agent is a swarm/<id> definition or a native agent id such as slaves/builder; omit to use the host default',
  title: 'title must be a non-empty string up to 200 chars; example: swarm{action:"title", title:"My swarm"}',
  name:
    'name must match [a-z0-9][a-z0-9_-]{0,23}; "all", "coordinator" and "coordinator-*" are reserved; example: name:"builder"',
  channel:
    'channel must be lowercase, start with a letter, up to 24 chars of a-z0-9- (not "all"/"here"); "main" cannot be created or archived; list channels with swarm{action:"channel", op:"list"}; example: channel:"alerts"',
  channels:
    'channels must be an array of valid channel names (lowercase, start with a letter, up to 24 chars a-z0-9-); example: channels:["main","alerts"]',
  description: 'topic must be a non-empty string up to 512 chars',
  discard_changes:
    'discard_changes must be boolean; pass true only to intentionally discard dirty or unmerged share changes on kill',
  all: 'all must be boolean; on model, all:true (or name:"all") targets all live peers the caller may manage',
  n: 'n must be an integer >= 1; example: swarm{action:"add", name:"builder", brief:"...", n:2}',
  tasks:
    'tasks must be a non-empty array of non-empty strings; example: swarm{action:"add", name:"builder", brief:"...", tasks:["slice 1","slice 2"]}',
  brief:
    'brief must be a non-empty string (it is the new peer\'s entire context); example: swarm{action:"add", name:"builder", brief:"Implement X"}',
  readBoard:
    'read_board accepts {limit?, seqs?, since?, status?, channel?}: limit integer 1-500, seqs array of non-negative integers, since integer >= 0, status boolean',
  post:
    'post_message requires text (non-empty string up to 65536 chars) and optional channel: post_message{text, channel?}',
  wait:
    'swarm_wait requires since (integer >= 0, the highest seq you have read) and optional boolean mentions_only: swarm_wait{since, mentions_only?}',
  space: 'space id must match [a-z0-9][a-z0-9-]{0,62}',
});

function hintForError(err, tool) {
  if (!(err instanceof BusError)) return null;
  const details = err.details && typeof err.details === 'object' ? err.details : {};
  if (err.code === 'INVALID_CHANNEL') return USAGE_HINTS.channel;
  if (err.code === 'INVALID_ID') return USAGE_HINTS.name;
  if (err.code === 'INVALID_POST') return USAGE_HINTS.post;
  if (err.code === 'INVALID_WAIT') return USAGE_HINTS.wait;
  if (err.code === 'INVALID_DESCRIPTION') return USAGE_HINTS.description;
  if (err.code === 'INVALID_SPACE') return USAGE_HINTS.space;
  if (err.code !== 'INVALID_ACTION') return null;
  const field = details.field;
  const reason = typeof details.reason === 'string' ? details.reason : '';
  if (reason.includes('only supported for add and model')) {
    return 'variant is only valid on action "add" or "model"; example: swarm{action:"model", name:"builder", model:"provider/id#variant"}';
  }
  if (field === 'model' || field === 'variant' || /model|variant/.test(reason)) {
    return USAGE_HINTS.model;
  }
  if (field === 'op') return USAGE_HINTS.op;
  if (field === 'task_op') return USAGE_HINTS.task_op;
  if (field === 'task') return USAGE_HINTS.task;
  if (field === 'workspace' || field === 'mode') return USAGE_HINTS.workspace;
  if (field === 'agent') return USAGE_HINTS.agent;
  if (field === 'title') return USAGE_HINTS.title;
  if (field === 'name') return USAGE_HINTS.name;
  if (field === 'channel') return USAGE_HINTS.channel;
  if (field === 'channels') return USAGE_HINTS.channels;
  if (field === 'brief') return USAGE_HINTS.brief;
  if (field === 'n') return USAGE_HINTS.n;
  if (field === 'tasks') return USAGE_HINTS.tasks;
  if (field === 'discard_changes') return USAGE_HINTS.discard_changes;
  if (field === 'all') return USAGE_HINTS.all;
  if (field === 'limit' || field === 'seqs' || field === 'since' || field === 'status'
    || field === 'readBoard') {
    return USAGE_HINTS.readBoard;
  }
  if (Number.isFinite(Number(details.maxAddBatch)) && details.maxAddBatch > 0) {
    return `at most ${details.maxAddBatch} peers per add; split into multiple add calls or use n/tasks <= ${details.maxAddBatch}`;
  }
  if (field === 'action' || details.action !== undefined) return USAGE_HINTS.actions;
  if (tool === 'post_message') return USAGE_HINTS.post;
  if (tool === 'read_board') return USAGE_HINTS.readBoard;
  if (tool === 'swarm_wait') return USAGE_HINTS.wait;
  return USAGE_HINTS.actions;
}

function addActionableHint(err, tool) {
  const hint = hintForError(err, tool);
  if (!hint) return err;
  if (typeof err.message === 'string' && err.message.includes(hint)) return err;
  const existing = err.details && typeof err.details.message === 'string'
    ? err.details.message
    : '';
  const text = existing && !hint.startsWith(existing) ? `${existing}; ${hint}` : hint;
  err.message = `${err.code}: ${text}`;
  err.details = { ...(err.details && typeof err.details === 'object' ? err.details : {}), message: text };
  return err;
}

/**
 * Board-backed swarm service.
 *
 * @param {Object} opts
 * @param {import('./ports.js').BoardBackend} opts.backend
 * @param {Object} opts.wakeEngine
 * @param {import('./ports.js').PeerRuntimePort} opts.peerRuntime
 * @param {import('./ports.js').WorkspacePort} opts.workspaceManager
 * @param {Object} opts.rateLimiter
 * @param {Object} [opts.limits]
 * @param {Function | import('./ports.js').Clock} [opts.clock]
 * @param {string} [opts.rootDir]
 */
export function createBoardService({
  backend,
  wakeEngine,
  peerRuntime,
  workspaceManager,
  rateLimiter,
  limits,
  clock,
  rootDir,
  instructions,
  sessionHooks,
  verifyCommand,
  actorType,
} = {}) {
  if (!backend) throw new BusError('INVALID_ACTION', { field: 'backend' });
  if (!wakeEngine) throw new BusError('INVALID_ACTION', { field: 'wakeEngine' });
  if (!peerRuntime) throw new BusError('INVALID_ACTION', { field: 'peerRuntime' });
  if (!workspaceManager) throw new BusError('INVALID_ACTION', { field: 'workspaceManager' });

  const effectiveLimits = { ...LIMITS, ...(limits ?? {}) };
  const now = resolveClock(clock);
  const root = rootDir ?? null;
  const AGENTS_CACHE_TTL_MS = 60000;

  function createQueue() {
    /** @type {Map<string, Promise<void>>} */
    const queues = new Map();
    return function enqueue(key, fn) {
      const normalized = typeof key === 'string' ? key : String(key);
      const prev = queues.get(normalized) ?? Promise.resolve();
      const run = prev.then(() => fn());
      const tail = run.then(() => undefined, () => undefined);
      queues.set(normalized, tail);
      tail.then(() => {
        if (queues.get(normalized) === tail) queues.delete(normalized);
      });
      return run;
    };
  }

  // Short DB mutation queue per space.
  const enqueue = createQueue();
  // Wake delivery queue per space preserving board seq ordering.
  const enqueueDispatch = createQueue();

  const lifecycle = createBoardLifecycle({
    backend,
    wakeEngine,
    peerRuntime,
    workspaceManager,
    limits: effectiveLimits,
    now,
    root,
    enqueue,
    instructions,
    sessionHooks,
  });
  const peerActions = createPeerActions({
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
  });
  const channelActions = createChannelActions({ backend, wakeEngine, now });
  const messages = createMessageActions({
    backend,
    wakeEngine,
    peerRuntime,
    rateLimiter,
    limits: effectiveLimits,
    now,
    enqueue,
    enqueueDispatch,
    recoverWakeFailure: lifecycle.recoverWakeFailure,
  });
  const taskActions = createTaskActions({
    backend,
    wakeEngine,
    now,
    enqueue,
    workspaceManager,
    root,
    limits: effectiveLimits,
    verifyCommand,
    actorType,
  });

  // SQL-bearing entrypoints only (never hooks): invalidate the RAM projection
  // when another connection/process committed writes since our last check.
  function invalidateIfExternalChanges(space) {
    if (typeof backend.checkExternalChanges !== 'function') return;
    try {
      if (backend.checkExternalChanges()) wakeEngine.invalidateSpace(space);
    } catch {
      // External change detection is best effort; the SQL call proceeds.
    }
  }

  async function handleInspect(space, caller, action) {
    const members = backend.roster(space).list();
    const targets = members.filter((member) => matchesMemberName(member.name, action.name));
    if (targets.length === 0) {
      throw new BusError('UNKNOWN_TARGET', { space, name: action.name });
    }
    const results = [];
    for (const target of targets) {
      const mode = target.workspace ?? 'inherit';
      const targetArg = toWorkspaceTarget({
        space,
        mode,
        path: target.workspacePath,
        name: target.name,
        rootDir: root,
      });
      let detailed;
      try {
        detailed = typeof workspaceManager.inspectDetailed === 'function'
          ? await workspaceManager.inspectDetailed(targetArg)
          : await workspaceManager.inspect(targetArg);
      } catch (err) {
        throw toDeliveryError(err, { phase: 'inspect', name: target.name });
      }
      results.push({
        name: target.name,
        state: target.state,
        workspace: target.workspace,
        workspacePath: target.workspacePath,
        branch: mode === 'inherit' ? null : targetArg.branch,
        ...(detailed && typeof detailed === 'object' ? detailed : {}),
      });
    }
    return { space, targets: results };
  }

  async function handleSwarmAction(space, caller, action) {
    const callerMember = resolveCaller(backend, space, caller);
    if (action.action === 'status') {
      return buildStatusSnapshot(backend, space, now, {
        stallThresholdMs: effectiveLimits.stallThresholdMs,
      });
    }
    if (action.action === 'title') {
      if (!isOwner(callerMember)) {
        throw new BusError('OWNERSHIP_DENIED', {
          space,
          name: callerMember.name,
          reason: 'owner_only',
        });
      }
      assertSpaceOpen(backend, space);
      const title = validateTitle(action.title);
      return backend.spaces.setTitle(space, title);
    }
    if (action.action === 'add') {
      return peerActions.handleAdd(space, callerMember, action);
    }
    if (action.action === 'kill') {
      return peerActions.handleKill(space, callerMember, action);
    }
    if (action.action === 'model') {
      return peerActions.handleModel(space, callerMember, action);
    }
    if (action.action === 'channel') {
      return channelActions.handleChannel(space, callerMember, action);
    }
    if (action.action === 'task') {
      return taskActions.handleTask(space, callerMember, action);
    }
    if (action.action === 'inspect') {
      return handleInspect(space, callerMember, action);
    }
    throw new BusError('INVALID_ACTION', { action: action.action });
  }

  async function fetchPrimaryAgents({ refresh = false } = {}) {
    const runtime = peerRuntime;
    if (!runtime) return [];
    try {
      if (!refresh && typeof runtime.peekPrimaryAgents === 'function') {
        const cached = runtime.peekPrimaryAgents();
        if (Array.isArray(cached) && cached.length > 0) {
          if (typeof runtime.hasFreshPrimaryAgents === 'function') {
            if (runtime.hasFreshPrimaryAgents()) return cached;
          } else {
            const at = runtime.primaryAgentsAt;
            if (typeof at !== 'number' || Date.now() - at < AGENTS_CACHE_TTL_MS) return cached;
          }
        }
      }
      const list = runtime.listPrimaryAgents;
      if (typeof list !== 'function') return [];
      const agents = await list.call(runtime);
      return Array.isArray(agents) ? agents : [];
    } catch {
      return [];
    }
  }

  async function swarm(space, caller, input) {
    invalidateIfExternalChanges(space);
    try {
      const action = validateSwarmAction(input, effectiveLimits);
      if (action.action === 'models') {
        resolveCaller(backend, space, caller);
        const rawModels = await peerRuntime.listModels();
        const models = Array.isArray(rawModels) ? rawModels.map(enrichModelRow) : [];
        const primaryAgents = await fetchPrimaryAgents({ refresh: true });
        return { models, primaryAgents };
      }
      // add/kill/model/inspect/land perform external workspace/session/prompt/git I/O
      // outside the short DB mutation queue; their handlers enqueue only DB
      // mutations (inspect never mutates, land runs git+verify outside the queue).
      const outsideQueue = action.action === 'add'
        || action.action === 'kill'
        || action.action === 'model'
        || action.action === 'inspect'
        || (action.action === 'task' && action.task_op === 'land');
      const result = outsideQueue
        ? await handleSwarmAction(space, caller, action)
        : await enqueue(space, async () => handleSwarmAction(space, caller, action));
      return result;
    } catch (err) {
      throw addActionableHint(err, 'swarm');
    }
  }

  async function taskAction(space, caller, input) {
    const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    return swarm(space, caller, { ...body, action: 'task' });
  }

  const tasksFacade = {};
  for (const op of TASK_OPS) {
    tasksFacade[op] = (space, caller, task) => taskAction(space, caller, { task_op: op, task });
  }

  async function postMessage(space, caller, input) {
    invalidateIfExternalChanges(space);
    try {
      return await messages.postMessage(space, caller, input);
    } catch (err) {
      throw addActionableHint(err, 'post_message');
    }
  }

  async function readBoard(space, caller, input) {
    invalidateIfExternalChanges(space);
    try {
      return await messages.readBoard(space, caller, input);
    } catch (err) {
      throw addActionableHint(err, 'read_board');
    }
  }

  async function swarmWait(space, caller, input) {
    invalidateIfExternalChanges(space);
    try {
      return await messages.swarmWait(space, caller, input);
    } catch (err) {
      throw addActionableHint(err, 'swarm_wait');
    }
  }

  async function ensureProjectSpace(opts = {}) {
    const targetRoot = opts && opts.rootDir !== undefined && opts.rootDir !== null
      ? opts.rootDir
      : root;
    if (typeof targetRoot !== 'string' || targetRoot.trim().length === 0) {
      throw new BusError('INVALID_ACTION', { field: 'rootDir' });
    }
    const sessionID = typeof opts?.sessionID === 'string' && opts.sessionID.length > 0
      ? opts.sessionID
      : null;
    const result = await enqueue(`project:${targetRoot}`, async () =>
      ensureProjectSpaceRecord(backend, {
        rootDir: targetRoot,
        title: opts?.title,
        sessionID,
        clock: now,
      }));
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
    if (sessionID) {
      try {
        wakeEngine.resolveSession(sessionID);
      } catch {
        // Cache warm-up is best effort.
      }
    }
    try {
      sessionHooks?.onMemberAdded?.(
        result.space && typeof result.space === 'object' ? result.space.id : result.space,
        result.member,
      );
    } catch {
      // Activation callbacks are best effort.
    }
    return {
      space: result.space,
      member: result.member,
      created: result.created,
    };
  }

  async function listSpaces() {
    const spaces = backend.spaces.list();
    const out = [];
    for (const record of spaces) {
      let livePeers = 0;
      try {
        livePeers = backend.roster(record.id).countLivePeers();
      } catch {
        livePeers = 0;
      }
      let taskSummary = null;
      try {
        if (typeof backend.tasks === 'function') {
          taskSummary = backend.tasks(record.id).summary();
        }
      } catch {
        taskSummary = null;
      }
      out.push({
        id: record.id,
        title: record.title ?? null,
        state: record.state,
        createdAt: record.createdAt,
        closedAt: record.closedAt ?? null,
        livePeers,
        taskSummary,
      });
    }
    return out;
  }

  async function inspectWorkspace(space, caller, name) {
    invalidateIfExternalChanges(space);
    const callerMember = resolveCaller(backend, space, caller);
    const targetName = name ?? callerMember.name;
    return handleInspect(space, callerMember, { action: 'inspect', name: targetName });
  }

  async function getStatusSnapshot(space) {
    invalidateIfExternalChanges(space);
    return buildStatusSnapshot(backend, space, now, {
      stallThresholdMs: effectiveLimits.stallThresholdMs,
    });
  }

  return {
    resolveSession: (sessionID) => wakeEngine.resolveSession(sessionID),
    ensureCoordinator: lifecycle.ensureCoordinator,
    ensureProjectSpace,
    reconcileBoot: lifecycle.reconcileBoot,
    markSessionStopped: lifecycle.markSessionStopped,
    recoverWakeFailure: lifecycle.recoverWakeFailure,
    closeSpace: lifecycle.closeSpace,
    isSpaceOpen: (space) => isSpaceOpen(backend, space),
    listSpaces,
    inspectWorkspace,
    getStatusSnapshot,
    swarm,
    taskAction,
    tasks: tasksFacade,
    postMessage,
    readBoard,
    swarmWait,
  };
}
