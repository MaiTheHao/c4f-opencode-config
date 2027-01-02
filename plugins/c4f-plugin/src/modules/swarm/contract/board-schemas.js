import { z } from 'zod';
import { BusError } from './domain-errors.js';
export const LIMITS = Object.freeze({
  maxSpaces: 16, maxMessagesPerSpace: 100000, maxSpaceBytes: 268435456,
  maxAddBatch: 16, defaultReadLimit: 20, readBoardMaxBytes: 65536,
  readBoardMessageTextChars: 2000, maxTextChars: 65536, maxTitleChars: 200,
  maxDescriptionChars: 512, maxLivePeers: 0, rateLimitMax: 10,
  rateLimitWindowMs: 60000, sqliteBusyTimeoutMs: 1000, stallThresholdMs: 300000,
});

export const TASK_OPS = Object.freeze([
  'create', 'accept', 'list', 'get', 'claim', 'complete',
  'approve', 'reject', 'fail', 'release', 'cancel', 'land',
]);
const READ_BOARD_MAX_LIMIT = 500;
const SPACE_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MEMBER_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const CHANNEL_RE = /^[a-z][a-z0-9-]{0,23}$/;
const WORKSPACES = ['inherit', 'share'];
const SWARM_ACTIONS = [
  'status', 'models', 'title', 'add', 'kill', 'model', 'channel', 'task', 'inspect',
];
const CHANNEL_OPS = ['create', 'archive', 'subscribe', 'unsubscribe', 'list'];
const TASK_STRING_FIELDS = [
  'id', 'title', 'description', 'acceptance_criteria', 'acceptanceCriteria',
  'status', 'branch', 'commit_sha', 'commitSha', 'reason', 'owner', 'label',
  'source', 'external_ref', 'externalRef', 'reopen_to', 'reopenTo',
  'priority', 'error', 'base_head', 'baseHead',
];
const TASK_BOOL_FIELDS = ['accept', 'reopen', 'include_details', 'includeDetails'];
const TASK_STRING_ARRAY_FIELDS = ['depends_on', 'dependsOn', 'labels'];
const TASK_INT_FIELDS = ['limit', 'expected_version', 'expectedVersion'];

function fail(code, details) {
  throw new BusError(code, details);
}
function parseOrFail(schema, value, code, details) {
  const result = schema.safeParse(value);
  if (!result.success) fail(code, details);
  return result.data;
}

function requireField(input, field) {
  if (input[field] === undefined) fail('INVALID_ACTION', { field });
}
export const SpaceIdSchema = z.string().max(64).regex(SPACE_RE);
export const MemberNameSchema = z.string().regex(MEMBER_RE).refine((name) => (
  name !== 'all' && name !== 'coordinator' && !name.startsWith('coordinator-')
));
export const TargetNameSchema = z.string().regex(MEMBER_RE).refine((name) => (
  name !== 'all' && !name.startsWith('coordinator-')
));
export const ChannelNameSchema = z.string().regex(CHANNEL_RE).refine((channel) => (
  channel !== 'all' && channel !== 'here'
));
export const DescriptionSchema = z.string().max(LIMITS.maxDescriptionChars);
export const TitleSchema = z.string().max(LIMITS.maxTitleChars)
  .refine((title) => title.trim().length > 0);
export const AgentNameSchema = z.string().refine((agent) => {
  const trimmed = agent.trim();
  return trimmed.length > 0 && trimmed.length <= 128 && !/\s/.test(trimmed);
});
const NonEmptyTextSchema = z.string().max(LIMITS.maxTextChars)
  .refine((value) => value.trim().length > 0);
