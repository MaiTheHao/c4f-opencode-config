import {
  agentIdOf,
  createBoundedLru,
  isEnabled,
  isLeafAgent,
  positiveFinite,
  resolveEnv,
} from '../../shared/index.js';
import {
  createCapability,
  guardedCall,
  isArrayOf,
  probeEntryApi,
  registerExperimentalHook,
} from '../../shared/experimental-capability.js';
import {
  createProbe,
  defaultStateFile,
  defaultTargets,
  isFresh,
  needsAction,
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_LOCAL_TIMEOUT_MS,
  DEFAULT_REUSE_MAX_AGE_MS,
  DEFAULT_TTL_MS,
} from './probe.js';
import { ADVISORY_KEY, advisorySignature, buildInstruction, MARKER } from './warn.js';

export const id = 'update-check';
export const MAX_TRACKED_SESSIONS = 500;
const MAX_LIVENESS_SESSIONS = 2000;
const MAX_DIAGNOSTIC_ENTRIES = 200;

const MODULE = 'update-check';

function normalizeOptions(input = {}, env = process.env) {
  const repos = Array.isArray(input.repos) && input.repos.length > 0 ? input.repos : defaultTargets();
  const agents = Array.isArray(input.agents)
    ? input.agents.filter((value) => typeof value === 'string' && value.length > 0)
    : undefined;
  const excludeAgents = Array.isArray(input.excludeAgents)
    ? input.excludeAgents.filter((value) => typeof value === 'string' && value.length > 0)
    : [];
  return {
    enabled: isEnabled(input, 'C4F_UPDATE_CHECK', env),
    ttlMs: positiveFinite(input.ttlMs, DEFAULT_TTL_MS),
    fetchTimeoutMs: positiveFinite(input.fetchTimeoutMs, DEFAULT_FETCH_TIMEOUT_MS),
    localTimeoutMs: positiveFinite(input.localTimeoutMs, DEFAULT_LOCAL_TIMEOUT_MS),
    reuseMaxAgeMs: positiveFinite(input.reuseMaxAgeMs, DEFAULT_REUSE_MAX_AGE_MS),
    includeSubagents: input.includeSubagents === true,
    agents,
    excludeAgents,
    repos,
    stateFile: input.stateFile ?? defaultStateFile(),
  };
}

function sessionIdOf(event) {
  try {
    if (!event || typeof event !== 'object') return undefined;
    if (typeof event.sessionID === 'string' && event.sessionID.length > 0) return event.sessionID;
    const nested = event.session?.id;
    if (typeof nested === 'string' && nested.length > 0) return nested;
    return undefined;
  } catch {
    return undefined;
  }
}

function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' ? error.message : String(error);
}

function isEntryRow(row) {
  return Boolean(row)
    && typeof row === 'object'
    && typeof row.key === 'string'
    && (row.value === undefined || typeof row.value === 'string');
}

function isAcceptableVoidResult(value) {
  return value === undefined
    || value === null
    || typeof value === 'object'
    || typeof value === 'boolean';
}

function createRecord() {
  return {
    signature: undefined,
    stepAdvised: undefined,
    entryWritten: false,
    entryListed: false,
    pendingFallback: undefined,
    stepAlive: false,
    epoch: undefined,
    inflight: null,
    lastSeenAt: Date.now(),
  };
}

/**
 * Module entry point: probe the C4F repos, cache the result, and surface one
 * advisory per eligible session while a repo needs action. Hooks are
 * registered immediately; state loading and refreshes are background/activity
 * gated so setup never blocks on disk or git I/O.
 */
