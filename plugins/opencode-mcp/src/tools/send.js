// opencode_send: follow-up / steer an existing session + event-driven bounded wait.

import {
  buildAgentAttachments,
  buildFileAttachments,
  buildSkillAttachments,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';
import { parseOutputOptions, applyOutputFormatting } from '../output-formatter.js';
import { getApprovedPermissions } from '../session-telemetry.js';
import { classifyQuotaError } from '../quota-handler.js';
import {
  buildQuotaFailurePayload,
  buildSessionEnrichment,
  copyExtraFields,
  parseBool,
  parseLimitOptions,
  parseList,
  parsePolicy,
  parseWaitSeconds,
  requireNonEmptyString,
  sessionDir,
} from './shared.js';

const DELIVERIES = new Set(['steer', 'queue']);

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
  const limits = parseLimitOptions(a);
  const outputOptions = parseOutputOptions(a);

  const baseline = await computeBaseline(bridge, sessionID);

  const promptPayload = { text: prompt };
  if (files.length) promptPayload.files = files;
  if (skills.length) promptPayload.skills = skills;
  if (agents.length) promptPayload.agents = agents;
  if (delivery !== undefined) promptPayload.delivery = delivery;
  if (resume !== undefined) promptPayload.resume = resume;

  let item;
  try {
    item = await bridge.promptSession(sessionID, promptPayload);
  } catch (err) {
    const info = classifyQuotaError(err);
    if (info.isQuotaError) {
      const payload = buildQuotaFailurePayload(info, {
        sessionID,
        approvedPermissions: getApprovedPermissions(sessionID),
      });
      return toolResult(applyOutputFormatting(payload, outputOptions), true);
    }
    throw err;
  }
  const itemCreated = item?.time?.created;
  const since =
    itemCreated !== undefined && itemCreated !== null ? itemCreated : baseline;

  const result = await waitForSessions({
    bridge,
    sessionIDs: [sessionID],
    sinceBySession: { [sessionID]: since },
    waitSeconds,
    permissionPolicy,
    limits,
    onProgress: context?.onProgress,
    signal: context?.signal,
  });

  const enrichment = await buildSessionEnrichment(bridge, sessionID, {
    dir: sessionDir(sessionID),
    fallbackElapsedMs: result.elapsedMs ?? 0,
    status: result.status,
    approvedPermissions: result.approvedPermissions,
  });

  const payload = {
    sessionID,
    status: result.status,
    elapsedMs: result.elapsedMs ?? 0,
    totalElapsedMs: enrichment.totalElapsedMs,
    toolCallCount: enrichment.toolCallCount,
    tokenUsage: enrichment.tokenUsage,
    changedFiles: enrichment.changedFiles,
    approvedPermissions: enrichment.approvedPermissions,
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
  copyExtraFields(payload, result);
  if (delivery !== undefined) payload.delivery = delivery;
  if (resume !== undefined) payload.resume = resume;

  return toolResult(
    applyOutputFormatting(payload, outputOptions),
    result.status === 'error',
  );
}
