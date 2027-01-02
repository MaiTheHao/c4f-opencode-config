// opencode_batch: parallel fan-out of jobs + bounded wait across all sessions.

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
import {
  recordApprovedPermissions,
  recordSessionGuard,
  recordSessionStart,
} from '../session-telemetry.js';
import { parseOutputOptions, applyOutputFormatting } from '../output-formatter.js';
import {
  classifyQuotaError,
  clearModelCooldown,
  parseFallbackModels,
} from '../quota-handler.js';
import {
  buildQuotaFailurePayload,
  buildSessionEnrichment,
  canonicalModelRef,
  copyExtraFields,
  createCandidateState,
  interruptOrphanedSession,
  markCandidateFailed,
  mergeLimitOptions,
  nextCandidate,
  parseBool,
  parseLimitOptions,
  parseList,
  parsePolicy,
  parseWaitSeconds,
  requireNonEmptyString,
} from './shared.js';

const GUARD_KEYS = [
  'readOnly',
  'permissionProfile',
  'allowedTools',
  'allowedWritePaths',
  'commandAllowlist',
];

function mergeGuardArgs(topArgs, job) {
  const merged = {};
  for (const key of GUARD_KEYS) {
    if (topArgs[key] !== undefined && topArgs[key] !== null) merged[key] = topArgs[key];
  }
  for (const key of GUARD_KEYS) {
    if (job[key] !== undefined && job[key] !== null) merged[key] = job[key];
  }
  return merged;
}

function mergeOutputArgs(topArgs, job) {
  const merged = {};
  if (topArgs.outputFormat !== undefined) merged.outputFormat = topArgs.outputFormat;
  if (topArgs.maxTextChars !== undefined) merged.maxTextChars = topArgs.maxTextChars;
  if (job.outputFormat !== undefined) merged.outputFormat = job.outputFormat;
  if (job.maxTextChars !== undefined) merged.maxTextChars = job.maxTextChars;
  return merged;
}

function parseMaxConcurrency(value, fallback = 5) {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 1
  ) {
    throw new Error('maxConcurrency must be a positive integer');
  }
  return value;
}

