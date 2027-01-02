// Lean 6-tool + 1-resource MCP surface.
// Exports TOOLS, RESOURCES, WAITING_TOOLS, isWaitingTool, callTool, readResource.

import { z } from 'zod';
import catalogTool, { getCatalog } from './catalog.js';
import runTool from './run.js';
import sendTool from './send.js';
import commandTool from './command.js';
import sessionTool from './session.js';
import batchTool from './batch.js';
import { toolResult } from '../wait-engine.js';

const ZOD_INT_MAX = 9007199254740991;

// Strip Zod-generated JSON Schema noise while preserving the MCP-facing shape.
function cleanJsonSchema(value) {
  if (Array.isArray(value)) return value.map(cleanJsonSchema);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === '$schema') continue;
    if (key === 'additionalProperties') {
      if (entry === false) continue;
      if (
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        Object.keys(entry).length === 0
      ) {
        continue;
      }
    }
    if (key === 'propertyNames' && entry && entry.type === 'string') continue;
    if (key === 'maximum' && entry === ZOD_INT_MAX) continue;
    if (key === 'minimum' && entry === -ZOD_INT_MAX) continue;
    out[key] = cleanJsonSchema(entry);
  }
  return out;
}

const permissionPolicySchema = z
  .enum(['ask', 'once', 'always', 'reject'])
  .default('ask')
  .describe(
    "How to handle permission requests while waiting: 'ask' returns permission_required immediately, 'once'/'always' auto-allow, 'reject' auto-rejects.",
  );

const waitSecondsSchema = z.number().min(0).max(300).default(45).describe(
  'Bounded wait in seconds (0 = return immediately; clamped to 0..300). On expiry returns status="running" with a hint.',
);

const stringArraySchema = (description) => z.array(z.string()).describe(description);
const optionalStringSchema = (description) => z.string().describe(description).optional();

const limitSchemas = {
  maxRunSeconds: z
    .number()
    .min(0)
    .describe(
      'Hard wall-clock execution limit in seconds for the session(s). On expiry the session is interrupted and partial output is returned.',
    )
    .optional(),
  idleTimeoutSeconds: z
    .number()
    .min(0)
    .describe(
      'Maximum seconds without session activity before the session is interrupted and partial output is returned.',
    )
    .optional(),
  maxSteps: z
    .int()
    .min(1)
    .describe('Maximum number of agent steps before the session is interrupted.')
    .optional(),
};

const guardSchemas = {
  permissionProfile: z
    .enum(['default', 'readonly'])
    .default('default')
    .describe(
      'Structural permission profile. "readonly" blocks write actions and mutating shell commands.',
    ),
  readOnly: z
    .boolean()
    .default(false)
    .describe('Shorthand for permissionProfile="readonly".'),
  allowedTools: stringArraySchema(
    'Allowlist of permission actions/tools (e.g. ["read","grep","bash"]). Others are rejected.',
  ).optional(),
  allowedWritePaths: stringArraySchema(
    'Allowlist of paths/roots where write actions are permitted; writes elsewhere are rejected.',
  ).optional(),
  commandAllowlist: stringArraySchema(
    'Regex allowlist of shell commands permitted by the permission guard.',
  ).optional(),
};

const fallbackModelsSchema = stringArraySchema(
  'Optional ordered fallback model refs ("provider/model#variant") tried transparently when the primary model hits a quota, rate-limit, or billing error.',
).optional();

const outputSchemas = {
  outputFormat: z
    .enum(['full', 'compact'])
    .default('full')
    .describe(
      'Output formatting. "compact" truncates text and adds a short summary/fullTextLength.',
    ),
  maxTextChars: z
    .int()
    .min(1)
    .describe('Maximum characters of assistant text to return inline.')
    .optional(),
};

const waitFieldSchemas = {
  waitSeconds: waitSecondsSchema,
  permissionPolicy: permissionPolicySchema,
  ...limitSchemas,
  ...guardSchemas,
  ...outputSchemas,
};

