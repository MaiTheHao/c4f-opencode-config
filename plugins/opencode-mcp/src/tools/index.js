// Lean 6-tool + 1-resource MCP surface.
// Exports TOOLS, RESOURCES, WAITING_TOOLS, isWaitingTool, callTool, readResource.

import catalogTool, { getCatalog } from './catalog.js';
import runTool from './run.js';
import sendTool from './send.js';
import commandTool from './command.js';
import sessionTool from './session.js';
import batchTool from './batch.js';
import { toolResult } from '../wait-engine.js';

const permissionPolicySchema = {
  type: 'string',
  enum: ['ask', 'once', 'always', 'reject'],
  default: 'ask',
  description:
    "How to handle permission requests while waiting: 'ask' returns permission_required immediately, 'once'/'always' auto-allow, 'reject' auto-rejects.",
};

const waitSecondsSchema = {
  type: 'number',
  minimum: 0,
  maximum: 300,
  default: 45,
  description:
    'Bounded wait in seconds (0 = return immediately; clamped to 0..300). On expiry returns status="running" with a hint.',
};

const stringArraySchema = (description) => ({
  type: 'array',
  items: { type: 'string' },
  description,
});

const limitSchemas = {
  maxRunSeconds: {
    type: 'number',
    minimum: 0,
    description:
      'Hard wall-clock execution limit in seconds for the session(s). On expiry the session is interrupted and partial output is returned.',
  },
  idleTimeoutSeconds: {
    type: 'number',
    minimum: 0,
    description:
      'Maximum seconds without session activity before the session is interrupted and partial output is returned.',
  },
  maxSteps: {
    type: 'integer',
    minimum: 1,
    description: 'Maximum number of agent steps before the session is interrupted.',
  },
};

const guardSchemas = {
  permissionProfile: {
    type: 'string',
    enum: ['default', 'readonly'],
    default: 'default',
    description:
      'Structural permission profile. "readonly" blocks write actions and mutating shell commands.',
  },
  readOnly: {
    type: 'boolean',
    default: false,
    description: 'Shorthand for permissionProfile="readonly".',
  },
  allowedTools: stringArraySchema(
    'Allowlist of permission actions/tools (e.g. ["read","grep","bash"]). Others are rejected.',
  ),
  allowedWritePaths: stringArraySchema(
    'Allowlist of paths/roots where write actions are permitted; writes elsewhere are rejected.',
  ),
  commandAllowlist: stringArraySchema(
    'Regex allowlist of shell commands permitted by the permission guard.',
  ),
};

const fallbackModelsSchema = stringArraySchema(
  'Optional ordered fallback model refs ("provider/model#variant") tried transparently when the primary model hits a quota, rate-limit, or billing error.',
);

const outputSchemas = {
  outputFormat: {
    type: 'string',
    enum: ['full', 'compact'],
    default: 'full',
    description:
      'Output formatting. "compact" truncates text and adds a short summary/fullTextLength.',
  },
  maxTextChars: {
    type: 'integer',
    minimum: 1,
    description: 'Maximum characters of assistant text to return inline.',
  },
};

