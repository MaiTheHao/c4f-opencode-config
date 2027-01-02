import { StoreError } from '../../contract/domain-errors.js';
import {
  ACTOR_TYPE,
  TASK_PRIORITY,
  TASK_PRIORITIES,
  TASK_STATE,
  TASK_STATES,
} from '../../contract/constants.js';

const TASK_COLS = `space, id, number, title, description, status, priority,
  labels_json, acceptance_criteria, depends_on_json, owner, created_by,
  accepted_by, accepted_at, claimed_at, completed_at, branch, commit_sha,
  result_json, version, source, external_ref, attempt_count, last_error,
  blocked_reason, metadata_json, created_at, updated_at`;

const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 16000;
const MAX_RESULT_BYTES = 32768;
const DEFAULT_MAX_TASKS_PER_SPACE = 500;
const SOURCES = new Set(['local', 'github']);
const ACTOR_TYPES = new Set(Object.values(ACTOR_TYPE));
const ALLOWED_INITIAL_STATUSES = new Set([
  undefined,
  TASK_STATE.DRAFT,
  TASK_STATE.READY,
  TASK_STATE.PENDING,
]);

function parseJson(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseJsonArray(value) {
  const parsed = parseJson(value);
  return Array.isArray(parsed) ? parsed : [];
}

function parseMetadata(value) {
  const parsed = parseJson(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return parsed;
}

function taskRow(row) {
  if (!row) return null;
  return {
    space: row.space,
    id: row.id,
    number: Number(row.number),
    title: row.title,
    description: row.description ?? '',
    status: row.status,
    priority: row.priority,
    labels: parseJsonArray(row.labels_json),
    acceptanceCriteria: row.acceptance_criteria ?? '',
    dependsOn: parseJsonArray(row.depends_on_json),
    owner: row.owner ?? null,
    createdBy: row.created_by ?? null,
    acceptedBy: row.accepted_by ?? null,
    acceptedAt: row.accepted_at === null || row.accepted_at === undefined
      ? null
      : Number(row.accepted_at),
    claimedAt: row.claimed_at === null || row.claimed_at === undefined
      ? null
      : Number(row.claimed_at),
    completedAt: row.completed_at === null || row.completed_at === undefined
      ? null
      : Number(row.completed_at),
    branch: row.branch ?? null,
    commitSha: row.commit_sha ?? null,
    result: parseJson(row.result_json),
    version: Number(row.version) || 1,
    source: row.source ?? 'local',
    externalRef: row.external_ref ?? null,
    attemptCount: Number(row.attempt_count) || 0,
    lastError: row.last_error ?? null,
    blockedReason: row.blocked_reason ?? null,
    metadata: parseMetadata(row.metadata_json),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function eventRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    taskId: row.task_id,
    eventType: row.event_type,
    actor: row.actor ?? null,
    actorType: row.actor_type ?? ACTOR_TYPE.PEER,
    payload: parseJson(row.payload_json),
    createdAt: Number(row.created_at) || 0,
  };
}

function validateTitle(title) {
  if (typeof title !== 'string' || title.trim().length === 0 || title.length > MAX_TITLE_CHARS) {
    throw new StoreError('INVALID_TASK', { field: 'title' });
  }
  return title;
}

function validateStringField(value, field, maxChars) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new StoreError('INVALID_TASK', { field });
  }
  if (maxChars !== undefined && value.length > maxChars) {
    throw new StoreError('INVALID_TASK', { field, maxChars });
  }
  return value;
}

function validateStringArray(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new StoreError('INVALID_TASK', { field });
  }
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new StoreError('INVALID_TASK', { field });
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function validateTaskId(id) {
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    throw new StoreError('INVALID_TASK', { field: 'id', id });
  }
  return id;
}

function validateSource(value) {
  if (value === undefined || value === null) return 'local';
  if (typeof value !== 'string' || !SOURCES.has(value)) {
    throw new StoreError('INVALID_TASK', { field: 'source', source: value });
  }
  return value;
}

function validateExternalRef(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new StoreError('INVALID_TASK', { field: 'externalRef' });
  }
  return value;
}

