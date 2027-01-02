import { BusError } from './domain-errors.js';

export const LIMITS = Object.freeze({
  maxSpaces: 16,
  maxMessagesPerSpace: 100000,
  maxSpaceBytes: 268435456,
  maxAddBatch: 16,
  defaultReadLimit: 20,
  readBoardMaxBytes: 65536,
  readBoardMessageTextChars: 2000,
  maxTextChars: 65536,
  maxTitleChars: 200,
  maxDescriptionChars: 512,
  maxLivePeers: 0,
  rateLimitMax: 10,
  rateLimitWindowMs: 60000,
  sqliteBusyTimeoutMs: 1000,
  stallThresholdMs: 300000,
});

export const TASK_OPS = Object.freeze([
  'create',
  'accept',
  'list',
  'get',
  'claim',
  'complete',
  'approve',
  'reject',
  'fail',
  'release',
  'cancel',
  'land',
]);

const READ_BOARD_MAX_LIMIT = 500;
const SPACE_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MEMBER_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const CHANNEL_RE = /^[a-z][a-z0-9-]{0,23}$/;
const WORKSPACES = new Set(['inherit', 'share']);
const SWARM_ACTIONS = new Set([
  'status', 'models', 'title', 'add', 'kill', 'model', 'channel', 'task', 'inspect',
]);
const CHANNEL_OPS = new Set(['create', 'archive', 'subscribe', 'unsubscribe', 'list']);
const TASK_OP_SET = new Set(TASK_OPS);
const TASK_STRING_FIELDS = [
  'id', 'title', 'description', 'acceptance_criteria', 'acceptanceCriteria',
  'status', 'branch', 'commit_sha', 'commitSha', 'reason', 'owner', 'label',
  'source', 'external_ref', 'externalRef', 'reopen_to', 'reopenTo',
  'priority', 'error', 'base_head', 'baseHead',
];
const TASK_BOOL_FIELDS = [
  'accept', 'reopen', 'include_details', 'includeDetails',
];
const TASK_STRING_ARRAY_FIELDS = ['depends_on', 'dependsOn', 'labels'];
const TASK_INT_FIELDS = ['limit', 'expected_version', 'expectedVersion'];

function fail(code, details) {
  throw new BusError(code, details);
}

function requireField(input, field) {
  if (input[field] === undefined) fail('INVALID_ACTION', { field });
}

export function validateSpaceId(space) {
  if (typeof space !== 'string' || space.length > 64 || !SPACE_RE.test(space)) {
    fail('INVALID_SPACE', { space });
  }
  return space;
}

export function validateMemberName(name) {
  if (typeof name !== 'string' || !MEMBER_RE.test(name)
    || name === 'all' || name === 'coordinator' || name.startsWith('coordinator-')) {
    fail('INVALID_ID', { name });
  }
  return name;
}

function validateTargetName(name) {
  if (typeof name !== 'string' || !MEMBER_RE.test(name)
    || name === 'all' || name.startsWith('coordinator-')) {
    fail('INVALID_ID', { name });
  }
  return name;
}

export function validateChannelName(channel) {
  if (typeof channel !== 'string' || !CHANNEL_RE.test(channel)
    || channel === 'all' || channel === 'here') {
    fail('INVALID_CHANNEL', { channel });
  }
  return channel;
}

export function validateDescription(description) {
  if (description === undefined) return undefined;
  if (typeof description !== 'string' || description.length > LIMITS.maxDescriptionChars) {
    fail('INVALID_DESCRIPTION', {});
  }
  return description;
}

export function validateTitle(title) {
  if (typeof title !== 'string' || title.trim().length === 0 || title.length > LIMITS.maxTitleChars) {
    fail('INVALID_ACTION', { field: 'title' });
  }
  return title;
}

export function validateBoardPost(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_POST', {});
  const { text } = input;
  if (typeof text !== 'string' || text.trim().length === 0 || text.length > LIMITS.maxTextChars) {
    fail('INVALID_POST', {});
  }
  const channel = input.channel === undefined ? undefined : validateChannelName(input.channel);
  return { text, channel };
}

function validateBrief(brief) {
  if (typeof brief !== 'string' || brief.trim().length === 0 || brief.length > LIMITS.maxTextChars) {
    fail('INVALID_ACTION', { field: 'brief' });
  }
  return brief;
}