export const TOOLS = [
  {
    name: 'opencode_catalog',
    annotations: {
      title: 'OpenCode Catalog',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      'Fetch the live OpenCode catalog (models, agents, commands, skills, MCP servers) with optional filtering by directory, section, provider, or case-insensitive query. Ultra-compact by default (model id/ref plus speedTier, latencyHint, recommendedFor and truncated one-line descriptions); pass verbose: true or format: "full" for names, modes, variants, normalized reasoning, and supportsPersistent metadata (including whether ref carries #persistent). Use this to discover valid model refs, agents, commands, and skills before calling other tools.',
    inputSchema: {
      type: 'object',
      properties: {
        dir: {
          type: 'string',
          description: 'Absolute project directory used to scope config resolution.',
        },
        section: {
          type: 'string',
          enum: ['all', 'models', 'agents', 'commands', 'skills', 'mcp'],
          default: 'all',
          description: 'Restrict the result to a single catalog section.',
        },
        provider: {
          type: 'string',
          description: 'Filter models by providerID (e.g. "anthropic").',
        },
        query: {
          type: 'string',
          description:
            'Case-insensitive substring match across ids, names, refs, and descriptions.',
        },
        format: {
          type: 'string',
          enum: ['compact', 'full'],
          default: 'compact',
          description:
            'Catalog output detail. "compact" (default) returns model id/ref plus truncated one-line descriptions; "full" returns the complete normalized records.',
        },
        verbose: {
          type: 'boolean',
          default: false,
          description: 'When true, overrides format to "full" and returns verbose catalog fields.',
        },
      },
    },
  },
  {
    name: 'opencode_run',
    annotations: {
      title: 'Run OpenCode Session',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      'Create a new OpenCode session in an absolute project directory, send the prompt, and perform an event-driven bounded wait for completion. Returns status (succeeded/failed/interrupted/running/permission_required/error), assistant text, lastMessageID, pendingPermissions, and hint.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'The prompt text to send to the new session.',
        },
        dir: {
          type: 'string',
          minLength: 1,
          description: 'Absolute project directory for the new session.',
        },
        agent: {
          type: 'string',
          default: 'general',
          description: 'OpenCode agent id to run the session with (default "general").',
        },
        model: {
          type: 'string',
          description: 'Model ref in "provider/model#variant" form (e.g. "provider/model#persistent").',
        },
        title: { type: 'string', description: 'Optional session title.' },
        skills: stringArraySchema('Skill ids to attach to the prompt.'),
        files: stringArraySchema(
          'Local file paths (or file:// URIs) to attach to the prompt.',
        ),
        agents: stringArraySchema('Agent names to attach as prompt context.'),
        allowAll: {
          type: 'boolean',
          default: false,
          description:
            'Development-only: create the session with blanket permission allow rules. Keep false unless explicitly intended.',
        },
        waitSeconds: waitSecondsSchema,
        permissionPolicy: permissionPolicySchema,
        ...limitSchemas,
        ...guardSchemas,
        ...outputSchemas,
        fallbackModels: fallbackModelsSchema,
        metadata: {
          type: 'object',
          description: 'Extra metadata merged into the session metadata.',
        },
      },
      required: ['prompt', 'dir'],
    },
  },
  {
    name: 'opencode_send',
    annotations: {
      title: 'Send Session Follow-up',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      'Send a follow-up prompt to an existing OpenCode session (optionally steering or queueing) and perform an event-driven bounded wait. Records a baseline timestamp so stale idle markers from earlier turns are ignored.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionID: {
          type: 'string',
          minLength: 1,
          description: 'Target OpenCode session id.',
        },
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Follow-up prompt text.',
        },
        model: {
          type: 'string',
          description: 'Optional model ref "provider/model#variant" (including #persistent).',
        },
        delivery: {
          type: 'string',
          enum: ['steer', 'queue'],
          description: 'Delivery mode for the prompt.',
        },
        skills: stringArraySchema('Skill ids to attach.'),
        files: stringArraySchema('Local file paths (or file:// URIs) to attach.'),
        agents: stringArraySchema('Agent names to attach as prompt context.'),
        resume: {
          type: 'boolean',
          description: 'Whether to resume the session if needed.',
        },
        waitSeconds: waitSecondsSchema,
        permissionPolicy: permissionPolicySchema,
        ...limitSchemas,
        ...guardSchemas,
        ...outputSchemas,
        fallbackModels: fallbackModelsSchema,
      },
      required: ['sessionID', 'prompt'],
    },
  },
  {
    name: 'opencode_command',
    annotations: {
      title: 'Run Slash Command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      'Invoke a registered OpenCode slash command on a session (e.g. "swarm") via the command endpoint, then perform an event-driven bounded wait. A leading "/" in name is stripped automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionID: {
          type: 'string',
          minLength: 1,
          description: 'Target OpenCode session id.',
        },
        name: {
          type: 'string',
          minLength: 1,
          description: 'Command name; a leading "/" is stripped (e.g. "/swarm" -> "swarm").',
        },
        text: {
          type: 'string',
          default: '',
          description: 'Optional command arguments / prompt text.',
        },
        model: {
          type: 'string',
          description: 'Optional model ref "provider/model#variant" (including #persistent).',
        },
        files: stringArraySchema('Local file paths (or file:// URIs) to attach.'),
        skills: stringArraySchema('Skill ids to attach.'),
        agents: stringArraySchema('Agent names to attach as prompt context.'),
        delivery: {
          type: 'string',
          enum: ['steer', 'queue'],
          description: 'Delivery mode for the command.',
        },
        waitSeconds: waitSecondsSchema,
        permissionPolicy: permissionPolicySchema,
        ...limitSchemas,
        ...guardSchemas,
        ...outputSchemas,
        fallbackModels: fallbackModelsSchema,
      },
      required: ['sessionID', 'name'],
    },
  },
  {
    name: 'opencode_session',
    annotations: {
      title: 'Manage OpenCode Session',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      'Unified session management: status (active map + last message + pending permissions), wait (bounded event-driven wait), messages (paginated message list), interrupt (optionally resume), approve/reject (reply to pending permission requests, auto-targeting the single pending request), and list.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'wait', 'messages', 'interrupt', 'approve', 'reject', 'list'],
          description: 'Session management action to perform.',
        },
        sessionID: {
          type: 'string',
          description: 'Session id (required for every action except "list" and batch "wait").',
        },
        sessionIDs: stringArraySchema(
          'Session ids for batch action="wait"; when non-empty returns aggregated { results, summary }.',
        ),
        returnOnFirstDone: {
          type: 'boolean',
          default: false,
          description: 'For batch action="wait": resolve as soon as the first session settles.',
        },
        waitSeconds: waitSecondsSchema,
        permissionPolicy: permissionPolicySchema,
        ...limitSchemas,
        ...guardSchemas,
        ...outputSchemas,
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Max messages to return (default 20) or max sessions for "list" (default 20).',
        },
        cursor: { type: 'string', description: 'Pagination cursor for "messages" or "list".' },
        order: {
          type: 'string',
          enum: ['asc', 'desc'],
          description: 'Sort order for "messages" (default "desc") or "list".',
        },
        requestID: {
          type: 'string',
          description:
            'Permission request id for approve/reject. Optional when there is exactly one pending request on the session.',
        },
        always: {
          type: 'boolean',
          default: false,
          description: 'For "approve": true replies "always", false replies "once".',
        },
        resume: {
          type: 'boolean',
          description: 'For "interrupt": whether to resume the session afterwards.',
        },
        dir: { type: 'string', description: 'For "list": filter by directory.' },
        search: { type: 'string', description: 'For "list": search sessions.' },
        archived: { type: 'boolean', description: 'For "list": include/exclude archived.' },
        parentID: { type: 'string', description: 'For "list": filter by parent session id.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'opencode_batch',
    annotations: {
      title: 'Run OpenCode Batch',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      'Fan out multiple jobs in parallel (bounded by maxConcurrency), creating one session per job and sending prompts, then perform a single event-driven bounded wait across all sessions. Returns per-job results in input order plus a summary and overall status.',
    inputSchema: {
      type: 'object',
      properties: {
        jobs: {
          type: 'array',
          minItems: 1,
          description: 'Non-empty array of jobs to launch.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional job label (default "job-<n>").' },
              prompt: {
                type: 'string',
                minLength: 1,
                description: 'Prompt text for this job.',
              },
              dir: {
                type: 'string',
                description: 'Absolute project directory (falls back to top-level dir).',
              },
              agent: {
                type: 'string',
                description: 'Agent id (falls back to top-level agent, default "general").',
              },
              model: {
                type: 'string',
                description: 'Model ref "provider/model#variant" (falls back to top-level model).',
              },
              title: { type: 'string', description: 'Optional session title.' },
              skills: stringArraySchema('Skill ids to attach.'),
              files: stringArraySchema('Local file paths (or file:// URIs) to attach.'),
              allowAll: {
                type: 'boolean',
                description: 'Overrides top-level allowAll for this job.',
              },
              permissionProfile: {
                type: 'string',
                enum: ['default', 'readonly'],
                description: 'Overrides top-level permissionProfile for this job.',
              },
              readOnly: {
                type: 'boolean',
                description: 'Overrides top-level readOnly for this job.',
              },
              allowedTools: stringArraySchema('Overrides top-level allowedTools for this job.'),
              allowedWritePaths: stringArraySchema(
                'Overrides top-level allowedWritePaths for this job.',
              ),
              commandAllowlist: stringArraySchema(
                'Overrides top-level commandAllowlist for this job.',
              ),
              maxRunSeconds: {
                type: 'number',
                minimum: 0,
                description: 'Per-job override for maxRunSeconds.',
              },
              idleTimeoutSeconds: {
                type: 'number',
                minimum: 0,
                description: 'Per-job override for idleTimeoutSeconds.',
              },
              maxSteps: {
                type: 'integer',
                minimum: 1,
                description: 'Per-job override for maxSteps.',
              },
              outputFormat: {
                type: 'string',
                enum: ['full', 'compact'],
                description: 'Per-job override for outputFormat.',
              },
              maxTextChars: {
                type: 'integer',
                minimum: 1,
                description: 'Per-job override for maxTextChars.',
              },
              fallbackModels: stringArraySchema(
                'Per-job override for fallbackModels.',
              ),
              metadata: {
                type: 'object',
                description: 'Extra metadata merged into this session metadata.',
              },
            },
            required: ['prompt'],
          },
        },
        dir: {
          type: 'string',
          description: 'Default absolute project directory for jobs without a dir.',
        },
        agent: {
          type: 'string',
          default: 'general',
          description: 'Default agent id for jobs.',
        },
        model: {
          type: 'string',
          description: 'Default model ref for jobs.',
        },
        allowAll: {
          type: 'boolean',
          default: false,
          description: 'Default allowAll flag for jobs.',
        },
        waitSeconds: waitSecondsSchema,
        permissionPolicy: permissionPolicySchema,
        ...limitSchemas,
        ...guardSchemas,
        ...outputSchemas,
        fallbackModels: fallbackModelsSchema,
        returnOnFirstDone: {
          type: 'boolean',
          default: false,
          description:
            'Resolve the batch wait as soon as the first job settles instead of waiting for all jobs.',
        },
        maxConcurrency: {
          type: 'integer',
          minimum: 1,
          default: 5,
          description: 'Maximum number of jobs launched concurrently (default 5).',
        },
      },
      required: ['jobs'],
    },
  },
];