function validateMetadataJson(value) {
  if (value === undefined || value === null) return '{}';
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new StoreError('INVALID_TASK', { field: 'metadata' });
  }
  try {
    return JSON.stringify(value);
  } catch {
    throw new StoreError('INVALID_TASK', { field: 'metadata' });
  }
}

function validateActorType(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !ACTOR_TYPES.has(value)) {
    throw new StoreError('INVALID_TASK', { field: 'actorType', actorType: value });
  }
  return value;
}

function serializeResult(value) {
  if (value === undefined || value === null) return null;
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new StoreError('INVALID_TASK', { field: 'result' });
  }
  if (json !== undefined && Buffer.byteLength(json, 'utf8') > MAX_RESULT_BYTES) {
    throw new StoreError('INVALID_TASK', {
      field: 'result',
      maxResultBytes: MAX_RESULT_BYTES,
    });
  }
  return json;
}

function errorMessage(error) {
  if (error === null || error === undefined) return null;
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string') return error.message;
  return String(error);
}

function reasonText(reason) {
  if (reason === undefined || reason === null) return '';
  return typeof reason === 'string' ? reason : String(reason);
}

export class SqliteTaskStore {
  constructor(ctx, space) {
    this.ctx = ctx;
    this.space = space;
  }

  now(value) {
    if (value !== undefined && value !== null && Number.isFinite(Number(value))) {
      return Number(value);
    }
    return this.ctx.clock();
  }

  loadRow(id) {
    const ctx = this.ctx;
    return ctx.stmt(`SELECT ${TASK_COLS} FROM tasks WHERE space = ? AND id = ?`)
      .get(this.space, id);
  }

  taskDeps(taskId) {
    const ctx = this.ctx;
    return ctx
      .stmt(
        `SELECT depends_on_id FROM task_deps
          WHERE space = ? AND task_id = ?
          ORDER BY rowid ASC`,
      )
      .all(this.space, taskId)
      .map((row) => row.depends_on_id);
  }

  dependencyEdges() {
    const ctx = this.ctx;
    const rows = ctx
      .stmt('SELECT task_id, depends_on_id FROM task_deps WHERE space = ? ORDER BY rowid ASC')
      .all(this.space);
    const edges = new Map();
    for (const row of rows) {
      let list = edges.get(row.task_id);
      if (!list) {
        list = [];
        edges.set(row.task_id, list);
      }
      list.push(row.depends_on_id);
    }
    return edges;
  }

  dependenciesCompleted(dependsOn) {
    if (!Array.isArray(dependsOn) || dependsOn.length === 0) return true;
    const ctx = this.ctx;
    const stmt = ctx.stmt('SELECT status FROM tasks WHERE space = ? AND id = ?');
    for (const depId of dependsOn) {
      const row = stmt.get(this.space, depId);
      if (!row || row.status !== TASK_STATE.COMPLETED) return false;
    }
    return true;
  }

  blockingDependency(dependsOn) {
    const ctx = this.ctx;
    const stmt = ctx.stmt('SELECT id, status FROM tasks WHERE space = ? AND id = ?');
    for (const depId of dependsOn) {
      const row = stmt.get(this.space, depId);
      if (!row) return null;
      if (row.status === TASK_STATE.FAILED || row.status === TASK_STATE.CANCELLED) {
        return { id: row.id, status: row.status };
      }
    }
    return null;
  }

  blockedReasonFor(dependsOn) {
    const blocker = this.blockingDependency(dependsOn);
    if (!blocker) return null;
    return `upstream_${blocker.status}:${blocker.id}`;
  }