function perJobOverrides(schemas, describeOverride = (key) => `Per-job override for ${key}.`) {
  const overrides = {};
  for (const [key, base] of Object.entries(schemas)) {
    let schema = base;
    while (schema.def?.type === 'default' || schema.def?.type === 'optional') {
      schema = schema.unwrap();
    }
    overrides[key] = schema.describe(describeOverride(key)).optional();
  }
  return overrides;
}

const metadataSchema = z.record(z.string(), z.unknown())
  .describe('Extra metadata merged into the session metadata.')
  .optional();

const jobMetadataSchema = z.record(z.string(), z.unknown())
  .describe('Extra metadata merged into this session metadata.')
  .optional();

const catalogInputSchema = z.object({
  dir: optionalStringSchema('Absolute project directory used to scope config resolution.'),
  section: z
    .enum(['all', 'models', 'agents', 'commands', 'skills', 'mcp'])
    .default('all')
    .describe('Restrict the result to a single catalog section.'),
  provider: optionalStringSchema('Filter models by providerID (e.g. "anthropic").'),
  query: optionalStringSchema(
    'Case-insensitive substring match across ids, names, refs, and descriptions.',
  ),
  format: z
    .enum(['compact', 'full'])
    .default('compact')
    .describe(
      'Catalog output detail. "compact" (default) returns model id/ref plus truncated one-line descriptions; "full" returns the complete normalized records.',
    ),
  verbose: z
    .boolean()
    .default(false)
    .describe('When true, overrides format to "full" and returns verbose catalog fields.'),
});

const runInputSchema = z.object({
  prompt: z.string().min(1).describe('The prompt text to send to the new session.'),
  dir: z.string().min(1).describe('Absolute project directory for the new session.'),
  agent: z
    .string()
    .default('general')
    .describe('OpenCode agent id to run the session with (default "general").'),
  model: optionalStringSchema(
    'Model ref in "provider/model#variant" form (e.g. "provider/model#persistent").',
  ),
  title: z.string().describe('Optional session title.').optional(),
  skills: stringArraySchema('Skill ids to attach to the prompt.').optional(),
  files: stringArraySchema(
    'Local file paths (or file:// URIs) to attach to the prompt.',
  ).optional(),
  agents: stringArraySchema('Agent names to attach as prompt context.').optional(),
  allowAll: z
    .boolean()
    .default(false)
    .describe(
      'Development-only: create the session with blanket permission allow rules. Keep false unless explicitly intended.',
    ),
  ...waitFieldSchemas,
  fallbackModels: fallbackModelsSchema,
  metadata: metadataSchema,
});

const sendInputSchema = z.object({
  sessionID: z.string().min(1).describe('Target OpenCode session id.'),
  prompt: z.string().min(1).describe('Follow-up prompt text.'),
  model: optionalStringSchema(
    'Optional model ref "provider/model#variant" (including #persistent).',
  ),
  delivery: z.enum(['steer', 'queue']).describe('Delivery mode for the prompt.').optional(),
  skills: stringArraySchema('Skill ids to attach.').optional(),
  files: stringArraySchema('Local file paths (or file:// URIs) to attach.').optional(),
  agents: stringArraySchema('Agent names to attach as prompt context.').optional(),
  resume: z.boolean().describe('Whether to resume the session if needed.').optional(),
  ...waitFieldSchemas,
  fallbackModels: fallbackModelsSchema,
});

const commandInputSchema = z.object({
  sessionID: z.string().min(1).describe('Target OpenCode session id.'),
  name: z
    .string()
    .min(1)
    .describe('Command name; a leading "/" is stripped (e.g. "/swarm" -> "swarm").'),
  text: z.string().default('').describe('Optional command arguments / prompt text.'),
  model: optionalStringSchema(
    'Optional model ref "provider/model#variant" (including #persistent).',
  ),
  files: stringArraySchema('Local file paths (or file:// URIs) to attach.').optional(),
  skills: stringArraySchema('Skill ids to attach.').optional(),
  agents: stringArraySchema('Agent names to attach as prompt context.').optional(),
  delivery: z.enum(['steer', 'queue']).describe('Delivery mode for the command.').optional(),
  ...waitFieldSchemas,
  fallbackModels: fallbackModelsSchema,
});