const AddCountSchema = z.int().min(1);
const NonNegativeIntSchema = z.int().min(0);
const LimitSchema = z.int().min(1).max(READ_BOARD_MAX_LIMIT);
const WorkspaceSchema = z.enum(WORKSPACES);
const SwarmActionSchema = z.enum(SWARM_ACTIONS);
const ChannelOpSchema = z.enum(CHANNEL_OPS);
const TaskOpSchema = z.enum(TASK_OPS);
const TaskBoolSchema = z.boolean();
const TaskStringArraySchema = z.array(z.string());

const taskShape = {};
for (const field of TASK_STRING_FIELDS) taskShape[field] = z.string().optional();
for (const field of TASK_BOOL_FIELDS) taskShape[field] = TaskBoolSchema.optional();
for (const field of TASK_STRING_ARRAY_FIELDS) taskShape[field] = TaskStringArraySchema.optional();
for (const field of TASK_INT_FIELDS) taskShape[field] = NonNegativeIntSchema.optional();
taskShape.metadata = z.looseObject({}).optional();
export const TaskInputSchema = z.looseObject(taskShape);
const COMPACT_JSON_SCHEMA_OVERRIDES = new WeakMap();
COMPACT_JSON_SCHEMA_OVERRIDES.set(TaskInputSchema, { type: 'object' });

export const SwarmInputSchema = z.object({
  action: SwarmActionSchema, name: z.string().optional(), n: AddCountSchema.optional(),
  tasks: z.array(z.string()).optional(), brief: z.string().optional(),
  model: z.string().optional(), variant: z.string().optional(), agent: z.string().optional(),
  workspace: WorkspaceSchema.optional(), channels: z.array(z.string()).optional(),
  discard_changes: z.boolean().optional(), all: z.boolean().optional(),
  op: ChannelOpSchema.optional(), task_op: TaskOpSchema.optional(),
  task: TaskInputSchema.optional(), channel: z.string().optional(),
  topic: z.string().optional(), title: z.string().optional(),
});
export const PostMessageInputSchema = z.object({
  text: z.string(), channel: z.string().optional(),
});

export const ReadBoardInputSchema = z.object({
  limit: z.int().min(1).optional(), seqs: z.array(NonNegativeIntSchema).optional(),
  since: NonNegativeIntSchema.optional(), status: z.boolean().optional(),
  channel: z.string().optional(),
});
export const SwarmWaitInputSchema = z.object({
  since: NonNegativeIntSchema, mentions_only: z.boolean().optional(),
});

const JSON_SCHEMA_MAX_SAFE_INTEGER = 9007199254740991;
const JSON_SCHEMA_MIN_SAFE_INTEGER = -9007199254740991;
function stripJsonSchema(value) {
  if (Array.isArray(value)) return value.map(stripJsonSchema);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === '$schema' || key === 'additionalProperties') continue;
    if (key === 'maximum' && entry === JSON_SCHEMA_MAX_SAFE_INTEGER) continue;
    if (key === 'minimum' && entry === JSON_SCHEMA_MIN_SAFE_INTEGER) continue;
    const stripped = stripJsonSchema(entry);
    if (key === 'properties' && stripped && typeof stripped === 'object'
      && Object.keys(stripped).length === 0) continue;
    out[key] = stripped;
  }
  return out;
}

export function toCompactJsonSchema(zodSchema) {
  const jsonSchema = z.toJSONSchema(zodSchema, {
    io: 'input',
    override: ({ zodSchema: current, jsonSchema: target }) => {
      const replacement = COMPACT_JSON_SCHEMA_OVERRIDES.get(current);
      if (!replacement) return;
      for (const key of Object.keys(target)) delete target[key];
      Object.assign(target, replacement);
    },
  });
  return stripJsonSchema(jsonSchema);
}
export const SWARM_INPUT = toCompactJsonSchema(SwarmInputSchema);
export const POST_MESSAGE_INPUT = toCompactJsonSchema(PostMessageInputSchema);
export const READ_BOARD_INPUT = toCompactJsonSchema(ReadBoardInputSchema);
export const SWARM_WAIT_INPUT = toCompactJsonSchema(SwarmWaitInputSchema);