  logEvent(taskId, eventType, actor, payload, now, actorType = ACTOR_TYPE.PEER) {
    const ctx = this.ctx;
    const payloadJson = payload === undefined || payload === null
      ? null
      : JSON.stringify(payload);
    ctx
      .stmt(
        `INSERT INTO task_events(
           space, task_id, event_type, actor, actor_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.space,
        taskId,
        eventType,
        actor ?? null,
        actorType ?? ACTOR_TYPE.PEER,
        payloadJson,
        now,
      );
  }

  selectTask(id) {
    return taskRow(this.loadRow(id));
  }

  create(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new StoreError('INVALID_TASK', { field: 'input' });
    }
    const ctx = this.ctx;
    const space = this.space;
    const title = validateTitle(input.title);
    const description = validateStringField(
      input.description,
      'description',
      MAX_DESCRIPTION_CHARS,
    );
    const acceptanceCriteria = validateStringField(input.acceptanceCriteria, 'acceptanceCriteria');
    const labels = validateStringArray(input.labels, 'labels');
    const dependsOn = validateStringArray(input.dependsOn, 'dependsOn');
    const priority = input.priority === undefined ? TASK_PRIORITY.NORMAL : input.priority;
    if (!TASK_PRIORITIES.has(priority)) {
      throw new StoreError('INVALID_TASK', { field: 'priority', priority });
    }
    if (!ALLOWED_INITIAL_STATUSES.has(input.status)) {
      throw new StoreError('INVALID_TASK', { field: 'status', status: input.status });
    }
    const source = validateSource(input.source);
    const externalRef = validateExternalRef(input.externalRef);
    const metadataJson = validateMetadataJson(input.metadata);
    const actorType = validateActorType(input.actorType, ACTOR_TYPE.OWNER);
    let explicitId;
    if (input.id !== undefined && input.id !== null && input.id !== '') {
      explicitId = validateTaskId(input.id);
    }
    const createdBy = input.createdBy === undefined ? null : input.createdBy;
    const now = this.now(input.now);

    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const configuredMax = ctx.limits.maxTasksPerSpace;
      const maxTasks = configuredMax !== undefined && configuredMax !== null
        && Number.isFinite(Number(configuredMax))
        ? Number(configuredMax)
        : DEFAULT_MAX_TASKS_PER_SPACE;
      const totalRow = ctx.stmt('SELECT COUNT(*) AS n FROM tasks WHERE space = ?').get(space);
      if ((Number(totalRow.n) || 0) >= maxTasks) {
        throw new StoreError('SPACE_FULL', {
          limit: 'tasks',
          maxTasksPerSpace: maxTasks,
        });
      }

      const number = ctx.spaceStore.allocateTaskNumber(space);
      const id = explicitId ?? `T-${number}`;

      const statusRows = ctx
        .stmt('SELECT id, status FROM tasks WHERE space = ?')
        .all(space);
      const statusById = new Map(statusRows.map((row) => [row.id, row.status]));
      if (statusById.has(id)) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'duplicate_id',
          message: `task ${id} already exists`,
        });
      }

      for (const depId of dependsOn) {
        if (depId === id) {
          throw new StoreError('INVALID_TASK', {
            field: 'dependsOn',
            dep: depId,
            reason: 'self_dependency',
          });
        }
        if (!statusById.has(depId)) {
          throw new StoreError('INVALID_TASK', {
            field: 'dependsOn',
            dep: depId,
            reason: 'unknown_dependency',
          });
        }
      }

      // Detect dependency cycles using the normalized task_deps graph.
      const edges = this.dependencyEdges();
      edges.set(id, dependsOn);
      const reaches = (start, target) => {
        const stack = [start];
        const seen = new Set();
        while (stack.length > 0) {
          const current = stack.pop();
          if (current === target) return true;
          if (seen.has(current)) continue;
          seen.add(current);
          const nextList = edges.get(current) ?? [];
          for (const next of nextList) stack.push(next);
        }
        return false;
      };
      for (const depId of dependsOn) {
        if (reaches(depId, id)) {
          throw new StoreError('INVALID_TASK', {
            field: 'dependsOn',
            dep: depId,
            reason: 'dependency_cycle',
          });
        }
      }

      const blocker = this.blockingDependency(dependsOn);
      const blockedReason = blocker
        ? `upstream_${blocker.status}:${blocker.id}`
        : null;

      const isDraft = input.status === TASK_STATE.DRAFT || input.accept === false;
      let status;
      let acceptedBy = null;
      let acceptedAt = null;
      if (isDraft) {
        status = TASK_STATE.DRAFT;
      } else if (input.status === TASK_STATE.PENDING) {
        status = TASK_STATE.PENDING;
      } else {
        status = this.dependenciesCompleted(dependsOn)
          ? TASK_STATE.READY
          : TASK_STATE.PENDING;
        acceptedBy = input.acceptedBy ?? createdBy ?? null;
        acceptedAt = now;
      }

      ctx
        .stmt(
          `INSERT INTO tasks(
             space, id, number, title, description, status, priority,
             labels_json, acceptance_criteria, depends_on_json, owner, created_by,
             accepted_by, accepted_at, claimed_at, completed_at, branch, commit_sha,
             result_json, version, source, external_ref, attempt_count, last_error,
             blocked_reason, metadata_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, NULL,
                   NULL, 1, ?, ?, 0, NULL, ?, ?, ?, ?)`,
        )
        .run(
          space,
          id,
          number,
          title,
          description,
          status,
          priority,
          JSON.stringify(labels),
          acceptanceCriteria,
          JSON.stringify(dependsOn),
          createdBy,
          acceptedBy,
          acceptedAt,
          source,
          externalRef,
          blockedReason,
          metadataJson,
          now,
          now,
        );

      const insertDep = ctx.stmt(
        `INSERT INTO task_deps(space, task_id, depends_on_id)
         VALUES (?, ?, ?)`,
      );
      for (const depId of dependsOn) {
        insertDep.run(space, id, depId);
      }

      this.logEvent(id, 'created', createdBy, {
        number,
        status,
        priority,
        labels,
        dependsOn,
        source,
        externalRef,
        blockedReason,
      }, now, actorType);

      return this.selectTask(id);
    });
  }

  accept(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const actor = options.actor ?? null;
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.OWNER);
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = this.loadRow(id);
      if (!existing) throw new StoreError('NOT_FOUND', { space, taskId: id });
      const task = taskRow(existing);
      if (task.status !== TASK_STATE.DRAFT) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_draft',
          status: task.status,
        });
      }
      const dependsOn = this.taskDeps(id);
      const blockedReason = this.blockedReasonFor(dependsOn);
      const nextStatus = !blockedReason && this.dependenciesCompleted(dependsOn)
        ? TASK_STATE.READY
        : TASK_STATE.PENDING;
      ctx
        .stmt(
          `UPDATE tasks SET status = ?, accepted_by = ?, accepted_at = ?,
             blocked_reason = ?, version = version + 1, updated_at = ?
           WHERE space = ? AND id = ?`,
        )
        .run(nextStatus, actor, now, blockedReason, now, space, id);
      this.logEvent(id, 'accepted', actor, {
        status: nextStatus,
        blockedReason,
      }, now, actorType);
      return this.selectTask(id);
    });
  }

  claim(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const member = options.member;
    if (typeof member !== 'string' || member.length === 0) {
      throw new StoreError('INVALID_TASK', { field: 'member' });
    }
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.PEER);
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const result = ctx
        .stmt(
          `UPDATE tasks SET status = ?, owner = ?, claimed_at = ?,
             attempt_count = attempt_count + 1, version = version + 1, updated_at = ?
           WHERE space = ? AND id = ? AND status = ? AND owner IS NULL`,
        )
        .run(
          TASK_STATE.IN_PROGRESS,
          member,
          now,
          now,
          space,
          id,
          TASK_STATE.READY,
        );
      if (Number(result.changes) !== 1) {
        const row = this.loadRow(id);
        if (!row) {
          throw new StoreError('TASK_CONFLICT', {
            space,
            taskId: id,
            reason: 'not_found',
            message: `task ${id} does not exist`,
          });
        }
        const task = taskRow(row);
        if (task.owner !== null || task.status === TASK_STATE.IN_PROGRESS) {
          throw new StoreError('TASK_CONFLICT', {
            space,
            taskId: id,
            reason: 'already_claimed',
            owner: task.owner,
            status: task.status,
          });
        }
        if (task.status === TASK_STATE.PENDING) {
          const dependsOn = this.taskDeps(id);
          const reason = this.dependenciesCompleted(dependsOn)
            ? 'not_ready'
            : 'blocked_by_dependencies';
          throw new StoreError('TASK_CONFLICT', {
            space,
            taskId: id,
            reason,
            status: task.status,
            dependsOn,
          });
        }
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_ready',
          status: task.status,
        });
      }
      this.logEvent(id, 'claimed', member, {
        owner: member,
        attempt: Number(this.loadRow(id)?.attempt_count) || 0,
      }, now, actorType);
      return this.selectTask(id);
    });
  }

  complete(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const actor = options.actor ?? null;
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.PEER);
    const isOwner = options.isOwner === true;
    const status = options.status === undefined ? TASK_STATE.COMPLETED : options.status;
    if (status !== TASK_STATE.COMPLETED && status !== TASK_STATE.REVIEW) {
      throw new StoreError('INVALID_TASK', { field: 'status', status });
    }
    const branch = options.branch === undefined ? null : options.branch;
    const commitSha = options.commitSha === undefined ? null : options.commitSha;
    const resultValue = options.result === undefined ? null : options.result;
    const resultJson = serializeResult(resultValue);
    const expectedVersion = options.expectedVersion;
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = this.loadRow(id);
      if (!existing) throw new StoreError('NOT_FOUND', { space, taskId: id });
      const task = taskRow(existing);
      if (task.status !== TASK_STATE.IN_PROGRESS) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_in_progress',
          status: task.status,
        });
      }
      const authorized = isOwner
        || (typeof actor === 'string' && actor.length > 0 && task.owner === actor);
      if (!authorized) {
        throw new StoreError('OWNERSHIP_DENIED', {
          space,
          taskId: id,
          actor,
          owner: task.owner,
        });
      }
      if (expectedVersion !== undefined && task.version !== expectedVersion) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'version_mismatch',
          expectedVersion,
          version: task.version,
        });
      }
      const completedAt = status === TASK_STATE.COMPLETED ? now : (task.completedAt ?? null);
      const result = ctx
        .stmt(
          `UPDATE tasks SET status = ?, result_json = ?, branch = ?, commit_sha = ?,
             completed_at = ?, version = version + 1, updated_at = ?
           WHERE space = ? AND id = ? AND status = ?`,
        )
        .run(
          status,
          resultJson,
          branch,
          commitSha,
          completedAt,
          now,
          space,
          id,
          TASK_STATE.IN_PROGRESS,
        );
      if (Number(result.changes) !== 1) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_in_progress',
        });
      }
      const updated = this.selectTask(id);

      if (status === TASK_STATE.COMPLETED) {
        this.logEvent(id, 'completed', actor, { branch, commitSha }, now, actorType);
        const unblocked = this.unblockDependents(id, now);
        return { task: updated, unblocked };
      }
      this.logEvent(id, 'review', actor, { branch, commitSha }, now, actorType);
      return { task: updated, unblocked: [] };
    });
  }

  approve(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const actor = options.actor ?? null;
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.OWNER);
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = this.loadRow(id);
      if (!existing) throw new StoreError('NOT_FOUND', { space, taskId: id });
      const task = taskRow(existing);
      if (task.status !== TASK_STATE.REVIEW) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_in_review',
          status: task.status,
        });
      }
      let resultJson = existing.result_json ?? null;
      if (options.result !== undefined) {
        resultJson = serializeResult(options.result);
      }
      const commitSha = options.commitSha === undefined
        ? (existing.commit_sha ?? null)
        : options.commitSha;
      ctx
        .stmt(
          `UPDATE tasks SET status = ?, result_json = ?, commit_sha = ?,
             completed_at = ?, version = version + 1, updated_at = ?
           WHERE space = ? AND id = ?`,
        )
        .run(TASK_STATE.COMPLETED, resultJson, commitSha, now, now, space, id);
      this.logEvent(id, 'approved', actor, {
        commitSha,
        hasResult: resultJson !== null,
      }, now, actorType);
      const unblocked = this.unblockDependents(id, now);
      return { task: this.selectTask(id), unblocked };
    });
  }

  reject(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const actor = options.actor ?? null;
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.OWNER);
    const reopenTo = options.reopenTo === undefined ? TASK_STATE.READY : options.reopenTo;
    if (reopenTo !== TASK_STATE.READY && reopenTo !== TASK_STATE.IN_PROGRESS) {
      throw new StoreError('INVALID_TASK', { field: 'reopenTo', reopenTo });
    }
    const reason = reasonText(options.reason);
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = this.loadRow(id);
      if (!existing) throw new StoreError('NOT_FOUND', { space, taskId: id });
      const task = taskRow(existing);
      if (task.status !== TASK_STATE.REVIEW) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_in_review',
          status: task.status,
        });
      }
      const keepOwner = reopenTo === TASK_STATE.IN_PROGRESS && task.owner !== null;
      const nextStatus = keepOwner ? TASK_STATE.IN_PROGRESS : TASK_STATE.READY;
      if (keepOwner) {
        ctx
          .stmt(
            `UPDATE tasks SET status = ?, last_error = ?,
               version = version + 1, updated_at = ?
             WHERE space = ? AND id = ?`,
          )
          .run(nextStatus, reason, now, space, id);
      } else {
        ctx
          .stmt(
            `UPDATE tasks SET status = ?, owner = NULL, claimed_at = NULL,
               last_error = ?, version = version + 1, updated_at = ?
             WHERE space = ? AND id = ?`,
          )
          .run(nextStatus, reason, now, space, id);
      }
      this.logEvent(id, 'rejected', actor, {
        reason,
        status: nextStatus,
        reopenTo,
      }, now, actorType);
      return this.selectTask(id);
    });
  }

  unblockDependents(completedTaskId, now, actorType = ACTOR_TYPE.SYSTEM) {
    const ctx = this.ctx;
    const space = this.space;
    const dependentIds = ctx
      .stmt(
        `SELECT task_id FROM task_deps
          WHERE space = ? AND depends_on_id = ?
          ORDER BY task_id ASC`,
      )
      .all(space, completedTaskId)
      .map((row) => row.task_id);
    const unblocked = [];
    for (const taskId of dependentIds) {
      const row = this.loadRow(taskId);
      if (!row) continue;
      if (row.status !== TASK_STATE.PENDING) continue;
      const dependsOn = this.taskDeps(taskId);
      if (!this.dependenciesCompleted(dependsOn)) continue;
      ctx
        .stmt(
          `UPDATE tasks SET status = ?, blocked_reason = NULL,
             version = version + 1, updated_at = ?
           WHERE space = ? AND id = ? AND status = ?`,
        )
        .run(TASK_STATE.READY, now, space, taskId, TASK_STATE.PENDING);
      this.logEvent(taskId, 'unblocked', null, {
        unblockedBy: completedTaskId,
        status: TASK_STATE.READY,
      }, now, actorType);
      unblocked.push(this.selectTask(taskId));
    }
    return unblocked;
  }

  blockDownstream(upstreamTaskId, reason, now) {
    const ctx = this.ctx;
    const space = this.space;
    const dependentIds = ctx
      .stmt(
        `SELECT task_id FROM task_deps
          WHERE space = ? AND depends_on_id = ?
          ORDER BY task_id ASC`,
      )
      .all(space, upstreamTaskId)
      .map((row) => row.task_id);
    const blocked = [];
    for (const taskId of dependentIds) {
      const row = this.loadRow(taskId);
      if (!row) continue;
      if (row.status !== TASK_STATE.PENDING) continue;
      ctx
        .stmt(
          `UPDATE tasks SET blocked_reason = ?, updated_at = ?
           WHERE space = ? AND id = ? AND status = ?`,
        )
        .run(reason, now, space, taskId, TASK_STATE.PENDING);
      blocked.push(taskId);
    }
    return blocked;
  }

  fail(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const actor = options.actor ?? null;
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.PEER);
    const isOwner = options.isOwner === true;
    const reopen = options.reopen === true;
    const message = errorMessage(options.error);
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = this.loadRow(id);
      if (!existing) throw new StoreError('NOT_FOUND', { space, taskId: id });
      const task = taskRow(existing);
      const inProgress = task.status === TASK_STATE.IN_PROGRESS;
      const inReview = task.status === TASK_STATE.REVIEW;
      if (!inProgress && !inReview) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_in_progress',
          status: task.status,
        });
      }
      if (inReview && !isOwner) {
        throw new StoreError('OWNERSHIP_DENIED', {
          space,
          taskId: id,
          actor,
          owner: task.owner,
          status: task.status,
        });
      }
      const authorized = isOwner
        || (typeof actor === 'string' && actor.length > 0 && task.owner === actor);
      if (!authorized) {
        throw new StoreError('OWNERSHIP_DENIED', {
          space,
          taskId: id,
          actor,
          owner: task.owner,
        });
      }
      const nextStatus = reopen ? TASK_STATE.READY : TASK_STATE.FAILED;
      if (reopen) {
        ctx
          .stmt(
            `UPDATE tasks SET status = ?, owner = NULL, claimed_at = NULL,
               completed_at = NULL, last_error = ?, version = version + 1, updated_at = ?
             WHERE space = ? AND id = ?`,
          )
          .run(nextStatus, message, now, space, id);
      } else {
        ctx
          .stmt(
            `UPDATE tasks SET status = ?, last_error = ?,
               version = version + 1, updated_at = ?
             WHERE space = ? AND id = ?`,
          )
          .run(nextStatus, message, now, space, id);
      }
      this.logEvent(id, 'failed', actor, {
        error: message,
        reopen,
        status: nextStatus,
      }, now, actorType);
      const blocked = reopen
        ? []
        : this.blockDownstream(id, `upstream_failed:${id}`, now);
      return { task: this.selectTask(id), blocked };
    });
  }

  release(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const actor = options.actor ?? null;
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.PEER);
    const isOwner = options.isOwner === true;
    const reason = reasonText(options.reason);
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = this.loadRow(id);
      if (!existing) throw new StoreError('NOT_FOUND', { space, taskId: id });
      const task = taskRow(existing);
      if (task.status !== TASK_STATE.IN_PROGRESS) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: 'not_in_progress',
          status: task.status,
        });
      }
      const authorized = isOwner
        || (typeof actor === 'string' && actor.length > 0 && task.owner === actor);
      if (!authorized) {
        throw new StoreError('OWNERSHIP_DENIED', {
          space,
          taskId: id,
          actor,
          owner: task.owner,
        });
      }
      ctx
        .stmt(
          `UPDATE tasks SET status = ?, owner = NULL, claimed_at = NULL,
             version = version + 1, updated_at = ?
           WHERE space = ? AND id = ?`,
        )
        .run(TASK_STATE.READY, now, space, id);
      this.logEvent(id, 'released', actor, {
        reason,
        previousOwner: task.owner,
      }, now, actorType);
      return this.selectTask(id);
    });
  }

  releaseByOwner(memberName, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const actor = options.actor ?? memberName ?? null;
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.OWNER);
    const reason = options.reason ?? 'peer_killed';
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const rows = ctx
        .stmt(
          `SELECT id FROM tasks
            WHERE space = ? AND owner = ? AND status = ?
            ORDER BY number ASC`,
        )
        .all(space, memberName, TASK_STATE.IN_PROGRESS);
      const ids = rows.map((row) => row.id);
      if (ids.length === 0) return [];
      ctx
        .stmt(
          `UPDATE tasks SET status = ?, owner = NULL, claimed_at = NULL,
             version = version + 1, updated_at = ?
           WHERE space = ? AND owner = ? AND status = ?`,
        )
        .run(TASK_STATE.READY, now, space, memberName, TASK_STATE.IN_PROGRESS);
      for (const id of ids) {
        this.logEvent(id, 'released', actor, {
          reason,
          previousOwner: memberName,
        }, now, actorType);
      }
      return ids;
    });
  }

  cancel(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const actor = options.actor ?? null;
    const actorType = validateActorType(options.actorType, ACTOR_TYPE.OWNER);
    const reason = reasonText(options.reason);
    const now = this.now(options.now);
    return ctx.transaction(() => {
      ctx.requireOpenSpace(space);
      const existing = this.loadRow(id);
      if (!existing) throw new StoreError('NOT_FOUND', { space, taskId: id });
      const task = taskRow(existing);
      if (task.status === TASK_STATE.COMPLETED || task.status === TASK_STATE.CANCELLED) {
        throw new StoreError('TASK_CONFLICT', {
          space,
          taskId: id,
          reason: task.status === TASK_STATE.COMPLETED
            ? 'already_completed'
            : 'already_cancelled',
          status: task.status,
        });
      }
      ctx
        .stmt(
          `UPDATE tasks SET status = ?, owner = NULL, claimed_at = NULL,
             last_error = ?, version = version + 1, updated_at = ?
           WHERE space = ? AND id = ?`,
        )
        .run(TASK_STATE.CANCELLED, reason, now, space, id);
      this.logEvent(id, 'cancelled', actor, {
        reason,
        previousStatus: task.status,
      }, now, actorType);
      const blocked = this.blockDownstream(id, `upstream_cancelled:${id}`, now);
      return { task: this.selectTask(id), blocked };
    });
  }

  get(id) {
    const ctx = this.ctx;
    return ctx.guard(() => this.selectTask(id));
  }

  list(options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const where = ['space = ?'];
    const params = [space];
    const { status, owner, label } = options ?? {};
    if (status !== undefined && status !== null) {
      const list = (Array.isArray(status) ? status : [status])
        .filter((value) => typeof value === 'string');
      if (list.length === 0) return [];
      where.push(`status IN (${list.map(() => '?').join(', ')})`);
      params.push(...list);
    }
    if (owner !== undefined && owner !== null) {
      where.push('owner = ?');
      params.push(owner);
    }
    const rawLimit = options?.limit === undefined ? 50 : Number(options.limit);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, 200)
      : 50;
    const includeDetails = options?.includeDetails === true;
    return ctx.guard(() => {
      let rows = ctx.db
        .prepare(
          `SELECT ${TASK_COLS} FROM tasks
            WHERE ${where.join(' AND ')}
            ORDER BY number ASC`,
        )
        .all(...params);
      if (typeof label === 'string' && label.length > 0) {
        rows = rows.filter((row) => parseJsonArray(row.labels_json).includes(label));
      }
      rows = rows.slice(0, limit);
      if (includeDetails) return rows.map(taskRow);
      return rows.map((row) => {
        const task = taskRow(row);
        const description = task.description.length > 240
          ? task.description.slice(0, 240)
          : task.description;
        const { result: _result, ...rest } = task;
        return {
          ...rest,
          description,
          hasResult: Boolean(row.result_json),
        };
      });
    });
  }

  events(id, options = {}) {
    const ctx = this.ctx;
    const space = this.space;
    const limit = Number.isInteger(Number(options.limit)) && Number(options.limit) > 0
      ? Number(options.limit)
      : 50;
    return ctx.guard(() => {
      const rows = ctx.db
        .prepare(
          `SELECT id, task_id, event_type, actor, actor_type, payload_json, created_at
             FROM task_events
            WHERE space = ? AND task_id = ?
            ORDER BY id DESC LIMIT ?`,
        )
        .all(space, id, limit);
      rows.reverse();
      return rows.map(eventRow);
    });
  }

  summary() {
    const ctx = this.ctx;
    return ctx.guard(() => {
      const summary = {
        total: 0,
        draft: 0,
        pending: 0,
        ready: 0,
        inProgress: 0,
        review: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
      };
      const rows = ctx
        .stmt(
          'SELECT status, COUNT(*) AS n FROM tasks WHERE space = ? GROUP BY status',
        )
        .all(this.space);
      for (const row of rows) {
        const count = Number(row.n) || 0;
        summary.total += count;
        if (row.status === TASK_STATE.IN_PROGRESS) summary.inProgress = count;
        else if (Object.hasOwn(summary, row.status)) summary[row.status] = count;
      }
      return summary;
    });
  }
}
