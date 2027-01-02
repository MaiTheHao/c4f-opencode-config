// opencode_run: create session + send prompt + event-driven bounded wait.

import path from 'node:path';
import {
  buildAgentAttachments,
  buildFileAttachments,
  buildSkillAttachments,
  formatModel,
  parseModel,
  toolResult,
  waitForSessions,
} from '../wait-engine.js';
import {
  buildSessionPermissions,
  createPermissionEvaluator,
  parseGuardOptions,
} from '../permission-guard.js';
import { recordSessionGuard, recordSessionStart } from '../session-telemetry.js';import { parseOutputOptions, applyOutputFormatting } from '../output-formatter.js';
import {
  buildQuotaHint,
  classifyQuotaError,
  clearModelCooldown,
  parseFallbackModels,
} from '../quota-handler.js';
import {
  buildQuotaFailurePayload,
  buildSessionEnrichment,
  copyExtraFields,
  createCandidateState,
  interruptOrphanedSession,
  markCandidateFailed,
  nextCandidate,
  optionalString,
  parseBool,
  parseLimitOptions,
  parseList,
  parsePolicy,
  parseWaitSeconds,
  requireNonEmptyString,
} from './shared.js';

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
  const guard = parseGuardOptions(a, { allowAll });
  const limits = parseLimitOptions(a);
  const outputOptions = parseOutputOptions(a);
  const fallbackModels = parseFallbackModels(a.fallbackModels, 'fallbackModels');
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
    guard,
    maxRunSeconds: limits.maxRunSeconds,
    idleTimeoutSeconds: limits.idleTimeoutSeconds,
    maxSteps: limits.maxSteps,
    outputOptions,
    fallbackModels,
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
    guard,
    maxRunSeconds,
    idleTimeoutSeconds,
    maxSteps,
    outputOptions,
    fallbackModels,
    metadata,
  } = parsed;

  const buildCreatePayload = (candidateRef) => {
    const createPayload = {
      agent,
      location: { directory: dir },
      metadata: { origin: 'opencode-mcp', ...metadata },
    };
    if (title !== undefined) createPayload.title = title;
    if (candidateRef) createPayload.model = candidateRef;
    if (allowAll) {
      createPayload.permissions = [{ action: '*', resource: '*', effect: 'allow' }];
    } else {
      const guardPermissions = buildSessionPermissions(guard, dir);
      if (guardPermissions) createPayload.permissions = guardPermissions;
    }
    return createPayload;
  };

  const promptPayload = { text: prompt };
  if (files.length) promptPayload.files = files;
  if (skills.length) promptPayload.skills = skills;
  if (agents.length) promptPayload.agents = agents;

  const executeAttempt = async (candidate) => {
    let session;
    try {
      session = await bridge.createSession(buildCreatePayload(candidate.ref));
    } catch (err) {
      const info = classifyQuotaError(err);
      if (info.isQuotaError) {
        return {
          quota: true,
          info,
          sessionID: null,
          startedAt: Date.now(),
          modelOut: candidate.raw ?? null,
          agentOut: agent,
          error: info.message,
          approvedPermissions: [],
        };
      }
      throw err;
    }
    const rawSid = session?.id ?? session?.sessionID;
    if (rawSid === undefined || rawSid === null || rawSid === '') {
      throw new Error('createSession did not return a session id');
    }
    const sessionID = String(rawSid);
    const sessionModel =
      session?.model && typeof session.model === 'object' ? formatModel(session.model) : null;
    const modelOut = candidate.raw ?? sessionModel;
    const agentOut =
      typeof session?.agent === 'string' && session.agent ? session.agent : agent;
    const startedAt = Date.now();
    recordSessionStart(sessionID, {
      startedAt,
      dir,
      agent: agentOut,
      model: modelOut,
      title: title ?? (typeof session?.title === 'string' ? session.title : null),
      label: null,
    });
    recordSessionGuard(sessionID, guard);

    let item;
    try {
      item = await bridge.promptSession(sessionID, promptPayload);
    } catch (err) {
      const info = classifyQuotaError(err);
      if (info.isQuotaError) {
        return {
          quota: true,
          info,
          sessionID,
          startedAt,
          session,
          modelOut,
          agentOut,
          error: info.message,
          approvedPermissions: [],
        };
      }
      throw err;
    }
    const itemCreated = item?.time?.created;
    const since =
      itemCreated !== undefined && itemCreated !== null ? itemCreated : Date.now();

    const result = await waitForSessions({
      bridge,
      sessionIDs: [sessionID],
      sinceBySession: { [sessionID]: since },
      waitSeconds,
      permissionPolicy,
      permissionEvaluator: createPermissionEvaluator(guard, {
        dir,
        fallbackPolicy: permissionPolicy,
      }),
      limits: { maxRunSeconds, idleTimeoutSeconds, maxSteps },
      onProgress: context?.onProgress,
      signal: context?.signal,
    });

    const enrichment = await buildSessionEnrichment(bridge, sessionID, {
      dir,
      session,
      fallbackElapsedMs: result.elapsedMs ?? 0,
      status: result.status,
      approvedPermissions: result.approvedPermissions,
    });
    const { approvedPermissions } = enrichment;
    const finishedAt = enrichment.finishedAt;

    const payload = {
      sessionID,
      status: result.status,
      directory: dir,
      agent: agentOut,
      model: modelOut,
      startedAt,
      finishedAt,
      elapsedMs: result.elapsedMs ?? 0,
      totalElapsedMs: enrichment.totalElapsedMs,
      toolCallCount: enrichment.toolCallCount,
      tokenUsage: enrichment.tokenUsage,
      changedFiles: enrichment.changedFiles,
      approvedPermissions,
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

    if (result.quotaExceeded) {
      const classified = classifyQuotaError(result.error ?? result);
      const info = {
        isQuotaError: true,
        kind: result.errorCode ?? classified.kind ?? 'quota_exceeded',
        retryAfterSeconds:
          result.retryAfterSeconds ?? classified.retryAfterSeconds ?? null,
        message: result.error ?? classified.message,
      };
      return {
        quota: true,
        info,
        sessionID,
        startedAt,
        session,
        modelOut,
        agentOut,
        error: result.error ?? info.message,
        payload,
        approvedPermissions,
      };
    }

    return {
      quota: false,
      payload,
      status: result.status,
      sessionID,
      startedAt,
      modelOut,
      agentOut,
    };
  };

  const candidateState = createCandidateState(modelArg, fallbackModels);
  const fallbackAttempts = candidateState.attempts;

  for (;;) {
    const next = nextCandidate(candidateState);
    if (!next) break;
    const { candidate, canon } = next;

    const out = await executeAttempt(candidate);
    if (!out.quota) {
      if (canon) candidateState.tried.add(canon);
      if (candidate.raw) clearModelCooldown(candidate.raw);
      const payload = out.payload;
      if (fallbackAttempts.length > 0) {
        payload.fallbackUsed = true;
        payload.fallbackAttempts = fallbackAttempts.map((a) => ({ ...a }));
      }
      return toolResult(
        applyOutputFormatting(payload, outputOptions),
        out.status === 'error',
      );
    }

    if (fallbackModels.length > 0) {
      fallbackAttempts.push({
        model: candidate.raw ?? out.modelOut ?? null,
        sessionID: out.sessionID ?? null,
        error: out.error ?? out.info.message,
        errorCode: out.info.kind,
        retryAfterSeconds: out.info.retryAfterSeconds,
      });
    }

    markCandidateFailed(candidateState, canon);
    const hasMore = candidateState.candidateIdx < candidateState.candidates.length;
    if (hasMore) {
      if (fallbackModels.length > 0) {
        interruptOrphanedSession(bridge, out.sessionID);
      }
      continue;
    }

    const now = Date.now();
    const failurePayload = out.payload
      ? { ...out.payload }
      : buildQuotaFailurePayload(out.info, {
          sessionID: out.sessionID ?? null,
          directory: dir,
          agent: out.agentOut ?? agent,
          model: candidate.raw ?? out.modelOut ?? null,
          startedAt: out.startedAt ?? now,
          finishedAt: now,
          elapsedMs:
            out.startedAt !== undefined ? Math.max(0, now - out.startedAt) : 0,
          totalElapsedMs:
            out.startedAt !== undefined ? Math.max(0, now - out.startedAt) : 0,
          approvedPermissions: out.approvedPermissions ?? [],
          error: out.error ?? out.info.message,
        });
    failurePayload.status = 'failed';
    failurePayload.quotaExceeded = true;
    failurePayload.errorCode = out.info.kind;
    failurePayload.retryAfterSeconds = out.info.retryAfterSeconds;
    failurePayload.hint = buildQuotaHint(out.info);
    if (fallbackAttempts.length > 0) {
      failurePayload.fallbackAttempts = fallbackAttempts.map((a) => ({ ...a }));
    }
    if (failurePayload.finishedAt === null || failurePayload.finishedAt === undefined) {
      failurePayload.finishedAt = now;
    }
    return toolResult(
      applyOutputFormatting(failurePayload, outputOptions),
      true,
    );
  }
  throw new Error('runTool exhausted model candidates without a result');
}