export const RESOURCES = [
  {
    uri: 'opencode://catalog',
    name: 'OpenCode Catalog',
    description:
      'Live OpenCode catalog of models, agents, commands, skills, and MCP servers (fresh on every read).',
    mimeType: 'application/json',
  },
];

export const WAITING_TOOLS = new Set([
  'opencode_run',
  'opencode_send',
  'opencode_command',
  'opencode_batch',
]);

export function isWaitingTool(name, args = {}) {
  if (WAITING_TOOLS.has(name)) return true;
  if (name === 'opencode_session') {
    return Boolean(args && typeof args === 'object' && args.action === 'wait');
  }
  return false;
}

const HANDLERS = {
  opencode_catalog: catalogTool,
  opencode_run: runTool,
  opencode_send: sendTool,
  opencode_command: commandTool,
  opencode_session: sessionTool,
  opencode_batch: batchTool,
};

export async function callTool(name, args = {}, context = {}) {
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(HANDLERS, name)) {
    return toolResult({ error: `Unknown tool: ${name}` }, true);
  }
  const handler = HANDLERS[name];
  const normalizedArgs =
    args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  try {
    const result = await handler(normalizedArgs, context || {});
    if (result && typeof result === 'object' && Array.isArray(result.content)) {
      return result;
    }
    return toolResult(result ?? {}, false);
  } catch (err) {
    return toolResult(
      { error: err && err.message ? String(err.message) : String(err) },
      true,
    );
  }
}

export async function readResource(uri, context = {}) {
  if (uri !== 'opencode://catalog') {
    throw new Error(`Unsupported resource URI: ${uri}`);
  }
  const catalog = await getCatalog({ section: 'all', format: 'full' }, context || {});
  return {
    contents: [
      {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(catalog, null, 2),
      },
    ],
  };
}

export default {
  TOOLS,
  RESOURCES,
  WAITING_TOOLS,
  isWaitingTool,
  callTool,
  readResource,
};
