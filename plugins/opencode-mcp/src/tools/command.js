// opencode_command: invoke a registered OpenCode slash command + bounded wait.

import {
  buildAgentAttachments,
  buildFileAttachments,
  buildSkillAttachments,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';
import { computeBaseline, parseDelivery } from './send.js';
import { parseOutputOptions, applyOutputFormatting } from '../output-formatter.js';
import { getApprovedPermissions } from '../session-telemetry.js';
import { classifyQuotaError } from '../quota-handler.js';
import {
  buildQuotaFailurePayload,
  buildSessionEnrichment,
  copyExtraFields,
  parseLimitOptions,
  parseList,
  parsePolicy,
  parseWaitSeconds,
  requireNonEmptyString,
  sessionDir,
} from './shared.js';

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
  const limits = parseLimitOptions(a);
  const outputOptions = parseOutputOptions(a);

  const baseline = await computeBaseline(bridge, sessionID);

  const commandPayload = { name, text };
  if (files.length) commandPayload.files = files;
  if (skills.length) commandPayload.skills = skills;
  if (agents.length) commandPayload.agents = agents;
  if (delivery !== undefined) commandPayload.delivery = delivery;

  try {
    await bridge.commandSession(sessionID, commandPayload);
  } catch (err) {
    const info = classifyQuotaError(err);
    if (info.isQuotaError) {
      const payload = buildQuotaFailurePayload(info, {
        sessionID,
        command: name,
        approvedPermissions: getApprovedPermissions(sessionID),
      });
      return toolResult(applyOutputFormatting(payload, outputOptions), true);
    }
    throw err;
  }

  const result = await waitForSessions({
    bridge,
    sessionIDs: [sessionID],
    sinceBySession: { [sessionID]: baseline },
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
    command: name,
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

  return toolResult(
    applyOutputFormatting(payload, outputOptions),
    result.status === 'error',
  );
}