export function parseModelReferenceString(model) {
  if (typeof model !== 'string') {
    fail('INVALID_ACTION', {
      field: 'model',
      reason: 'model must be a non-empty string',
    });
  }
  const trimmed = model.trim();
  if (trimmed.length === 0) {
    fail('INVALID_ACTION', {
      field: 'model',
      reason: 'model must be a non-empty string',
    });
  }
  const parts = trimmed.split('#');
  if (parts.length > 2) {
    fail('INVALID_ACTION', {
      field: 'model',
      reason: 'model reference may contain at most one #variant suffix',
    });
  }
  const base = parts[0].trim();
  if (base.length === 0) {
    fail('INVALID_ACTION', {
      field: 'model',
      reason: 'model must be a non-empty string',
    });
  }
  if (parts.length === 2) {
    const variant = parts[1].trim();
    if (variant.length === 0) {
      fail('INVALID_ACTION', {
        field: 'model',
        reason: 'model variant must be a non-empty string',
      });
    }
    return { base, variant, model: `${base}#${variant}` };
  }
  return { base, variant: undefined, model: base };
}

function validateExplicitVariant(input) {
  if (input.variant === undefined) return undefined;
  if (typeof input.variant !== 'string' || input.variant.trim().length === 0) {
    fail('INVALID_ACTION', {
      field: 'variant',
      reason: 'variant must be a non-empty string',
    });
  }
  const variant = input.variant.trim();
  if (variant.includes('#')) {
    fail('INVALID_ACTION', {
      field: 'variant',
      reason: 'variant must not contain #',
    });
  }
  return variant;
}

function resolveModelSelection(input, { requireModel }) {
  let parsedBase;
  let embeddedVariant;
  let modelProvided = false;
  if (input.model !== undefined && input.model !== '') {
    const parsed = parseModelReferenceString(input.model);
    parsedBase = parsed.base;
    embeddedVariant = parsed.variant;
    modelProvided = true;
  } else if (requireModel) {
    parseModelReferenceString(input.model);
  }
  const explicitVariant = validateExplicitVariant(input);
  if (explicitVariant !== undefined && !modelProvided) {
    fail('INVALID_ACTION', {
      field: 'model',
      reason: 'variant requires a model',
    });
  }
  let variant = embeddedVariant;
  if (explicitVariant !== undefined) {
    if (variant !== undefined && variant !== explicitVariant) {
      fail('INVALID_ACTION', {
        field: 'variant',
        reason: 'variant conflicts with model #variant suffix',
      });
    }
    variant = explicitVariant;
  }
  if (!modelProvided) return { model: undefined, variant: undefined };
  const model = variant !== undefined ? `${parsedBase}#${variant}` : parsedBase;
  return { model, variant };
}

export function validateAgentName(agent) {
  if (typeof agent !== 'string') fail('INVALID_ACTION', { field: 'agent' });
  const trimmed = agent.trim();
  if (
    trimmed.length === 0
    || trimmed.length > 128
    || /\s/.test(trimmed)
  ) {
    fail('INVALID_ACTION', { field: 'agent' });
  }
  return trimmed;
}