export function validateSpaceId(space) {
  return parseOrFail(SpaceIdSchema, space, 'INVALID_SPACE', { space });
}
export function validateMemberName(name) {
  return parseOrFail(MemberNameSchema, name, 'INVALID_ID', { name });
}

export function validateChannelName(channel) {
  return parseOrFail(ChannelNameSchema, channel, 'INVALID_CHANNEL', { channel });
}
export function validateDescription(description) {
  if (description === undefined) return undefined;
  return parseOrFail(DescriptionSchema, description, 'INVALID_DESCRIPTION', {});
}

export function validateTitle(title) {
  return parseOrFail(TitleSchema, title, 'INVALID_ACTION', { field: 'title' });
}
export function validateBoardPost(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_POST', {});
  parseOrFail(NonEmptyTextSchema, input.text, 'INVALID_POST', {});
  const channel = input.channel === undefined ? undefined : validateChannelName(input.channel);
  return { text: input.text, channel };
}

export function parseModelReferenceString(model) {
  if (typeof model !== 'string') {
    fail('INVALID_ACTION', { field: 'model', reason: 'model must be a non-empty string' });
  }
  const trimmed = model.trim();
  if (trimmed.length === 0) {
    fail('INVALID_ACTION', { field: 'model', reason: 'model must be a non-empty string' });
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
    fail('INVALID_ACTION', { field: 'model', reason: 'model must be a non-empty string' });
  }
  if (parts.length === 2) {
    const variant = parts[1].trim();
    if (variant.length === 0) {
      fail('INVALID_ACTION', { field: 'model', reason: 'model variant must be a non-empty string' });
    }
    return { base, variant, model: `${base}#${variant}` };
  }
  return { base, variant: undefined, model: base };
}
function validateExplicitVariant(input) {
  if (input.variant === undefined) return undefined;
  if (typeof input.variant !== 'string' || input.variant.trim().length === 0) {
    fail('INVALID_ACTION', { field: 'variant', reason: 'variant must be a non-empty string' });
  }
  const variant = input.variant.trim();
  if (variant.includes('#')) {
    fail('INVALID_ACTION', { field: 'variant', reason: 'variant must not contain #' });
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
    fail('INVALID_ACTION', { field: 'model', reason: 'variant requires a model' });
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
  parseOrFail(AgentNameSchema, agent, 'INVALID_ACTION', { field: 'agent' });
  return agent.trim();
}

function validateTaskInput(task) {
  if (task === undefined || task === null) return undefined;
  if (typeof task !== 'object' || Array.isArray(task)) {
    fail('INVALID_ACTION', { field: 'task' });
  }
  const result = TaskInputSchema.safeParse(task);
  if (!result.success) {
    const issue = result.error.issues[0];
    fail('INVALID_ACTION', { field: 'task', taskField: issue?.path?.[0] });
  }
  return result.data;
}
function validateAddAction(input, options = {}) {
  requireField(input, 'name');
  const name = parseOrFail(MemberNameSchema, input.name, 'INVALID_ID', { name: input.name });
  requireField(input, 'brief');
  parseOrFail(NonEmptyTextSchema, input.brief, 'INVALID_ACTION', { field: 'brief' });

  let n;
  if (input.n !== undefined) {
    parseOrFail(AddCountSchema, input.n, 'INVALID_ACTION', { field: 'n' });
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
      parseOrFail(NonEmptyTextSchema, task, 'INVALID_ACTION', { field: 'tasks', index });
      return task;
    });
  }

  const modelSelection = resolveModelSelection(input, { requireModel: false });
  const model = modelSelection.model;
  const variant = modelSelection.variant;
  let agent;
  if (input.agent !== undefined && input.agent !== '') agent = validateAgentName(input.agent);

  let workspace = 'inherit';
  if (input.workspace !== undefined) {
    workspace = parseOrFail(WorkspaceSchema, input.workspace, 'INVALID_ACTION', {
      field: 'workspace',
      workspace: input.workspace,
    });
  }
  let channels;
  if (input.channels !== undefined) {
    if (!Array.isArray(input.channels)) fail('INVALID_ACTION', { field: 'channels' });
    channels = input.channels.map((channel) => validateChannelName(channel));
  }

  const out = { action: 'add', name, brief: input.brief, workspace };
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
  const name = parseOrFail(TargetNameSchema, input.name, 'INVALID_ID', { name: input.name });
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
    if (input.name !== undefined && input.name !== 'all') {
      fail('INVALID_ACTION', { field: 'name' });
    }
    const out = { action: 'model', all: true, model };
    if (variant !== undefined) out.variant = variant;
    return out;
  }
  requireField(input, 'name');
  const out = {
    action: 'model',
    name: parseOrFail(TargetNameSchema, input.name, 'INVALID_ID', { name: input.name }),
    model,
  };
  if (variant !== undefined) out.variant = variant;
  return out;
}
function validateTaskAction(input) {
  const taskOp = parseOrFail(TaskOpSchema, input.task_op, 'INVALID_ACTION', {
    field: 'task_op',
    task_op: input.task_op,
  });
  const task = validateTaskInput(input.task);
  const out = { action: 'task', task_op: taskOp };
  if (task !== undefined) out.task = task;
  return out;
}

