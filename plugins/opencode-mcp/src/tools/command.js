// opencode_command: invoke a registered OpenCode slash command + bounded wait.

import {
  buildAgentAttachments,
  buildFileAttachments,
  buildSkillAttachments,
  clampWaitSeconds,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';
import { computeBaseline, parseDelivery } from './send.js';

const POLICIES = new Set(['ask', 'once', 'always', 'reject']);

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required and must be a non-empty string`);
  }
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

export default async function commandTool(args = {}, context = {}) {
  const bridge = context?.bridge;
  if (!bridge || typeof bridge !== 'object') throw new Error('OpenCode bridge is unavailable');
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

  const sessionID = requireNonEmptyString(a.sessionID, 'sessionID');
  const rawName = requireNonEmptyString(a.name, 'name');
  const name = rawName.trim().replace(/^\/+/, '');
  if (!name) throw new Error('name must include a command name after "/"');

  let text = '';
  if (a.text !== undefined && a.text !== null) {
    if (typeof a.text !== 'string') throw new Error('text must be a string');
    text = a.text;
  }
  const files = buildFileAttachments(parseList(a.files, 'files'));
  const skills = buildSkillAttachments(parseList(a.skills, 'skills'));
  const agents = buildAgentAttachments(parseList(a.agents, 'agents'));
  const delivery = parseDelivery(a.delivery);
  const waitSeconds = parseWaitSeconds(a.waitSeconds, context);
  const permissionPolicy = parsePolicy(a.permissionPolicy);

  const baseline = await computeBaseline(bridge, sessionID);

  const commandPayload = { name, text };
  if (files.length) commandPayload.files = files;
  if (skills.length) commandPayload.skills = skills;
  if (agents.length) commandPayload.agents = agents;
  if (delivery !== undefined) commandPayload.delivery = delivery;

  await bridge.commandSession(sessionID, commandPayload);

  const result = await waitForSessions({
    bridge,
    sessionIDs: [sessionID],
    sinceBySession: { [sessionID]: baseline },
    waitSeconds,
    permissionPolicy,
    onProgress: context?.onProgress,
    signal: context?.signal,
  });

  const payload = {
    sessionID,
    command: name,
    status: result.status,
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
  if (delivery !== undefined) payload.delivery = delivery;

  return toolResult(payload, result.status === 'error');
}
