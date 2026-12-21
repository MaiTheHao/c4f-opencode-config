// opencode_run: create session + send prompt + event-driven bounded wait.

import path from 'node:path';
import {
  buildAgentAttachments,
  buildFileAttachments,
  buildSkillAttachments,
  clampWaitSeconds,
  formatModel,
  parseModel,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';

const POLICIES = new Set(['ask', 'once', 'always', 'reject']);

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required and must be a non-empty string`);
  }
  return value;
}

function optionalString(value, name) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
}

function parseBool(value, name, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`);
  return value;
}

function parseList(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  return value;
}

function parseWaitSeconds(value, context) {
  if (value === undefined) {
    const fallback = context?.config?.defaultWaitSeconds;
    return clampWaitSeconds(fallback, 45);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('waitSeconds must be a number');
  }
  return clampWaitSeconds(value, 45);
}

function parsePolicy(value) {
  if (value === undefined || value === null) return 'ask';
  if (typeof value !== 'string') {
    throw new Error('permissionPolicy must be one of ask, once, always, reject');
  }
  const v = value.trim().toLowerCase();
  if (!POLICIES.has(v)) {
    throw new Error(
      `permissionPolicy must be one of ask, once, always, reject (got ${JSON.stringify(value)})`,
    );
  }
  return v;
}

export function validateRunArgs(args = {}, context = {}) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const prompt = requireNonEmptyString(a.prompt, 'prompt');
  const dir = requireNonEmptyString(a.dir, 'dir');
  if (!path.isAbsolute(dir)) {
    throw new Error(`dir must be an absolute path (got ${JSON.stringify(dir)})`);
  }
  let agent = optionalString(a.agent, 'agent');
  if (agent === undefined || agent === '') agent = 'general';
  const modelRef = a.model === undefined || a.model === null ? null : parseModel(a.model);
  const titleRaw = optionalString(a.title, 'title');
  const title = titleRaw ? titleRaw : undefined;
  const files = buildFileAttachments(parseList(a.files, 'files'));
  const skills = buildSkillAttachments(parseList(a.skills, 'skills'));
  const agents = buildAgentAttachments(parseList(a.agents, 'agents'));
  const allowAll = parseBool(a.allowAll, 'allowAll', false);
  const waitSeconds = parseWaitSeconds(a.waitSeconds, context);
  const permissionPolicy = parsePolicy(a.permissionPolicy);
  let metadata = {};
  if (a.metadata !== undefined && a.metadata !== null) {
    if (typeof a.metadata !== 'object' || Array.isArray(a.metadata)) {
      throw new Error('metadata must be an object');
    }
    metadata = { ...a.metadata };
  }
  return {
    prompt,
    dir,
    agent,
    modelArg: typeof a.model === 'string' && a.model ? a.model : null,
    modelRef,
    title,
    files,
    skills,
    agents,
    allowAll,
    waitSeconds,
    permissionPolicy,
    metadata,
  };
}

export default async function runTool(args = {}, context = {}) {
  const bridge = context?.bridge;
  if (!bridge || typeof bridge !== 'object') throw new Error('OpenCode bridge is unavailable');
  const parsed = validateRunArgs(args, context);
  const {
    prompt,
    dir,
    agent,
    modelArg,
    modelRef,
    title,
    files,
    skills,
    agents,
    allowAll,
    waitSeconds,
    permissionPolicy,
    metadata,
  } = parsed;

  const createPayload = {
    agent,
    location: { directory: dir },
    metadata: { origin: 'opencode-mcp', ...metadata },
  };
  if (title !== undefined) createPayload.title = title;
  if (modelRef) createPayload.model = modelRef;
  if (allowAll) {
    createPayload.permissions = [{ action: '*', resource: '*', effect: 'allow' }];
  }

  const session = await bridge.createSession(createPayload);
  const rawSid = session?.id ?? session?.sessionID;
  if (rawSid === undefined || rawSid === null || rawSid === '') {
    throw new Error('createSession did not return a session id');
  }
  const sessionID = String(rawSid);

  const promptPayload = { text: prompt };
  if (files.length) promptPayload.files = files;
  if (skills.length) promptPayload.skills = skills;
  if (agents.length) promptPayload.agents = agents;

  const item = await bridge.promptSession(sessionID, promptPayload);
  const itemCreated = item?.time?.created;
  const since =
    itemCreated !== undefined && itemCreated !== null ? itemCreated : Date.now();

  const result = await waitForSessions({
    bridge,
    sessionIDs: [sessionID],
    sinceBySession: { [sessionID]: since },
    waitSeconds,
    permissionPolicy,
    onProgress: context?.onProgress,
    signal: context?.signal,
  });

  const sessionModel =
    session?.model && typeof session.model === 'object' ? formatModel(session.model) : null;
  const modelOut = modelArg ?? sessionModel;
  const agentOut =
    typeof session?.agent === 'string' && session.agent ? session.agent : agent;

  const payload = {
    sessionID,
    status: result.status,
    directory: dir,
    agent: agentOut,
    model: modelOut,
    elapsedMs: result.elapsedMs ?? 0,
    text: result.text ?? '',
    lastMessageID: result.lastMessageID ?? null,
    pendingPermissions: Array.isArray(result.pendingPermissions)
      ? result.pendingPermissions
      : [],
    error: result.error ?? null,
    hint: result.hint ?? null,
    lastActivity: result.lastActivity ?? null,
  };
  if (result.outcome !== undefined) payload.outcome = result.outcome;

  return toolResult(payload, result.status === 'error');
}
