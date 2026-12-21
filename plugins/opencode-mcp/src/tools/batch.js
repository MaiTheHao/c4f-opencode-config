// opencode_batch: parallel fan-out of jobs + bounded wait across all sessions.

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

function parseList(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  return value;
}

function parseBool(value, name, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`);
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
    return {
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
      metadata,
    };
  });

  return { jobs, waitSeconds, permissionPolicy, maxConcurrency };
}

export default async function batchTool(args = {}, context = {}) {
  const bridge = context?.bridge;
  if (!bridge || typeof bridge !== 'object') throw new Error('OpenCode bridge is unavailable');
  const { jobs, waitSeconds, permissionPolicy, maxConcurrency } = validateBatchArgs(
    args,
    context,
  );

  const startTime = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startTime);
  const results = new Array(jobs.length).fill(null);
  const launched = [];
  let nextIndex = 0;

  const launchJob = async (desc) => {
    const createPayload = {
      agent: desc.agent,
      location: { directory: desc.dir },
      metadata: { origin: 'opencode-mcp', ...desc.metadata },
    };
    if (desc.title !== undefined) createPayload.title = desc.title;
    if (desc.modelRef) createPayload.model = desc.modelRef;
    if (desc.allowAll) {
      createPayload.permissions = [{ action: '*', resource: '*', effect: 'allow' }];
    }
    const session = await bridge.createSession(createPayload);
    const rawSid = session?.id ?? session?.sessionID;
    if (rawSid === undefined || rawSid === null || rawSid === '') {
      throw new Error('createSession did not return a session id');
    }
    const sessionID = String(rawSid);
    const promptPayload = { text: desc.prompt };
    if (desc.files.length) promptPayload.files = desc.files;
    if (desc.skills.length) promptPayload.skills = desc.skills;
    if (desc.agents.length) promptPayload.agents = desc.agents;
    const item = await bridge.promptSession(sessionID, promptPayload);
    const itemCreated = item?.time?.created;
    const since =
      itemCreated !== undefined && itemCreated !== null ? itemCreated : Date.now();
    return { sessionID, since, session };
  };

  const worker = async () => {
    for (;;) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= jobs.length) return;
      const desc = jobs[idx];
      try {
        const out = await launchJob(desc);
        launched.push({ idx, desc, ...out });
      } catch (err) {
        results[idx] = {
          id: desc.label,
          label: desc.label,
          sessionID: null,
          status: 'error',
          directory: desc.dir,
          agent: desc.agent,
          model: desc.modelRaw ?? null,
          elapsedMs: elapsed(),
          text: '',
          lastMessageID: null,
          pendingPermissions: [],
          error: err && err.message ? String(err.message) : String(err),
          hint: 'Check OpenCode service health and retry.',
          lastActivity: null,
        };
      }
    }
  };

  const workerCount = Math.min(maxConcurrency, jobs.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  launched.sort((a, b) => a.idx - b.idx);

  if (launched.length > 0) {
    const sessionIDs = launched.map((l) => l.sessionID);
    const sinceBySession = {};
    const labels = {};
    for (const l of launched) {
      sinceBySession[l.sessionID] = l.since;
      labels[l.sessionID] = l.desc.label;
    }
    const waitResult = await waitForSessions({
      bridge,
      sessionIDs,
      sinceBySession,
      waitSeconds,
      permissionPolicy,
      onProgress: context?.onProgress,
      signal: context?.signal,
      labels,
    });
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
    for (const l of launched) {
      const wr = bySid.get(l.sessionID) ?? null;
      const sessionModel =
        l.session?.model && typeof l.session.model === 'object'
          ? formatModel(l.session.model)
          : null;
      const modelOut = l.desc.modelRaw ?? sessionModel;
      const agentOut =
        typeof l.session?.agent === 'string' && l.session.agent
          ? l.session.agent
          : l.desc.agent;
      const res = {
        id: l.desc.label,
        label: l.desc.label,
        sessionID: l.sessionID,
        status: wr?.status ?? 'running',
        directory: l.desc.dir,
        agent: agentOut,
        model: modelOut,
        elapsedMs: wr?.elapsedMs ?? elapsed(),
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
      results[l.idx] = res;
    }
  }

  const finalResults = results.map((r, i) => {
    if (r) return r;
    const desc = jobs[i];
    return {
      id: desc.label,
      label: desc.label,
      sessionID: null,
      status: 'error',
      directory: desc.dir,
      agent: desc.agent,
      model: desc.modelRaw ?? null,
      elapsedMs: elapsed(),
      text: '',
      lastMessageID: null,
      pendingPermissions: [],
      error: 'Job did not complete',
      hint: null,
      lastActivity: null,
    };
  });

  const summary = {
    total: finalResults.length,
    succeeded: 0,
    failed: 0,
    interrupted: 0,
    running: 0,
    permission_required: 0,
    error: 0,
  };
  for (const r of finalResults) {
    if (summary[r.status] !== undefined) summary[r.status] += 1;
    else summary.error += 1;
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
