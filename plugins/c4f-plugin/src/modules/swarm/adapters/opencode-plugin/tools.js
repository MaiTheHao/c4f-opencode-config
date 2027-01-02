/**
 * Model-facing OpenCode tool registration for the native swarm.
 *
 * Registers exactly four tools (`swarm`, `post_message`, `read_board`,
 * `swarm_wait`) through OpenCode v2.6.4's `ctx.tool.transform(editor =>
 * editor.add(toolInfo))` API. Each tool declares `options: { codemode: false,
 * permission: <toolName> }` and asserts permission inside `execute` via
 * `ctx.permission.assert`, using the mapped space (or the calling session id
 * when the session is not a swarm member yet).
 *
 * Every `execute` returns a valid `Tool.Result`; structured output is
 * JSON-encoded into `content` so callers/tests can parse it.
 */

import { BusError } from '../../contract/domain-errors.js';
import { disposeAll } from '../../../../shared/index.js';
import { withBusyRetry } from '../../core/helpers.js';
import { SWARM_TOOL_REFERENCE, WORKSPACE_LANDING_TEXT } from './prompts.js';

const SWARM_DESCRIPTION =
  'Manage the swarm: actions status, models, title, add, kill, model, channel{op:create|archive|subscribe|unsubscribe|list}, task{task_op, task?}, inspect{name}. Call swarm{action:"add", name, brief, model?}; the brief is the new peer\'s entire context.';

const POST_MESSAGE_DESCRIPTION =
  'Post a message to the board: post_message{text, channel?} (default your home channel, "main" reaches everyone); @name, @group, @#channel or @all wakes peers. If no one was woken, response includes wakeWarning; do not repost.';

const READ_BOARD_DESCRIPTION =
  'Read board messages oldest first: read_board{since?, seqs?, limit?, status?, channel?}; since pages after a seq, seqs fetches exact messages, status adds the roster snapshot, limit defaults to 20.';

const SWARM_WAIT_DESCRIPTION =
  'Sleep until another member posts to the board: swarm_wait{since, mentions_only?}; since is the highest seq you actually read (0 waits for the whole board), mentions_only defaults true and wakes only for @you/@group/@all/@#channel.';

const SWARM_INPUT = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['status', 'models', 'title', 'add', 'kill', 'model', 'channel', 'task', 'inspect'],
    },
    name: {
      type: 'string',
    },
    n: {
      type: 'integer',
      minimum: 1,
    },
    tasks: {
      type: 'array',
      items: { type: 'string' },
    },
    brief: {
      type: 'string',
    },
    model: {
      type: 'string',
    },
    variant: {
      type: 'string',
    },
    agent: {
      type: 'string',
    },
    workspace: {
      type: 'string',
      enum: ['inherit', 'share'],
    },
    channels: {
      type: 'array',
      items: { type: 'string' },
    },
    discard_changes: {
      type: 'boolean',
    },
    all: {
      type: 'boolean',
    },
    op: {
      type: 'string',
      enum: ['create', 'archive', 'subscribe', 'unsubscribe', 'list'],
    },
    task_op: {
      type: 'string',
      enum: [
        'create', 'accept', 'list', 'get', 'claim', 'complete',
        'approve', 'reject', 'fail', 'release', 'cancel', 'land',
      ],
    },
    task: {
      type: 'object',
    },
    channel: {
      type: 'string',
    },
    topic: {
      type: 'string',
    },
    title: {
      type: 'string',
    },
  },
  required: ['action'],
};

const POST_MESSAGE_INPUT = {
  type: 'object',
  properties: {
    text: {
      type: 'string',
    },
    channel: {
      type: 'string',
    },
  },
  required: ['text'],
};

const READ_BOARD_INPUT = {
  type: 'object',
  properties: {
    limit: {
      type: 'integer',
      minimum: 1,
    },
    seqs: {
      type: 'array',
      items: { type: 'integer', minimum: 0 },
    },
    since: {
      type: 'integer',
      minimum: 0,
    },
    status: {
      type: 'boolean',
    },
    channel: {
      type: 'string',
    },
  },
};