const sessionInputSchema = z.object({
  action: z
    .enum(['status', 'wait', 'messages', 'interrupt', 'approve', 'reject', 'list'])
    .describe('Session management action to perform.'),
  sessionID: optionalStringSchema(
    'Session id (required for every action except "list" and batch "wait").',
  ),
  sessionIDs: stringArraySchema(
    'Session ids for batch action="wait"; when non-empty returns aggregated { results, summary }.',
  ).optional(),
  returnOnFirstDone: z
    .boolean()
    .default(false)
    .describe('For batch action="wait": resolve as soon as the first session settles.'),
  ...waitFieldSchemas,
  limit: z
    .int()
    .min(1)
    .describe('Max messages to return (default 20) or max sessions for "list" (default 20).')
    .optional(),
  cursor: optionalStringSchema('Pagination cursor for "messages" or "list".'),
  order: z
    .enum(['asc', 'desc'])
    .describe('Sort order for "messages" (default "desc") or "list".')
    .optional(),
  requestID: optionalStringSchema(
    'Permission request id for approve/reject. Optional when there is exactly one pending request on the session.',
  ),
  always: z
    .boolean()
    .default(false)
    .describe('For "approve": true replies "always", false replies "once".'),
  resume: z
    .boolean()
    .describe('For "interrupt": whether to resume the session afterwards.')
    .optional(),
  dir: optionalStringSchema('For "list": filter by directory.'),
  search: optionalStringSchema('For "list": search sessions.'),
  archived: z.boolean().describe('For "list": include/exclude archived.').optional(),
  parentID: optionalStringSchema('For "list": filter by parent session id.'),
});

const batchJobSchema = z.object({
  id: z.string().describe('Optional job label (default "job-<n>").').optional(),
  prompt: z.string().min(1).describe('Prompt text for this job.'),
  dir: optionalStringSchema('Absolute project directory (falls back to top-level dir).'),
  agent: optionalStringSchema('Agent id (falls back to top-level agent, default "general").'),
  model: optionalStringSchema(
    'Model ref "provider/model#variant" (falls back to top-level model).',
  ),
  title: z.string().describe('Optional session title.').optional(),
  skills: stringArraySchema('Skill ids to attach.').optional(),
  files: stringArraySchema('Local file paths (or file:// URIs) to attach.').optional(),
  allowAll: z.boolean().describe('Overrides top-level allowAll for this job.').optional(),
  ...perJobOverrides(
    guardSchemas,
    (key) => `Overrides top-level ${key} for this job.`,
  ),
  ...perJobOverrides(limitSchemas),
  ...perJobOverrides(outputSchemas),
  ...perJobOverrides({ fallbackModels: fallbackModelsSchema }),
  metadata: jobMetadataSchema,
});

const batchInputSchema = z.object({
  jobs: z.array(batchJobSchema).min(1).describe('Non-empty array of jobs to launch.'),
  dir: optionalStringSchema('Default absolute project directory for jobs without a dir.'),
  agent: z.string().default('general').describe('Default agent id for jobs.'),
  model: optionalStringSchema('Default model ref for jobs.'),
  allowAll: z.boolean().default(false).describe('Default allowAll flag for jobs.'),
  ...waitFieldSchemas,
  fallbackModels: fallbackModelsSchema,
  returnOnFirstDone: z
    .boolean()
    .default(false)
    .describe(
      'Resolve the batch wait as soon as the first job settles instead of waiting for all jobs.',
    ),
  maxConcurrency: z
    .int()
    .min(1)
    .default(5)
    .describe('Maximum number of jobs launched concurrently (default 5).'),
});

const toInputSchema = (schema) => cleanJsonSchema(z.toJSONSchema(schema, { io: 'input' }));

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
    inputSchema: toInputSchema(catalogInputSchema),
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
    inputSchema: toInputSchema(runInputSchema),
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
    inputSchema: toInputSchema(sendInputSchema),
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
    inputSchema: toInputSchema(commandInputSchema),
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
    inputSchema: toInputSchema(sessionInputSchema),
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
    inputSchema: toInputSchema(batchInputSchema),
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