function validateAddAction(input, options = {}) {
  requireField(input, 'name');
  const name = validateMemberName(input.name);
  requireField(input, 'brief');
  const brief = validateBrief(input.brief);

  let n;
  if (input.n !== undefined) {
    if (!Number.isInteger(input.n) || input.n < 1) fail('INVALID_ACTION', { field: 'n' });
    n = input.n;
  }

  let tasks;
  if (input.tasks !== undefined) {
    if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
      fail('INVALID_ACTION', { field: 'tasks' });
    }
  }
  const maxAddBatch = options?.maxAddBatch ?? LIMITS.maxAddBatch;
  const requestedCount = input.tasks !== undefined ? input.tasks.length : (n ?? 1);
  if (requestedCount > maxAddBatch) {
    fail('INVALID_ACTION', {
      field: input.tasks !== undefined ? 'tasks' : 'n',
      maxAddBatch,
    });
  }
  if (input.tasks !== undefined) {
    tasks = input.tasks.map((task, index) => {
      if (typeof task !== 'string' || task.trim().length === 0 || task.length > LIMITS.maxTextChars) {
        fail('INVALID_ACTION', { field: 'tasks', index });
      }
      return task;
    });
  }

  const modelSelection = resolveModelSelection(input, { requireModel: false });
  const model = modelSelection.model;
  const variant = modelSelection.variant;

  let agent;
  if (input.agent !== undefined && input.agent !== '') agent = validateAgentName(input.agent);

  const workspace = input.workspace === undefined ? 'inherit' : input.workspace;
  if (typeof workspace !== 'string' || !WORKSPACES.has(workspace)) {
    fail('INVALID_ACTION', { field: 'workspace', workspace });
  }

  let channels;
  if (input.channels !== undefined) {
    if (!Array.isArray(input.channels)) fail('INVALID_ACTION', { field: 'channels' });
    channels = input.channels.map((channel) => validateChannelName(channel));
  }

  const out = { action: 'add', name, brief, workspace };
  if (n !== undefined) out.n = n;
  if (tasks !== undefined) out.tasks = tasks;
  if (model !== undefined) out.model = model;
  if (variant !== undefined) out.variant = variant;
  if (agent !== undefined) out.agent = agent;
  if (channels !== undefined) out.channels = channels;
  return out;
}

function validateKillAction(input) {
  requireField(input, 'name');
  const name = validateTargetName(input.name);
  let discard = false;
  if (input.discard_changes !== undefined) {
    if (typeof input.discard_changes !== 'boolean') {
      fail('INVALID_ACTION', { field: 'discard_changes' });
    }
    discard = input.discard_changes;
  }
  return { action: 'kill', name, discard_changes: discard };
}

function validateModelAction(input) {
  requireField(input, 'model');
  const modelSelection = resolveModelSelection(input, { requireModel: true });
  const model = modelSelection.model;
  const variant = modelSelection.variant;
  let all = false;
  if (input.all !== undefined) {
    if (typeof input.all !== 'boolean') fail('INVALID_ACTION', { field: 'all' });
    all = input.all;
  }
  if (input.name === 'all') all = true;
  if (all) {
    if (input.name !== undefined && input.name !== 'all') fail('INVALID_ACTION', { field: 'name' });
    const out = { action: 'model', all: true, model };
    if (variant !== undefined) out.variant = variant;
    return out;
  }
  requireField(input, 'name');
  const out = { action: 'model', name: validateTargetName(input.name), model };
  if (variant !== undefined) out.variant = variant;
  return out;
}

function validateTaskInput(task) {
  if (task === undefined || task === null) return undefined;
  if (typeof task !== 'object' || Array.isArray(task)) {
    fail('INVALID_ACTION', { field: 'task' });
  }
  const out = { ...task };
  for (const field of TASK_STRING_FIELDS) {
    if (out[field] !== undefined && typeof out[field] !== 'string') {
      fail('INVALID_ACTION', { field: 'task', taskField: field });
    }
  }
  for (const field of TASK_BOOL_FIELDS) {
    if (out[field] !== undefined && typeof out[field] !== 'boolean') {
      fail('INVALID_ACTION', { field: 'task', taskField: field });
    }
  }
  for (const field of TASK_STRING_ARRAY_FIELDS) {
    if (out[field] === undefined) continue;
    if (!Array.isArray(out[field]) || out[field].some((item) => typeof item !== 'string')) {
      fail('INVALID_ACTION', { field: 'task', taskField: field });
    }
  }
  for (const field of TASK_INT_FIELDS) {
    if (out[field] === undefined) continue;
    if (!Number.isInteger(out[field]) || out[field] < 0) {
      fail('INVALID_ACTION', { field: 'task', taskField: field });
    }
  }
  if (out.metadata !== undefined) {
    if (out.metadata === null
      || typeof out.metadata !== 'object'
      || Array.isArray(out.metadata)) {
      fail('INVALID_ACTION', { field: 'task', taskField: 'metadata' });
    }
  }
  return out;
}

function validateTaskAction(input) {
  if (typeof input.task_op !== 'string' || !TASK_OP_SET.has(input.task_op)) {
    fail('INVALID_ACTION', { field: 'task_op', task_op: input.task_op });
  }
  const task = validateTaskInput(input.task);
  const out = { action: 'task', task_op: input.task_op };
  if (task !== undefined) out.task = task;
  return out;
}

