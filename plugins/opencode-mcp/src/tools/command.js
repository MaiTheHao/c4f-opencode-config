// opencode_command: invoke a registered OpenCode slash command + bounded wait.

import {
  buildAgentAttachments,
  buildFileAttachments,
  buildSkillAttachments,
  parseModel,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';
import { computeBaseline, parseDelivery } from './send.js';
import { parseOutputOptions, applyOutputFormatting } from '../output-formatter.js';
import { createPermissionEvaluator } from '../permission-guard.js';
import {
  getApprovedPermissions,
  recordSessionGuard,
} from '../session-telemetry.js';
import {
  classifyQuotaError,
  clearModelCooldown,
  parseFallbackModels,
  recordModelCooldown,
} from '../quota-handler.js';
import {
  applyModelSwitch,
  buildQuotaFailurePayload,
  buildSessionEnrichment,
  copyExtraFields,
  createCandidateState,
  markCandidateFailed,
  nextCandidate,
  parseLimitOptions,
  parseList,
  parsePolicy,
  parseWaitSeconds,
  requireNonEmptyString,
  resolveSessionGuard,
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
  const guard = resolveSessionGuard(sessionID, a);
  recordSessionGuard(sessionID, guard);
  const permissionEvaluator = createPermissionEvaluator(guard, {
    dir: sessionDir(sessionID),
    fallbackPolicy: permissionPolicy,
  });

  const modelArg = a.model === undefined || a.model === null ? null : a.model;
  if (modelArg !== null) parseModel(modelArg);
  const fallbackModels = parseFallbackModels(a.fallbackModels, 'fallbackModels');

  const commandPayload = { name, text };
  if (files.length) commandPayload.files = files;
  if (skills.length) commandPayload.skills = skills;
  if (agents.length) commandPayload.agents = agents;
  if (delivery !== undefined) commandPayload.delivery = delivery;

  const candidateState = createCandidateState(modelArg, fallbackModels);
  const fallbackAttempts = candidateState.attempts;

  const quotaFailure = (info, extra = {}) => {
    const payload = buildQuotaFailurePayload(info, {
      sessionID,
      command: name,
      approvedPermissions: getApprovedPermissions(sessionID),
      ...extra,
    });
    if (fallbackAttempts.length > 0) {
      payload.fallbackUsed = true;
      payload.fallbackAttempts = fallbackAttempts.map((entry) => ({ ...entry }));
    }
    return toolResult(applyOutputFormatting(payload, outputOptions), true);
  };

  for (;;) {
    const next = nextCandidate(candidateState);
    if (!next) break;
    const { candidate, canon } = next;

    let baseline;
    try {
      if (candidate.ref) await applyModelSwitch(bridge, sessionID, candidate.ref);
      baseline = await computeBaseline(bridge, sessionID);
    } catch (err) {
      const info = classifyQuotaError(err);
      if (info.isQuotaError) {
        fallbackAttempts.push({
          model: candidate.raw ?? null,
          sessionID,
          error: info.message,
          errorCode: info.kind,
          retryAfterSeconds: info.retryAfterSeconds,
        });
        markCandidateFailed(candidateState, canon);
        if (candidateState.candidateIdx < candidateState.candidates.length) continue;
        if (candidate.raw) {
          recordModelCooldown(candidate.raw, {
            retryAfterSeconds: info.retryAfterSeconds,
            kind: info.kind,
          });
        }
        return quotaFailure(info, { model: candidate.raw ?? null, error: info.message });
      }
      throw err;
    }

    try {
      await bridge.commandSession(sessionID, commandPayload);
    } catch (err) {
      const info = classifyQuotaError(err);
      if (info.isQuotaError) {
        fallbackAttempts.push({
          model: candidate.raw ?? null,
          sessionID,
          error: info.message,
          errorCode: info.kind,
          retryAfterSeconds: info.retryAfterSeconds,
        });
        markCandidateFailed(candidateState, canon);
        if (candidateState.candidateIdx < candidateState.candidates.length) continue;
        if (candidate.raw) {
          recordModelCooldown(candidate.raw, {
            retryAfterSeconds: info.retryAfterSeconds,
            kind: info.kind,
          });
        }
        return quotaFailure(info, { model: candidate.raw ?? null, error: info.message });
      }
      throw err;
    }

    const result = await waitForSessions({
      bridge,
      sessionIDs: [sessionID],
      sinceBySession: { [sessionID]: baseline },
      waitSeconds,
      permissionPolicy,
      permissionEvaluator,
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
    if (candidate.raw !== null) payload.model = candidate.raw;
    if (result.outcome !== undefined) payload.outcome = result.outcome;
    copyExtraFields(payload, result);
    if (delivery !== undefined) payload.delivery = delivery;

    if (result.quotaExceeded) {
      const classified = classifyQuotaError(result.error ?? result);
      const info = {
        isQuotaError: true,
        kind: result.errorCode ?? classified.kind ?? 'quota_exceeded',
        retryAfterSeconds:
          result.retryAfterSeconds ?? classified.retryAfterSeconds ?? null,
        message: result.error ?? classified.message,
      };
      const quotaModel = candidate.raw ?? payload.model ?? null;
      fallbackAttempts.push({
        model: quotaModel,
        sessionID,
        error: result.error ?? info.message,
        errorCode: info.kind,
        retryAfterSeconds: info.retryAfterSeconds,
      });
      markCandidateFailed(candidateState, canon);
      if (candidateState.candidateIdx < candidateState.candidates.length) continue;
      if (quotaModel) {
        recordModelCooldown(quotaModel, {
          retryAfterSeconds: info.retryAfterSeconds,
          kind: info.kind,
        });
      }
      return quotaFailure(info, { model: candidate.raw ?? null, error: result.error ?? info.message });
    }

    if (candidate.raw) clearModelCooldown(candidate.raw);
    if (fallbackAttempts.length > 0) {
      payload.fallbackUsed = true;
      payload.fallbackAttempts = fallbackAttempts.map((entry) => ({ ...entry }));
    }
    return toolResult(
      applyOutputFormatting(payload, outputOptions),
      result.status === 'error',
    );
  }

  throw new Error('commandTool exhausted model candidates without a result');
}