export async function run(ctx, input = {}, deps = {}) {
  const options = normalizeOptions(input, resolveEnv(ctx));
  const localDiagnostics = [];

  function record(phase, code, message) {
    const entry = {
      module: MODULE,
      phase: typeof phase === 'string' && phase.length > 0 ? phase : 'unknown',
      code: typeof code === 'string' && code.length > 0 ? code : 'error',
      message: typeof message === 'string' ? message : errorMessage(message),
      at: Date.now(),
    };
    localDiagnostics.push(entry);
    if (localDiagnostics.length > MAX_DIAGNOSTIC_ENTRIES) {
      localDiagnostics.splice(0, localDiagnostics.length - MAX_DIAGNOSTIC_ENTRIES);
    }
    try {
      deps?.diagnostics?.record?.({
        module: entry.module,
        phase: entry.phase,
        code: entry.code,
        message: entry.message,
      });
    } catch {
      // The shared diagnostics collector must never break the module.
    }
    return entry;
  }

  if (!options.enabled) {
    const disabled = {
      id,
      options,
      state: () => undefined,
      refresh: async () => undefined,
      dispose: async () => {},
    };
    Object.defineProperties(disabled, {
      capabilities: { value: {}, enumerable: false },
      diagnostics: { value: () => localDiagnostics.slice(), enumerable: false },
      ready: { value: Promise.resolve(), enumerable: false },
    });
    return disabled;
  }

  const probe = createProbe({
    targets: options.repos,
    stateFile: options.stateFile,
    fetchTimeoutMs: options.fetchTimeoutMs,
    localTimeoutMs: options.localTimeoutMs,
    reuseMaxAgeMs: options.reuseMaxAgeMs,
    onDiagnostic: (phase, code, message) => record(phase, code, message),
  });

  const records = createBoundedLru({ max: MAX_TRACKED_SESSIONS });
  const eligibilityCache = createBoundedLru({ max: MAX_TRACKED_SESSIONS });
  const handles = [];

  const entryApi = probeEntryApi(ctx);
  const entryCapability = createCapability('instructions.entry');
  if (!entryApi) entryCapability.markUnsupported('entry-unavailable');

  const extraExclude = new Set(options.excludeAgents);
  const allowList = Array.isArray(options.agents) && options.agents.length > 0
    ? new Set(options.agents)
    : undefined;

  let eligibilityApiDiagnosticRecorded = false;
  let eligibilityErrorDiagnosticRecorded = false;

  let actionEpoch = 0;
  let sawAction = false;
  function observeState(state) {
    const action = needsAction(state);
    if (action) {
      sawAction = true;
    } else if (sawAction) {
      sawAction = false;
      actionEpoch += 1;
    }
    return action;
  }

  async function resolveEligibility(sessionID) {
    const cached = eligibilityCache.get(sessionID);
    if (cached !== undefined) return cached;

    const getSession = ctx?.session?.get;
    if (typeof getSession !== 'function') {
      if (!eligibilityApiDiagnosticRecorded) {
        eligibilityApiDiagnosticRecorded = true;
        record('eligibility', 'session-get-unavailable', 'ctx.session.get is unavailable; assuming session is eligible');
      }
      return true;
    }

    let info;
    try {
      info = await getSession.call(ctx.session, { sessionID });
    } catch (error) {
      if (!eligibilityErrorDiagnosticRecorded) {
        eligibilityErrorDiagnosticRecorded = true;
        record('eligibility', 'session-get-failed', errorMessage(error));
      }
      // Never cache a transient session.get failure: retry eligibility on the
      // next hook so a temporary API error cannot exempt a leaf/child session
      // from gating for the rest of the process lifetime.
      return true;
    }

    let eligible = true;
    if (info && typeof info === 'object') {
      const parentID = info.parentID ?? info.parent_id;
      const agent = agentIdOf(info.agent);
      if (parentID && !options.includeSubagents) eligible = false;
      if (eligible && agent) {
        if (isLeafAgent(agent) && !options.includeSubagents) eligible = false;
        if (eligible && extraExclude.has(agent)) eligible = false;
        if (eligible && allowList && !allowList.has(agent)) eligible = false;
      } else if (eligible && allowList) {
        eligible = false;
      }
    }

    eligibilityCache.set(sessionID, eligible);
    return eligible;
  }

  let disposed = false;
  let timer;
  let lastHookActivityAt;
  let lastRefreshAttemptAt = 0;
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });

  let stepHandle;
  let promptHandle;

  function stepPossible() {
    try {
      return Boolean(
        stepHandle
        && stepHandle.registered
        && stepHandle.capability?.state?.() !== 'unsupported',
      );
    } catch {
      return false;
    }
  }

  function ensureRecord(sessionID) {
    let rec = records.get(sessionID);
    if (!rec) {
      rec = createRecord();
      records.set(sessionID, rec);
    }
    rec.lastSeenAt = Date.now();
    return rec;
  }

  function noteEligibleActivity() {
    const now = Date.now();
    lastHookActivityAt = now;
    if (disposed) return;
    if (now - lastRefreshAttemptAt >= options.ttlMs) {
      schedule(0);
    }
  }

  async function listEntries(sessionID) {
    const entries = await guardedCall(entryCapability, () => entryApi.list({ sessionID }));
    if (entryCapability.state() === 'unsupported') {
      record('entry', `list-${entryCapability.reason?.() ?? 'failed'}`, 'instruction entry list failed; entry channel disabled');
      return { ok: false };
    }
    if (!isArrayOf(entries, isEntryRow)) {
      entryCapability.markUnsupported('list-shape');
      record('entry', 'list-shape', 'instruction entry list returned an unexpected shape');
      return { ok: false };
    }
    return { ok: true, entries };
  }

  async function putEntry(payload) {
    const result = await guardedCall(entryCapability, () => entryApi.put(payload));
    if (entryCapability.state() === 'unsupported') {
      record('entry', `put-${entryCapability.reason?.() ?? 'failed'}`, 'instruction entry put failed; entry channel disabled');
      return false;
    }
    if (!isAcceptableVoidResult(result)) {
      entryCapability.markUnsupported('put-shape');
      record('entry', 'put-shape', 'instruction entry put returned an unexpected shape');
      return false;
    }
    return true;
  }

  async function removeEntry(payload) {
    const result = await guardedCall(entryCapability, () => entryApi.remove(payload));
    if (entryCapability.state() === 'unsupported') {
      record('entry', `remove-${entryCapability.reason?.() ?? 'failed'}`, 'instruction entry remove failed; entry channel disabled');
      return false;
    }
    if (!isAcceptableVoidResult(result)) {
      entryCapability.markUnsupported('remove-shape');
      record('entry', 'remove-shape', 'instruction entry remove returned an unexpected shape');
      return false;
    }
    return true;
  }

  async function removeRecordEntry(rec, sessionID) {
    if (!rec.entryWritten) return true;
    if (!entryApi || entryCapability.state() === 'unsupported') return false;
    const removed = await removeEntry({ sessionID, key: ADVISORY_KEY });
    if (removed) {
      rec.entryWritten = false;
      return true;
    }
    return false;
  }

  async function cleanupCurrentState(rec, sessionID) {
    if (rec.entryWritten) await removeRecordEntry(rec, sessionID);
    rec.pendingFallback = undefined;
    rec.stepAdvised = undefined;
    rec.signature = undefined;
    rec.epoch = undefined;
  }

  async function deliverViaInstructions(rec, sessionID, signature, instruction) {
    if (!entryApi || entryCapability.state() === 'unsupported') return false;

    let existing;
    if (!rec.entryListed && typeof entryApi.list === 'function') {
      const listed = await listEntries(sessionID);
      if (!listed.ok) return false;
      rec.entryListed = true;
      existing = listed.entries.find((entry) => entry.key === ADVISORY_KEY);
      if (existing && existing.value === instruction) {
        rec.entryWritten = true;
        rec.signature = signature;
        rec.epoch = actionEpoch;
        rec.pendingFallback = stepPossible() ? signature : undefined;
        return true;
      }
    }

    const stored = await putEntry({
      sessionID,
      key: ADVISORY_KEY,
      value: instruction,
    });
    if (!stored) return false;

    rec.entryWritten = true;
    rec.signature = signature;
    rec.epoch = actionEpoch;
    rec.pendingFallback = stepPossible() ? signature : undefined;
    return true;
  }

  function advisePrompt(event, rec, signature, instruction) {
    if (!event || typeof event !== 'object') return false;
    const prompt = event.prompt;
    if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt)) return false;
    const text = prompt.text;
    if (typeof text !== 'string' || text.includes(MARKER)) return false;

    prompt.text = `${text.trimEnd()}\n\n${instruction}`;
    rec.entryWritten = false;
    rec.signature = signature;
    rec.epoch = actionEpoch;
    rec.pendingFallback = stepPossible() ? signature : undefined;
    return true;
  }

  async function runFallbackDelivery(event, sessionID, rec) {
    const state = probe.get();
    const action = observeState(state);
    if (!action) {
      await cleanupCurrentState(rec, sessionID);
      return;
    }
    if (rec.stepAlive) {
      if (rec.entryWritten) await removeRecordEntry(rec, sessionID);
      return;
    }

    const signature = advisorySignature(state);
    if (!signature) return;
    if (rec.signature === signature && rec.epoch === actionEpoch) return;
    const instruction = buildInstruction(state);
    if (!instruction) return;

    if (entryApi && entryCapability.state() !== 'unsupported') {
      const delivered = await deliverViaInstructions(rec, sessionID, signature, instruction);
      if (delivered) return;
      // The entry API failed and latched; fall through to the prompt channel
      // so the advisory still reaches the model.
    }

    advisePrompt(event, rec, signature, instruction);
  }

  function stepAdvisor() {
    return async (event) => {
      if (!event || typeof event !== 'object') return false;
      const sessionID = sessionIdOf(event);
      if (!sessionID) return false;
      if (typeof event.first !== 'boolean') return false;
      if (!Array.isArray(event.messages)) return false;

      try {
        const eligible = await resolveEligibility(sessionID);
        if (!eligible) return true;

        noteEligibleActivity();
        const rec = ensureRecord(sessionID);
        rec.stepAlive = true;

        const state = probe.get();
        const action = observeState(state);

        if (!action) {
          await cleanupCurrentState(rec, sessionID);
          return true;
        }

        if (rec.pendingFallback) {
          const cleaned = rec.entryWritten
            ? await removeRecordEntry(rec, sessionID)
            : true;
          if (cleaned) {
            rec.pendingFallback = undefined;
            rec.stepAdvised = undefined;
            rec.signature = undefined;
          } else {
            rec.stepAdvised = undefined;
          }
          return true;
        }

        if (event.first !== true) return true;
        const signature = advisorySignature(state);
        if (!signature) return true;
        if (rec.stepAdvised === signature && rec.epoch === actionEpoch) return true;

        const instruction = buildInstruction(state);
        if (!instruction) return true;
        try {
          event.messages.push({
            text: instruction,
            metadata: { [ADVISORY_KEY]: signature },
          });
        } catch (error) {
          record('step', 'push-failed', errorMessage(error));
          return false;
        }
        rec.stepAdvised = signature;
        rec.epoch = actionEpoch;
        return true;
      } catch (error) {
        record('step', 'advisor-failed', errorMessage(error));
        return false;
      }
    };
  }

  function fallbackAdvisor() {
    return async (event) => {
      const sessionID = sessionIdOf(event);
      if (!sessionID) return;
      try {
        const eligible = await resolveEligibility(sessionID);
        if (!eligible) return;

        noteEligibleActivity();
        const rec = ensureRecord(sessionID);

        if (rec.inflight) {
          await rec.inflight;
          return;
        }

        const task = runFallbackDelivery(event, sessionID, rec);
        rec.inflight = task;
        try {
          await task;
        } finally {
          if (rec.inflight === task) rec.inflight = null;
        }
      } catch (error) {
        record('prompt', 'advisor-failed', errorMessage(error));
      }
    };
  }

  const hookFailure = (name) => (error, meta) => {
    record('hook', meta?.reason ?? 'hook-failure', `${name}: ${errorMessage(error)}`);
  };

  stepHandle = registerExperimentalHook(ctx, 'experimental.step', stepAdvisor(), {
    maxSessions: MAX_LIVENESS_SESSIONS,
    onFailure: hookFailure('experimental.step'),
  });
  handles.push(stepHandle);

  // Register the fallback independently of step registration: an accepted
  // step hook is only pending until its callback actually runs per session.
  promptHandle = registerExperimentalHook(ctx, 'prompt', fallbackAdvisor(), {
    maxSessions: MAX_LIVENESS_SESSIONS,
    onFailure: hookFailure('prompt'),
  });
  handles.push(promptHandle);

  function schedule(delay) {
    if (disposed) return;
    clearTimeout(timer);
    const wait = Math.max(0, Math.min(options.ttlMs, Number.isFinite(delay) ? delay : 0));
    timer = setTimeout(() => {
      timer = undefined;
      void onTimer();
    }, wait);
    timer.unref?.();
  }

  async function runRefresh() {
    if (disposed) return undefined;
    lastRefreshAttemptAt = Date.now();
    try {
      return await probe.refresh();
    } catch (error) {
      record('probe', 'refresh-failed', errorMessage(error));
      return undefined;
    }
  }

  async function onTimer() {
    if (disposed) return;
    const now = Date.now();
    const idle = lastHookActivityAt == null || now - lastHookActivityAt > options.ttlMs;
    if (idle) {
      record('scheduler', 'idle-skipped', 'no eligible hook activity since last interval; skipping refresh');
      schedule(options.ttlMs);
      return;
    }
    await runRefresh();
    if (!disposed) schedule(options.ttlMs);
  }

  const initialize = async () => {
    try {
      if (disposed) return;
      const cached = await probe.load();
      if (disposed) return;
      lastRefreshAttemptAt = Number.isFinite(cached?.checkedAt) ? cached.checkedAt : 0;
      if (isFresh(cached, options.ttlMs)) {
        // Align the next refresh with the cache age, not with process start time.
        schedule(cached.checkedAt + options.ttlMs - Date.now());
      } else {
        // Stale or missing cache: arm the activity gate; never fetch while idle.
        schedule(0);
      }
    } catch (error) {
      record('init', 'initialize-failed', errorMessage(error));
    } finally {
      readyResolve();
    }
  };
  void initialize();

  const result = {
    id,
    options,
    state: () => probe.get(),
    refresh: () => runRefresh(),
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
      records.clear();
      eligibilityCache.clear();
      for (let index = handles.length - 1; index >= 0; index -= 1) {
        try {
          await handles[index]?.dispose?.();
        } catch (error) {
          record('dispose', 'dispose-failed', errorMessage(error));
        }
      }
      handles.length = 0;
    },
  };

  Object.defineProperties(result, {
    capabilities: {
      value: {
        step: stepHandle.capability,
        prompt: promptHandle.capability,
        instructions: entryCapability,
      },
      enumerable: false,
    },
    diagnostics: {
      value: () => localDiagnostics.slice(),
      enumerable: false,
    },
    ready: {
      value: ready,
      enumerable: false,
    },
  });

  return result;
}
