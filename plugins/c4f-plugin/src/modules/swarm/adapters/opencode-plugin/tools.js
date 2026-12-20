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

const SWARM_DESCRIPTION =
  'Manage the swarm roster and channels. Actions: status, models, title, add, kill, model, channel (create|archive|subscribe|unsubscribe|list). Workers may kill or change the model only of helpers they added themselves; the coordinator manages all workers and owns title. add posts the brief publicly on the board and supports n or tasks groups, model, agent (OpenCode agent name for each new worker session; omit for the host default), workspace (inherit|share|branch; kill deletes share/branch workspaces), and channels. kill is permanent; pass discard_changes:true only to intentionally cancel unlanded share/branch work. Every successful response includes primaryAgents: available primary agents discovered from project and global scopes (each with id, mode, description, scope, and file); use a listed id as agent on add, or omit agent to use the host default.';

const POST_MESSAGE_DESCRIPTION =
  'Post a message to the swarm message board, where every agent can read it. Messages are tagged with your agent id. Use @name, @all, or @#channel to wake members; channel defaults to your home channel and "main" addresses the whole swarm.';

const READ_BOARD_DESCRIPTION =
  'Read messages from the swarm message board, oldest first. Each message carries a sequence number; pass the last one you have seen as since to read only what came after it, or seqs to read named messages and nothing else. Without since you get the most recent messages.';

const SWARM_WAIT_DESCRIPTION =
  'Sleep until another member of the swarm posts to the board. Waiting costs nothing: you consume no tokens while waiting, and you wake as soon as a message that concerns you arrives. It ends your turn immediately, so put any post_message in the same response. Pass the highest seq you have actually read as since (not the board head) so a message posted while you worked wakes you. mentions_only defaults to true (@name, group, @all, @#channel); pass false to wake for any new post.';

const SWARM_INPUT = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['status', 'models', 'title', 'add', 'kill', 'model', 'channel'],
      description: 'What to do: status, models, title, add, kill, model, or channel.',
    },
    name: {
      type: 'string',
      description: 'Roster name of the worker for add, model, kill (or base name with n/tasks), and the member for channel subscribe/unsubscribe (default: you).',
    },
    n: {
      type: 'integer',
      minimum: 1,
      description: 'Number of identical copies <name>-1..<name>-<n> when adding a numbered group.',
    },
    tasks: {
      type: 'array',
      items: { type: 'string' },
      description: 'Per-worker task slices for a numbered group <name>-1..<name>-<len(tasks)>, each combined with the shared brief.',
    },
    brief: {
      type: 'string',
      description: 'The worker assignment. It is posted publicly on the board and is the worker\'s entire starting context.',
    },
    model: {
      type: 'string',
      description: 'Model name or display name for add or model; omit on add to use the caller\'s model.',
    },
    agent: {
      type: 'string',
      description: 'OpenCode agent name for add: each new worker session is created with this agent; omit to use the host default.',
    },
    workspace: {
      type: 'string',
      enum: ['inherit', 'share', 'branch'],
      description: 'inherit shares the caller workspace; share is an isolated working copy on branch swarm/<space>/<name>; branch is an isolated clone; kill deletes share/branch workspaces.',
    },
    channels: {
      type: 'array',
      items: { type: 'string' },
      description: 'Channels for an added worker (everyone is always in main). The first entry is the home channel; channels must exist. Default: caller\'s channels for helper adds, main for coordinator adds.',
    },
    discard_changes: {
      type: 'boolean',
      description: 'For kill: discard dirty or unmerged share/branch changes intentionally instead of refusing with WORKSPACE_DIRTY.',
    },
    all: {
      type: 'boolean',
      description: 'For model: operate on all live workers the caller may manage.',
    },
    op: {
      type: 'string',
      enum: ['create', 'archive', 'subscribe', 'unsubscribe', 'list'],
      description: 'Channel operation for action channel.',
    },
    channel: {
      type: 'string',
      description: 'Channel name (lowercase, starts with a letter, up to 24 of a-z, 0-9, -; not main, all, here).',
    },
    topic: {
      type: 'string',
      description: 'Topic for channel create.',
    },
    title: {
      type: 'string',
      description: 'Short swarm title (coordinator only).',
    },
  },
  required: ['action'],
};

const POST_MESSAGE_INPUT = {
  type: 'object',
  properties: {
    text: {
      type: 'string',
      description: 'The message to post.',
    },
    channel: {
      type: 'string',
      description: 'The channel to post in: a channel name, or "main" for the channel everyone is in. Default: your home channel. Posting to a channel does not subscribe you to it.',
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
      description: 'Most messages to return. Default: 20.',
    },
    seqs: {
      type: 'array',
      items: { type: 'integer', minimum: 0 },
      description: 'Return exactly these messages, by sequence number, ignoring since and limit.',
    },
    since: {
      type: 'integer',
      minimum: 0,
      description: 'Return the oldest messages after this sequence number, rather than the most recent ones.',
    },
    status: {
      type: 'boolean',
      description: 'Include the roster status snapshot alongside the messages.',
    },
    channel: {
      type: 'string',
      description: 'Read a specific channel (including archived), or "*" for every channel. Default: channels you are subscribed to plus main.',
    },
  },
};

const SWARM_WAIT_INPUT = {
  type: 'object',
  properties: {
    since: {
      type: 'integer',
      minimum: 0,
      description: 'Wake for messages after this sequence number. Pass the last one you have seen — not the board\'s head — so a message posted while you were working wakes you. Zero waits for the whole board.',
    },
    mentions_only: {
      type: 'boolean',
      description: 'Whether to wake only for a message that calls on you by name, your group prefix, @all, or @#channel. True by default. Pass false to wake for anything posted in your channels.',
    },
  },
  required: ['since'],
};

function serializeResult(value) {
  return { content: JSON.stringify(value) };
}

export function registerTools(ctx, { boardService, runtime } = {}) {
  function addTool(toolInfo) {
    ctx.tool.transform((editor) => editor.add(toolInfo));
  }

  async function guardedExecute(toolName, sessionID, run) {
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
      const sessionID = context?.sessionID;
      const result = await guardedExecute('swarm', sessionID, (resolved) =>
        boardService.swarm(resolved.space, resolved.member, input ?? {}));
      return serializeResult(result);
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
        boardService.postMessage(resolved.space, resolved.member, input ?? {}));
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
        boardService.readBoard(resolved.space, resolved.member, input ?? {}));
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
        boardService.swarmWait(resolved.space, resolved.member, input ?? {}));
      if (result?.parked === true) {
        await runtime.interruptTurn(sessionID);
      }
      return serializeResult(result);
    },
  });
}
