import { isEnabled, positiveFinite, resolveEnv } from '../../shared/index.js';
import { createCapability, guardedCall, isArrayOf, probeEntryApi, registerExperimentalHook } from '../../shared/experimental-capability.js';
import { createProbe, defaultStateFile, defaultTargets, isFresh, needsAction, DEFAULT_TTL_MS, DEFAULT_FETCH_TIMEOUT_MS } from './probe.js';
import { ADVISORY_KEY, advisorySignature, buildInstruction, MARKER } from './warn.js';

export const MAX_TRACKED_SESSIONS = 500;

function normalizeOptions(input = {}, env = process.env) {
  const repos = Array.isArray(input.repos) && input.repos.length > 0 ? input.repos : defaultTargets();
  return {
    enabled: isEnabled(input, 'C4F_UPDATE_CHECK', env),
    ttlMs: positiveFinite(input.ttlMs, DEFAULT_TTL_MS),
    fetchTimeoutMs: positiveFinite(input.fetchTimeoutMs, DEFAULT_FETCH_TIMEOUT_MS),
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

function rememberAdvised(advised, sessionID, signature) {
  if (!advised.has(sessionID) && advised.size >= MAX_TRACKED_SESSIONS) {
    const oldest = advised.keys().next().value;
    if (oldest !== undefined) advised.delete(oldest);
  }
  advised.set(sessionID, signature);
}

/**
 * Legacy fallback: append the advisory to the admitted prompt. The block
 * becomes part of the canonical user input, so it reaches the model without
 * touching the system prompt. A session is told once per advisory signature.
 */
function advisePrompt(event, state, advised) {
  if (!event || typeof event !== 'object') return false;
  const prompt = event.prompt;
  if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt)) return false;
  const text = prompt.text;
  if (typeof text !== 'string' || text.includes(MARKER)) return false;

  const signature = advisorySignature(state);
  if (!signature) return false;

  const sessionID = sessionIdOf(event);
  if (sessionID && advised.get(sessionID) === signature) return false;

  const instruction = buildInstruction(state);
  if (!instruction) return false;

  prompt.text = `${text.trimEnd()}\n\n${instruction}`;
  if (sessionID) rememberAdvised(advised, sessionID, signature);
  return true;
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

async function listEntries(capability, entryApi, sessionID) {
  const entries = await guardedCall(capability, () => entryApi.list({ sessionID }));
  if (capability.state() === 'unsupported') return { ok: false };
  if (!isArrayOf(entries, isEntryRow)) {
    capability.markUnsupported('list-shape');
    return { ok: false };
  }
  return { ok: true, entries };
}

async function putEntry(capability, entryApi, payload) {
  const result = await guardedCall(capability, () => entryApi.put(payload));
  if (capability.state() === 'unsupported') return false;
  if (!isAcceptableVoidResult(result)) {
    capability.markUnsupported('put-shape');
    return false;
  }
  return true;
}

async function removeEntry(capability, entryApi, payload) {
  const result = await guardedCall(capability, () => entryApi.remove(payload));
  if (capability.state() === 'unsupported') return false;
  if (!isAcceptableVoidResult(result)) {
    capability.markUnsupported('remove-shape');
    return false;
  }
  return true;
}

/**
 * Native OpenCode 2.6.6 channel: push a hidden user-side reminder into the
 * first step of a turn when a repo needs action. The message is hidden from
 * transcripts (no description), skips the inbox, never edits the visible
 * prompt, and never rewrites the system prompt, so prompt-cache prefixes stay
 * stable. A session is reminded once per advisory signature.
 */
function stepAdvisor({ probe, advised }) {
  return (event) => {
    try {
      const sessionID = sessionIdOf(event);
      if (!sessionID) return;

      const state = probe.get();
      if (!needsAction(state)) {
        // Nothing pending: a later regression with the same counts must notify again.
        if (advised.size > 0) advised.clear();
        return;
      }

      if (typeof event?.first !== 'boolean' || !event.first) return;
      if (!Array.isArray(event.messages)) return;

      const signature = advisorySignature(state);
      if (!signature) return;
      if (advised.get(sessionID) === signature) return;

      const instruction = buildInstruction(state);
      if (!instruction) return;

      event.messages.push({
        text: instruction,
        metadata: { [ADVISORY_KEY]: signature },
      });
      rememberAdvised(advised, sessionID, signature);
    } catch {
      // A reminder must never block step execution.
    }
  };
}

async function removeInstructionEntry({ entryApi, capability, sessionID }) {
  let present = true;
  if (typeof entryApi.list === 'function') {
    const listed = await listEntries(capability, entryApi, sessionID);
    // A broken list call is latched; never hammer the removed API.
    if (!listed.ok) return;
    present = listed.entries.some((entry) => entry.key === ADVISORY_KEY);
  }
  if (!present) return;
  await removeEntry(capability, entryApi, { sessionID, key: ADVISORY_KEY });
}

/**
 * Secondary native channel: keep one durable instruction entry in sync with
 * the probe state before prompt admission. Returns true when the entry channel
 * handled the advisory (or confirmed it absent), false when the entry API is
 * absent/failed so the caller can fall through to the visible prompt channel.
 */
async function deliverViaInstructions({
  entryApi,
  capability,
  sessionID,
  signature,
  instruction,
  advised,
}) {
  if (!entryApi || capability.state() === 'unsupported') return false;

  let listed = false;
  let existing;
  if (typeof entryApi.list === 'function') {
    const listedResult = await listEntries(capability, entryApi, sessionID);
    if (!listedResult.ok) return false;
    listed = true;
    existing = listedResult.entries.find((entry) => entry.key === ADVISORY_KEY);
  }

  if (listed && existing && existing.value === instruction) {
    rememberAdvised(advised, sessionID, signature);
    return true;
  }
  if (!listed && advised.get(sessionID) === signature) return true;

  const stored = await putEntry(capability, entryApi, {
    sessionID,
    key: ADVISORY_KEY,
    value: instruction,
  });
  if (!stored) return false;

  rememberAdvised(advised, sessionID, signature);
  return true;
}

/**
 * Fallback channel shared by both legacy and native runtimes. It stays active
 * until `experimental.step` has actually been observed running for the same
 * session; only then does that session's fallback go quiet to avoid duplicate
 * advisories. Other sessions remain on fallback independently.
 */
function fallbackAdvisor({ probe, advised, stepHandle, entryApi, entryCapability }) {
  return async (event) => {
    try {
      const sessionID = sessionIdOf(event);
      if (!sessionID) return;

      if (typeof stepHandle?.alive === 'function' && stepHandle.alive(sessionID)) return;

      const state = probe.get();
      if (!needsAction(state)) {
        // Nothing pending: a later regression with the same counts must notify again.
        if (advised.size > 0) advised.clear();
        if (entryApi && entryCapability.state() !== 'unsupported') {
          await removeInstructionEntry({ entryApi, capability: entryCapability, sessionID });
        }
        return;
      }

      const signature = advisorySignature(state);
      if (!signature) return;
      const instruction = buildInstruction(state);
      if (!instruction) return;

      if (entryApi && entryCapability.state() !== 'unsupported') {
        const delivered = await deliverViaInstructions({
          entryApi,
          capability: entryCapability,
          sessionID,
          signature,
          instruction,
          advised,
        });
        if (delivered) return;
        // The entry API failed and latched; fall through to the prompt channel
        // so the advisory still reaches the model.
      }

      advisePrompt(event, state, advised);
    } catch {
      // An advisory must never block prompt admission.
    }
  };
}

/**
 * Module entry point: probe the C4F repos, cache the result, and surface one
 * advisory per session while a repo needs action. The hidden step reminder is
 * preferred once it proves alive for a session; otherwise the fallback prompt
 * hook syncs an instruction entry or appends the advisory to the prompt. The
 * probe never runs git writes and nothing here reaches the system prompt as a
 * rewrite.
 */
export async function run(ctx, input = {}) {
  const options = normalizeOptions(input, resolveEnv(ctx));
  if (!options.enabled) {
    return { options, state: () => undefined, refresh: async () => undefined, dispose: async () => {} };
  }

  const probe = createProbe({
    targets: options.repos,
    stateFile: options.stateFile,
    fetchTimeoutMs: options.fetchTimeoutMs,
  });
  const cached = await probe.load();

  const advised = new Map();
  const handles = [];

  const entryApi = probeEntryApi(ctx);
  const entryCapability = createCapability('instructions.entry');
  if (!entryApi) entryCapability.markUnsupported('entry-unavailable');

  const stepHandle = registerExperimentalHook(
    ctx,
    'experimental.step',
    stepAdvisor({ probe, advised }),
  );
  handles.push(stepHandle);

  // Register the fallback independently of step registration: an accepted
  // step hook is only pending until its callback actually runs per session.
  const promptHandle = registerExperimentalHook(
    ctx,
    'prompt',
    fallbackAdvisor({ probe, advised, stepHandle, entryApi, entryCapability }),
  );
  handles.push(promptHandle);

  // Let already-rejected registrations settle their capability state without
  // blocking on a host that never settles.
  await Promise.resolve();

  let disposed = false;
  let timer;

  const schedule = (delay) => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void refreshSoon();
    }, Math.max(0, Math.min(options.ttlMs, delay)));
    timer.unref?.();
  };

  const refreshSoon = async () => {
    if (disposed) return;
    try {
      await probe.refresh();
    } catch {
      // Keep the scheduler alive; the next attempt may succeed.
    } finally {
      if (!disposed) schedule(options.ttlMs);
    }
  };

  if (isFresh(cached, options.ttlMs)) {
    // Align the next refresh with the cache age, not with process start time.
    schedule(cached.checkedAt + options.ttlMs - Date.now());
  } else {
    void refreshSoon();
  }

  const result = {
    options,
    state: () => probe.get(),
    refresh: () => probe.refresh(),
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      for (let index = handles.length - 1; index >= 0; index -= 1) {
        try {
          await handles[index]?.dispose?.();
        } catch {
          // Disposal is best effort and must never throw.
        }
      }
      handles.length = 0;
    },
  };

  Object.defineProperty(result, 'capabilities', {
    value: {
      step: stepHandle.capability,
      prompt: promptHandle.capability,
      instructions: entryCapability,
    },
    enumerable: false,
  });

  return result;
}