function validateBatchArgs(args = {}, context = {}) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (!Array.isArray(a.jobs) || a.jobs.length === 0) {
    throw new Error('jobs must be a non-empty array');
  }

  let topDir;
  if (a.dir !== undefined && a.dir !== null) {
    if (typeof a.dir !== 'string' || a.dir.trim() === '') {
      throw new Error('dir must be a non-empty string');
    }
    topDir = a.dir;
  }
  let topAgent = 'general';
  if (a.agent !== undefined && a.agent !== null && a.agent !== '') {
    if (typeof a.agent !== 'string') throw new Error('agent must be a string');
    topAgent = a.agent;
  }
  let topModel;
  if (a.model !== undefined && a.model !== null && a.model !== '') {
    if (typeof a.model !== 'string') {
      throw new Error('model must be a provider/model#variant string');
    }
    parseModel(a.model);
    topModel = a.model;
  }
  const topAllowAll = parseBool(a.allowAll, 'allowAll', false);
  const waitSeconds = parseWaitSeconds(a.waitSeconds, context);
  const permissionPolicy = parsePolicy(a.permissionPolicy);
  const maxConcurrency = parseMaxConcurrency(a.maxConcurrency, 5);
  // Validate top-level guard/timeout/output options eagerly.
  parseGuardOptions(a, { allowAll: topAllowAll });
  const topLimits = parseLimitOptions(a);
  const topOutputOptions = parseOutputOptions(a);
  const returnOnFirstDone = parseBool(a.returnOnFirstDone, 'returnOnFirstDone', false);
  const topFallbackModels = parseFallbackModels(a.fallbackModels, 'fallbackModels');

  const jobs = a.jobs.map((job, i) => {
    if (!job || typeof job !== 'object' || Array.isArray(job)) {
      throw new Error(`jobs[${i}] must be an object`);
    }
    let label;
    if (job.id !== undefined && job.id !== null && String(job.id) !== '') {
      if (typeof job.id !== 'string' && typeof job.id !== 'number') {
        throw new Error(`jobs[${i}].id must be a string or number`);
      }
      label = String(job.id);
    } else {
      label = `job-${i + 1}`;
    }
    const prompt = requireNonEmptyString(job.prompt, `jobs[${i}].prompt`);
    const dirRaw = job.dir ?? topDir;
    const dir = requireNonEmptyString(dirRaw, `jobs[${i}].dir`);
    if (!path.isAbsolute(dir)) {
      throw new Error(
        `jobs[${i}].dir must be an absolute path (got ${JSON.stringify(dir)})`,
      );
    }
    let agent = topAgent;
    if (job.agent !== undefined && job.agent !== null && job.agent !== '') {
      if (typeof job.agent !== 'string') throw new Error(`jobs[${i}].agent must be a string`);
      agent = job.agent;
    }
    const modelRaw =
      job.model !== undefined && job.model !== null ? job.model : topModel;
    let modelRef = null;
    if (modelRaw !== undefined && modelRaw !== null) {
      if (typeof modelRaw !== 'string' || modelRaw === '') {
        throw new Error(
          `jobs[${i}].model must be a provider/model#variant string`,
        );
      }
      modelRef = parseModel(modelRaw);
    }
    let title;
    if (job.title !== undefined && job.title !== null) {
      if (typeof job.title !== 'string') throw new Error(`jobs[${i}].title must be a string`);
      if (job.title !== '') title = job.title;
    }
    const files = buildFileAttachments(parseList(job.files, `jobs[${i}].files`));
    const skills = buildSkillAttachments(parseList(job.skills, `jobs[${i}].skills`));
    const agents = buildAgentAttachments(parseList(job.agents, `jobs[${i}].agents`));
    let allowAll = topAllowAll;
    if (job.allowAll !== undefined && job.allowAll !== null) {
      if (typeof job.allowAll !== 'boolean') {
        throw new Error(`jobs[${i}].allowAll must be a boolean`);
      }
      allowAll = job.allowAll;
    }
    let metadata = {};
    if (job.metadata !== undefined && job.metadata !== null) {
      if (typeof job.metadata !== 'object' || Array.isArray(job.metadata)) {
        throw new Error(`jobs[${i}].metadata must be an object`);
      }
      metadata = { ...job.metadata };
    }
    const guard = parseGuardOptions(mergeGuardArgs(a, job), { allowAll });
    const limits = mergeLimitOptions(topLimits, job);
    const outputOptions =
      job.outputFormat !== undefined || job.maxTextChars !== undefined
        ? parseOutputOptions(mergeOutputArgs(a, job))
        : topOutputOptions;
    const fallbackModels =
      job.fallbackModels !== undefined
        ? parseFallbackModels(job.fallbackModels, `jobs[${i}].fallbackModels`)
        : topFallbackModels;
    return {
      idx: i,
      label,
      prompt,
      dir,
      agent,
      modelRaw: modelRaw ?? null,
      modelRef,
      title,
      files,
      skills,
      agents,
      allowAll,
      guard,
      limits,
      outputOptions,
      fallbackModels,
      metadata,
    };
  });

  return {
    jobs,
    waitSeconds,
    permissionPolicy,
    maxConcurrency,
    returnOnFirstDone,
    topLimits,
    topOutputOptions,
  };
}