const SWARM_WAIT_INPUT = {
  type: 'object',
  properties: {
    since: {
      type: 'integer',
      minimum: 0,
    },
    mentions_only: {
      type: 'boolean',
    },
  },
  required: ['since'],
};

function serializeResult(value) {
  return { content: JSON.stringify(value) };
}

function needsWorkspaceLanding(input, result) {
  if (input?.workspace === 'share') return true;
  if (input?.workspace === 'inherit') return false;
  return Array.isArray(result?.peers)
    && result.peers.some((peer) => peer?.workspace === 'share');
}

export function registerTools(ctx, { boardService, runtime, ensureReady } = {}) {
  const registrations = [];

  function addTool(toolInfo) {
    const registration = ctx.tool.transform((editor) => editor.add(toolInfo));
    if (registration && typeof registration.catch === 'function') {
      registration.catch(() => {});
    }
    registrations.push(registration);
  }

  async function guardedExecute(toolName, sessionID, run) {
    if (typeof ensureReady === 'function') await ensureReady();
    const resolved = boardService.resolveSession(sessionID);
    if (resolved) {
      await ctx.permission.assert({
        sessionID,
        action: toolName,
        resources: [resolved.space],
      });
      return run(resolved);
    }
    await ctx.permission.assert({
      sessionID,
      action: toolName,
      resources: [sessionID],
    });
    throw new BusError('FORBIDDEN', { sessionID, action: toolName });
  }

  addTool({
    name: 'swarm',
    description: SWARM_DESCRIPTION,
    input: SWARM_INPUT,
    options: { codemode: false, permission: 'swarm' },
    async execute(input, context) {
      if (input?.action === 'help') {
        return { content: SWARM_TOOL_REFERENCE };
      }
      const sessionID = context?.sessionID;
      const result = await guardedExecute('swarm', sessionID, (resolved) =>
        withBusyRetry(() => boardService.swarm(resolved.space, resolved.member, input ?? {})));
      const payload = input?.action === 'add' && needsWorkspaceLanding(input, result)
        ? { ...result, workspaceLanding: WORKSPACE_LANDING_TEXT }
        : result;
      return serializeResult(payload);
    },
  });

  addTool({
    name: 'post_message',
    description: POST_MESSAGE_DESCRIPTION,
    input: POST_MESSAGE_INPUT,
    options: { codemode: false, permission: 'post_message' },
    async execute(input, context) {
      const sessionID = context?.sessionID;
      const result = await guardedExecute('post_message', sessionID, (resolved) =>
        withBusyRetry(() => boardService.postMessage(resolved.space, resolved.member, input ?? {})));
      return serializeResult(result);
    },
  });

  addTool({
    name: 'read_board',
    description: READ_BOARD_DESCRIPTION,
    input: READ_BOARD_INPUT,
    options: { codemode: false, permission: 'read_board' },
    async execute(input, context) {
      const sessionID = context?.sessionID;
      const result = await guardedExecute('read_board', sessionID, (resolved) =>
        withBusyRetry(() => boardService.readBoard(resolved.space, resolved.member, input ?? {})));
      return serializeResult(result);
    },
  });

  addTool({
    name: 'swarm_wait',
    description: SWARM_WAIT_DESCRIPTION,
    input: SWARM_WAIT_INPUT,
    options: { codemode: false, permission: 'swarm_wait' },
    async execute(input, context) {
      const sessionID = context?.sessionID;
      const result = await guardedExecute('swarm_wait', sessionID, (resolved) =>
        withBusyRetry(() => boardService.swarmWait(resolved.space, resolved.member, input ?? {})));
      if (result?.parked === true) {
        try {
          await runtime.interruptTurn(sessionID);
        } catch (err) {
          return serializeResult({
            ...result,
            interruptWarning: err && typeof err.message === 'string' ? err.message : String(err),
          });
        }
      }
      return serializeResult(result);
    },
  });

  return {
    ready: Promise.allSettled(registrations),
    async dispose() {
      await disposeAll(registrations);
    },
  };
}