function validateInspectName(name) {
  if (typeof name !== 'string' || !MEMBER_RE.test(name)
    || name === 'all' || name.startsWith('coordinator-')) {
    fail('INVALID_ID', { name });
  }
  return name;
}

function validateInspectAction(input) {
  requireField(input, 'name');
  return { action: 'inspect', name: validateInspectName(input.name) };
}

function validateChannelAction(input) {
  if (typeof input.op !== 'string' || !CHANNEL_OPS.has(input.op)) {
    fail('INVALID_ACTION', { field: 'op', op: input.op });
  }
  if (input.op === 'list') return { action: 'channel', op: 'list' };
  requireField(input, 'channel');
  const channel = validateChannelName(input.channel);
  if (input.op === 'create' && channel === 'main') fail('INVALID_CHANNEL', { channel });
  const out = { action: 'channel', op: input.op, channel };
  if (input.op === 'create' && input.topic !== undefined) {
    out.topic = validateDescription(input.topic);
  }
  if ((input.op === 'subscribe' || input.op === 'unsubscribe') && input.name !== undefined) {
    out.name = validateTargetName(input.name);
  }
  return out;
}

export function validateSwarmAction(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_ACTION', {});
  const { action } = input;
  if (typeof action !== 'string' || !SWARM_ACTIONS.has(action)) {
    fail('INVALID_ACTION', { action });
  }
  // Variant selection is supported only on add/model; other actions reject a supplied variant.
  if (action !== 'add' && action !== 'model' && input.variant !== undefined) {
    fail('INVALID_ACTION', {
      field: 'variant',
      reason: 'variant is only supported for add and model',
    });
  }
  if (action === 'status' || action === 'models') return { action };
  if (action === 'title') return { action, title: validateTitle(input.title) };
  if (action === 'add') return validateAddAction(input, options);
  if (action === 'kill') return validateKillAction(input);
  if (action === 'model') return validateModelAction(input);
  if (action === 'task') return validateTaskAction(input);
  if (action === 'inspect') return validateInspectAction(input);
  return validateChannelAction(input);
}

export function validateReadBoard(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('INVALID_ACTION', { field: 'readBoard' });
  }
  let limit = LIMITS.defaultReadLimit;
  if (input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > READ_BOARD_MAX_LIMIT) {
      fail('INVALID_ACTION', { field: 'limit' });
    }
    limit = input.limit;
  }
  let seqs;
  if (input.seqs !== undefined) {
    if (!Array.isArray(input.seqs)) fail('INVALID_ACTION', { field: 'seqs' });
    if (input.seqs.length > READ_BOARD_MAX_LIMIT) {
      fail('INVALID_ACTION', { field: 'seqs', max: READ_BOARD_MAX_LIMIT });
    }
    seqs = input.seqs.map((seq) => {
      if (!Number.isInteger(seq) || seq < 0) fail('INVALID_ACTION', { field: 'seqs' });
      return seq;
    });
  }
  let since;
  if (input.since !== undefined) {
    if (!Number.isInteger(input.since) || input.since < 0) {
      fail('INVALID_ACTION', { field: 'since' });
    }
    since = input.since;
  }
  let status = false;
  if (input.status !== undefined) {
    if (typeof input.status !== 'boolean') fail('INVALID_ACTION', { field: 'status' });
    status = input.status;
  }
  let channel;
  if (input.channel !== undefined) {
    channel = input.channel === '*' ? '*' : validateChannelName(input.channel);
  }
  const out = { limit, status };
  if (seqs !== undefined) out.seqs = seqs;
  if (since !== undefined) out.since = since;
  if (channel !== undefined) out.channel = channel;
  return out;
}

export function validateSwarmWait(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_WAIT', {});
  if (input.since === undefined) fail('INVALID_WAIT', { field: 'since' });
  if (!Number.isInteger(input.since) || input.since < 0) {
    fail('INVALID_WAIT', { field: 'since' });
  }
  let mentionsOnly = true;
  if (input.mentions_only !== undefined) {
    if (typeof input.mentions_only !== 'boolean') {
      fail('INVALID_WAIT', { field: 'mentions_only' });
    }
    mentionsOnly = input.mentions_only;
  }
  return { since: input.since, mentions_only: mentionsOnly };
}