function validateInspectAction(input) {
  requireField(input, 'name');
  const name = parseOrFail(TargetNameSchema, input.name, 'INVALID_ID', { name: input.name });
  return { action: 'inspect', name };
}
function validateChannelAction(input) {
  const op = parseOrFail(ChannelOpSchema, input.op, 'INVALID_ACTION', {
    field: 'op',
    op: input.op,
  });
  if (op === 'list') return { action: 'channel', op: 'list' };
  requireField(input, 'channel');
  const channel = validateChannelName(input.channel);
  if (op === 'create' && channel === 'main') fail('INVALID_CHANNEL', { channel });
  const out = { action: 'channel', op, channel };
  if (op === 'create' && input.topic !== undefined) {
    out.topic = validateDescription(input.topic);
  }
  if ((op === 'subscribe' || op === 'unsubscribe') && input.name !== undefined) {
    out.name = parseOrFail(TargetNameSchema, input.name, 'INVALID_ID', { name: input.name });
  }
  return out;
}

export function validateSwarmAction(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_ACTION', {});
  const action = parseOrFail(SwarmActionSchema, input.action, 'INVALID_ACTION', {
    action: input.action,
  });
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
    limit = parseOrFail(LimitSchema, input.limit, 'INVALID_ACTION', { field: 'limit' });
  }
  let seqs;
  if (input.seqs !== undefined) {
    if (!Array.isArray(input.seqs)) fail('INVALID_ACTION', { field: 'seqs' });
    if (input.seqs.length > READ_BOARD_MAX_LIMIT) {
      fail('INVALID_ACTION', { field: 'seqs', max: READ_BOARD_MAX_LIMIT });
    }
    seqs = input.seqs.map((seq) => (
      parseOrFail(NonNegativeIntSchema, seq, 'INVALID_ACTION', { field: 'seqs' })
    ));
  }
  let since;
  if (input.since !== undefined) {
    since = parseOrFail(NonNegativeIntSchema, input.since, 'INVALID_ACTION', { field: 'since' });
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
  parseOrFail(NonNegativeIntSchema, input.since, 'INVALID_WAIT', { field: 'since' });
  let mentionsOnly = true;
  if (input.mentions_only !== undefined) {
    if (typeof input.mentions_only !== 'boolean') {
      fail('INVALID_WAIT', { field: 'mentions_only' });
    }
    mentionsOnly = input.mentions_only;
  }
  return { since: input.since, mentions_only: mentionsOnly };
}