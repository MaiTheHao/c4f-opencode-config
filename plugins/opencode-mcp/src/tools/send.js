// opencode_send: follow-up / steer an existing session + event-driven bounded wait.

import {
  buildAgentAttachments,
  buildFileAttachments,
  buildSkillAttachments,
  clampWaitSeconds,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';

const POLICIES = new Set(['ask', 'once', 'always', 'reject']);
const DELIVERIES = new Set(['steer', 'queue']);

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required and must be a non-empty string`);
  }
  return value;
}

function parseBool(value, name, fallback = undefined) {
  if (value === undefined) return fallback;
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

export function parseDelivery(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !DELIVERIES.has(value.trim().toLowerCase())) {
    throw new Error(`delivery must be one of steer, queue (got ${JSON.stringify(value)})`);
  }
  return value.trim().toLowerCase();
}

export async function computeBaseline(bridge, sessionID) {
  let lastCreated = 0;
  if (typeof bridge?.getMessages === 'function') {
    try {
      const msgs = await bridge.getMessages(sessionID, { order: 'desc', limit: 1 });
      const newest = Array.isArray(msgs) ? msgs[0] : null;
      const raw = newest?.time?.created;
      if (typeof raw === 'number' && Number.isFinite(raw)) lastCreated = raw;
      else if (
        typeof raw === 'string' &&
        raw.trim() !== '' &&
        Number.isFinite(Number(raw))
      ) {
        lastCreated = Number(raw);
      }
    } catch {
      lastCreated = 0;
    }
  }
  return Math.max(Date.now(), lastCreated + 1);
}

export default async function sendTool(args = {}, context = {}) {
  const bridge = context?.bridge;
  if (!bridge || typeof bridge !== 'object') throw new Error('OpenCode bridge is unavailable');
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

  const sessionID = requireNonEmptyString(a.sessionID, 'sessionID');
  const prompt = requireNonEmptyString(a.prompt, 'prompt');
  const delivery = parseDelivery(a.delivery);
  const files = buildFileAttachments(parseList(a.files, 'files'));
  const skills = buildSkillAttachments(parseList(a.skills, 'skills'));
  const agents = buildAgentAttachments(parseList(a.agents, 'agents'));
  const resume = parseBool(a.resume, 'resume', undefined);
  const waitSeconds = parseWaitSeconds(a.waitSeconds, context);
  const permissionPolicy = parsePolicy(a.permissionPolicy);

  const baseline = await computeBaseline(bridge, sessionID);

  const promptPayload = { text: prompt };
  if (files.length) promptPayload.files = files;
  if (skills.length) promptPayload.skills = skills;
  if (agents.length) promptPayload.agents = agents;
  if (delivery !== undefined) promptPayload.delivery = delivery;
  if (resume !== undefined) promptPayload.resume = resume;

  const item = await bridge.promptSession(sessionID, promptPayload);
  const itemCreated = item?.time?.created;
  const since =
    itemCreated !== undefined && itemCreated !== null ? itemCreated : baseline;

  const result = await waitForSessions({
    bridge,
    sessionIDs: [sessionID],
    sinceBySession: { [sessionID]: since },
    waitSeconds,
    permissionPolicy,
    onProgress: context?.onProgress,
    signal: context?.signal,
  });

  const payload = {
    sessionID,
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
  if (resume !== undefined) payload.resume = resume;

  return toolResult(payload, result.status === 'error');
}