export default async function batchTool(args = {}, context = {}) {
  const bridge = context?.bridge;
  if (!bridge || typeof bridge !== 'object') throw new Error('OpenCode bridge is unavailable');
  const {
    jobs,
    waitSeconds,
    permissionPolicy,
    maxConcurrency,
    returnOnFirstDone,
    topLimits,
    topOutputOptions,
  } = validateBatchArgs(args, context);

  const startTime = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startTime);
  const results = new Array(jobs.length).fill(null);
  const launched = [];
  let nextIndex = 0;

  const createState = (desc) => ({
    ...createCandidateState(desc.modelRaw, desc.fallbackModels),
    attempts: [],
    usedFallback: false,
  });

  const baseLaunchResult = (desc, overrides = {}) => ({
    id: desc.label,
    label: desc.label,
    sessionID: null,
    status: 'error',
    directory: desc.dir,
    agent: desc.agent,
    model: desc.modelRaw ?? null,
    title: desc.title ?? null,
    startedAt: null,
    finishedAt: null,
    elapsedMs: elapsed(),
    totalElapsedMs: elapsed(),
    toolCallCount: 0,
    tokenUsage: null,
    changedFiles: [],
    approvedPermissions: [],
    text: '',
    lastMessageID: null,
    pendingPermissions: [],
    error: null,
    hint: null,
    lastActivity: null,
    ...overrides,
  });

  const finalizeQuotaLaunchFailure = (desc, out, state) => {
    const now = Date.now();
    const el = elapsed();
    const payload = baseLaunchResult(
      desc,
      buildQuotaFailurePayload(out.info, {
        sessionID: out.sessionID ?? null,
        agent: out.agentOut ?? desc.agent,
        model: out.modelOut ?? desc.modelRaw ?? null,
        startedAt: out.startedAt ?? now,
        finishedAt: now,
        elapsedMs: el,
        totalElapsedMs: el,
        error: out.error ?? out.info.message,
      }),
    );
    if (state.attempts.length > 0) {
      payload.fallbackAttempts = state.attempts.map((a) => ({ ...a }));
    }
    results[desc.idx] = applyOutputFormatting(payload, desc.outputOptions);
    return null;
  };

  const launchJob = async (desc, candidate) => {
    const createPayload = {
      agent: desc.agent,
      location: { directory: desc.dir },
      metadata: { origin: 'opencode-mcp', ...desc.metadata },
    };
    if (desc.title !== undefined) createPayload.title = desc.title;
    if (candidate.ref) createPayload.model = candidate.ref;
    if (desc.allowAll) {
      createPayload.permissions = [{ action: '*', resource: '*', effect: 'allow' }];
    } else {
      const guardPermissions = buildSessionPermissions(desc.guard, desc.dir);
      if (guardPermissions) createPayload.permissions = guardPermissions;
    }
    let session;
    try {
      session = await bridge.createSession(createPayload);
    } catch (err) {
      const info = classifyQuotaError(err);
      if (info.isQuotaError) {
        return {
          quota: true,
          info,
          sessionID: null,
          startedAt: Date.now(),
          modelOut: candidate.raw ?? null,
          agentOut: desc.agent,
          error: info.message,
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
      session?.model && typeof session.model === 'object'
        ? formatModel(session.model)
        : null;
    const modelOut = candidate.raw ?? sessionModel;
    const agentOut =
      typeof session?.agent === 'string' && session.agent
        ? session.agent
        : desc.agent;
    const startedAt = Date.now();
    recordSessionStart(sessionID, {
      startedAt,
      dir: desc.dir,
      agent: agentOut,
      model: modelOut,
      title: desc.title ?? (typeof session?.title === 'string' ? session.title : null),
      label: desc.label,
    });
    recordSessionGuard(sessionID, desc.guard);
    const promptPayload = { text: desc.prompt };
    if (desc.files.length) promptPayload.files = desc.files;
    if (desc.skills.length) promptPayload.skills = desc.skills;
    if (desc.agents.length) promptPayload.agents = desc.agents;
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
          modelOut,
          agentOut,
          error: info.message,
        };
      }
      throw err;
    }
    const itemCreated = item?.time?.created;
    const since =
      itemCreated !== undefined && itemCreated !== null ? itemCreated : Date.now();
    const evaluator = createPermissionEvaluator(desc.guard, {
      dir: desc.dir,
      fallbackPolicy: permissionPolicy,
    });
    return {
      quota: false,
      sessionID,
      since,
      session,
      evaluator,
      startedAt,
      agentOut,
      modelOut,
    };
  };

  const launchWithFallbacks = async (desc, state, { usedFallback = false } = {}) => {
    for (;;) {
      const next = nextCandidate(state);
      if (!next) return null;
      const { candidate: cand, canon, index } = next;
      const out = await launchJob(desc, cand);
      if (out.quota) {
        if (desc.fallbackModels.length > 0) {
          state.attempts.push({
            model: cand.raw ?? out.modelOut ?? null,
            sessionID: out.sessionID ?? null,
            error: out.error ?? out.info.message,
            errorCode: out.info.kind,
            retryAfterSeconds: out.info.retryAfterSeconds,
          });
        }
        markCandidateFailed(state, canon);
        if (state.candidateIdx >= state.candidates.length) {
          return finalizeQuotaLaunchFailure(desc, out, state);
        }
        if (desc.fallbackModels.length > 0) {
          interruptOrphanedSession(bridge, out.sessionID);
        }
        continue;
      }
      if (canon) state.tried.add(canon);
      if (cand.raw) clearModelCooldown(cand.raw);
      state.usedFallback =
        state.usedFallback || usedFallback || index > 0;
      return {
        idx: desc.idx,
        desc,
        ...out,
        state,
        modelArg: cand.raw,
        usedFallback: state.usedFallback,
      };
    }
  };

  const worker = async () => {
    for (;;) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= jobs.length) return;
      const desc = jobs[idx];
      const state = createState(desc);
      try {
        const out = await launchWithFallbacks(desc, state, { usedFallback: false });
        if (out) launched.push(out);
      } catch (err) {
        results[idx] = applyOutputFormatting(
          baseLaunchResult(desc, {
            error: err && err.message ? String(err.message) : String(err),
            hint: 'Check OpenCode service health and retry.',
          }),
          desc.outputOptions,
        );
      }
    }
  };

  const workerCount = Math.min(maxConcurrency, jobs.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  launched.sort((a, b) => a.idx - b.idx);

  const buildJobResult = async (l, wr) => {
    const modelOut = l.modelOut;
    const agentOut = l.agentOut;
    const status = wr?.status ?? 'running';
    const fallbackElapsedMs = wr?.elapsedMs ?? elapsed();
    const enrichment = await buildSessionEnrichment(bridge, l.sessionID, {
      dir: l.desc.dir,
      session: l.session,
      fallbackElapsedMs,
      status,
      approvedPermissions: wr?.approvedPermissions,
    });
    const res = {
      id: l.desc.label,
      label: l.desc.label,
      sessionID: l.sessionID,
      status,
      directory: l.desc.dir,
      agent: agentOut,
      model: modelOut,
      title: l.desc.title ?? null,
      startedAt: l.startedAt,
      finishedAt: enrichment.finishedAt,
      elapsedMs: fallbackElapsedMs,
      totalElapsedMs: enrichment.totalElapsedMs,
      toolCallCount: enrichment.toolCallCount,
      tokenUsage: enrichment.tokenUsage,
      changedFiles: enrichment.changedFiles,
      approvedPermissions: enrichment.approvedPermissions,
      text: wr?.text ?? '',
      lastMessageID: wr?.lastMessageID ?? null,
      pendingPermissions: Array.isArray(wr?.pendingPermissions)
        ? wr.pendingPermissions
        : [],
      error: wr?.error ?? null,
      hint: wr?.hint ?? null,
      lastActivity: wr?.lastActivity ?? null,
    };
    if (wr?.outcome !== undefined) res.outcome = wr.outcome;
    copyExtraFields(res, wr);
    if (Array.isArray(l.guardRejections) && l.guardRejections.length > 0) {
      const merged = [...l.guardRejections];
      const seenIds = new Set(merged.map((g) => g?.id).filter((id) => id !== undefined && id !== null));
      if (Array.isArray(res.guardRejections)) {
        for (const g of res.guardRejections) {
          if (g?.id !== undefined && g?.id !== null && seenIds.has(g.id)) continue;
          merged.push({ ...g });
        }
      }
      res.guardRejections = merged;
    }
    if (l.state && l.state.attempts.length > 0) {
      res.fallbackAttempts = l.state.attempts.map((a) => ({ ...a }));
      if (l.usedFallback && status === 'succeeded') res.fallbackUsed = true;
    }
    return res;
  };

  let pending = launched;
  const deadlineMs = waitSeconds > 0 ? startTime + waitSeconds * 1000 : startTime;
  while (pending.length > 0) {
    const remainingWaitSeconds =
      waitSeconds === 0
        ? 0
        : Math.max(0, (deadlineMs - Date.now()) / 1000);
    const hasPendingFallbacks =
      pending.length > 1 &&
      pending.some(
        (l) =>
          l.desc.fallbackModels.length > 0 &&
          l.state &&
          l.state.candidateIdx < l.state.candidates.length,
      );
    const effectiveReturnOnFirstDone = returnOnFirstDone || hasPendingFallbacks;

    const sessionIDs = pending.map((l) => l.sessionID);
    const sinceBySession = {};
    const labels = {};
    const limitsBySession = {};
    const startedAtBySession = {};
    const evaluatorsBySid = new Map();
    let anyGuard = false;
    for (const l of pending) {
      sinceBySession[l.sessionID] = l.since;
      labels[l.sessionID] = l.desc.label;
      limitsBySession[l.sessionID] = l.desc.limits;
      startedAtBySession[l.sessionID] = l.startedAt;
      if (l.evaluator) {
        evaluatorsBySid.set(l.sessionID, l.evaluator);
        anyGuard = true;
      }
    }
    const waitOptions = {
      bridge,
      sessionIDs,
      sinceBySession,
      waitSeconds: remainingWaitSeconds,
      permissionPolicy,
      limits: topLimits,
      limitsBySession,
      startedAtBySession,
      returnOnFirstDone: effectiveReturnOnFirstDone,
      onProgress: context?.onProgress,
      signal: context?.signal,
      labels,
    };
    if (anyGuard) {
      waitOptions.permissionEvaluator = (perm, sid) => {
        const evaluator = evaluatorsBySid.get(sid);
        return evaluator ? evaluator(perm, sid) : null;
      };
    }
    const waitResult = await waitForSessions(waitOptions);
    const perSession = Array.isArray(waitResult?.results)
      ? waitResult.results
      : waitResult && waitResult.sessionID
        ? [waitResult]
        : [];
    const bySid = new Map();
    for (const r of perSession) {
      if (r && r.sessionID !== undefined && r.sessionID !== null) {
        bySid.set(String(r.sessionID), r);
      }
    }

    const nextPendingJobs = [];
    const stillRunning = [];
    const settledNow = [];
    const preserveRunningState = (entries) => {
      for (const { l, wr } of entries) {
        if (Array.isArray(wr?.approvedPermissions) && wr.approvedPermissions.length > 0) {
          recordApprovedPermissions(l.sessionID, wr.approvedPermissions);
        }
        if (Array.isArray(wr?.guardRejections) && wr.guardRejections.length > 0) {
          if (!Array.isArray(l.guardRejections)) l.guardRejections = [];
          const seenIds = new Set(
            l.guardRejections.map((g) => g?.id).filter((id) => id !== undefined && id !== null),
          );
          for (const g of wr.guardRejections) {
            if (g?.id !== undefined && g?.id !== null && seenIds.has(g.id)) continue;
            l.guardRejections.push({ ...g });
          }
        }
      }
    };
    for (const l of pending) {
      const wr = bySid.get(l.sessionID) ?? null;
      if (
        !context?.signal?.aborted &&
        wr?.quotaExceeded &&
        l.desc.fallbackModels.length > 0
      ) {
        const state = l.state;
        state.attempts.push({
          model: l.modelArg ?? l.modelOut ?? null,
          sessionID: l.sessionID,
          error: wr.error ?? 'quota exceeded',
          errorCode: wr.errorCode ?? null,
          retryAfterSeconds: wr.retryAfterSeconds ?? null,
        });
        markCandidateFailed(state, canonicalModelRef(l.modelArg));
        if (state.candidateIdx < state.candidates.length) {
          interruptOrphanedSession(bridge, l.sessionID);
          nextPendingJobs.push(l);
          continue;
        }
      }
      const status = wr?.status ?? 'running';
      if (status === 'running') {
        stillRunning.push({ l, wr });
        continue;
      }
      settledNow.push({ l, wr });
    }

    if (settledNow.length > 0) {
      await Promise.all(
        settledNow.map(async ({ l, wr }) => {
          const res = await buildJobResult(l, wr);
          results[l.idx] = applyOutputFormatting(res, l.desc.outputOptions);
        }),
      );
    }

    const nextLaunched = [];
    if (nextPendingJobs.length > 0) {
      let nextJobCursor = 0;
      const fallbackWorker = async () => {
        for (;;) {
          const cursor = nextJobCursor;
          nextJobCursor += 1;
          if (cursor >= nextPendingJobs.length) return;
          const item = nextPendingJobs[cursor];
          try {
            const out = await launchWithFallbacks(item.desc, item.state, {
              usedFallback: true,
            });
            if (out) nextLaunched.push(out);
          } catch (err) {
            results[item.idx] = applyOutputFormatting(
              baseLaunchResult(item.desc, {
                error: err && err.message ? String(err.message) : String(err),
                hint: 'Check OpenCode service health and retry.',
              }),
              item.desc.outputOptions,
            );
          }
        }
      };
      const fallbackWorkers = Math.min(maxConcurrency, nextPendingJobs.length);
      await Promise.all(
        Array.from({ length: fallbackWorkers }, () => fallbackWorker()),
      );
    }

    const timeLeftMs = deadlineMs - Date.now();
    const shouldStopForCallerFirstDone = returnOnFirstDone && settledNow.length > 0;
    const canKeepWaiting =
      !shouldStopForCallerFirstDone &&
      !context?.signal?.aborted &&
      waitSeconds > 0 &&
      timeLeftMs > 50;

    if (nextLaunched.length > 0 && canKeepWaiting) {
      preserveRunningState(stillRunning);
      pending = [...stillRunning.map((s) => s.l), ...nextLaunched].sort(
        (a, b) => a.idx - b.idx,
      );
      continue;
    }

    if (nextLaunched.length > 0) {
      // Fallbacks were launched right as wait budget expired: record them as running.
      await Promise.all(
        [
          ...stillRunning,
          ...nextLaunched.map((l) => ({
            l,
            wr: {
              sessionID: l.sessionID,
              status: 'running',
              elapsedMs: elapsed(),
              text: '',
              lastMessageID: null,
              pendingPermissions: [],
              error: null,
              hint: "Session is still running. Call opencode_session with action='wait' or action='status' and this sessionID.",
              lastActivity: null,
            },
          })),
        ].map(async ({ l, wr }) => {
          const res = await buildJobResult(l, wr);
          results[l.idx] = applyOutputFormatting(res, l.desc.outputOptions);
        }),
      );
      break;
    }

    if (stillRunning.length > 0 && canKeepWaiting && effectiveReturnOnFirstDone && !returnOnFirstDone) {
      preserveRunningState(stillRunning);
      pending = stillRunning.map((s) => s.l).sort((a, b) => a.idx - b.idx);
      continue;
    }

    if (stillRunning.length > 0) {
      await Promise.all(
        stillRunning.map(async ({ l, wr }) => {
          const res = await buildJobResult(l, wr);
          results[l.idx] = applyOutputFormatting(res, l.desc.outputOptions);
        }),
      );
    }
    break;
  }

  const finalResults = results.map((r, i) => {
    if (r) return r;
    const desc = jobs[i];
    const el = elapsed();
    return applyOutputFormatting(
      baseLaunchResult(desc, {
        elapsedMs: el,
        totalElapsedMs: el,
        error: 'Job did not complete',
      }),
      desc.outputOptions,
    );
  });

  const summary = {
    total: finalResults.length,
    succeeded: 0,
    failed: 0,
    interrupted: 0,
    running: 0,
    permission_required: 0,
    error: 0,
    quotaExceeded: 0,
  };
  for (const r of finalResults) {
    if (summary[r.status] !== undefined) summary[r.status] += 1;
    else summary.error += 1;
    if (r && r.quotaExceeded === true) summary.quotaExceeded += 1;
  }

  let status;
  if (finalResults.length > 0 && finalResults.every((r) => r.status === 'succeeded')) {
    status = 'succeeded';
  } else if (
    finalResults.length > 0 &&
    finalResults.every(
      (r) => r.status === 'running' || r.status === 'permission_required',
    )
  ) {
    status = 'running';
  } else {
    status = 'partial';
  }

  const payload = {
    status,
    results: finalResults,
    elapsedMs: elapsed(),
    summary,
  };
  return toolResult(payload, false);
}
