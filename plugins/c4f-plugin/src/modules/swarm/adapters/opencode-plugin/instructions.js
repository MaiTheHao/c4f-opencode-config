/**
 * Adapter for OpenCode 2.6.6 native session instruction entries.
 *
 * All `ctx.session.instructions` access is confined here. When the host does
 * not expose instruction entries, or when an entry operation throws, rejects,
 * times out, or returns an unexpected shape, the capability is latched
 * unsupported and callers fall back to context injection.
 */

import * as defaultPrompts from './prompts.js';
import { createBoundedLru, withTimeout } from '../../../../shared/index.js';
import {
  createCapability,
  isArrayOf,
  probeEntryApi,
} from '../../../../shared/experimental-capability.js';

export const ROLE_INSTRUCTION_KEY = 'c4f.swarm.role';
export const DEFAULT_INSTRUCTIONS_TIMEOUT_MS = 1500;
const APPLIED_CAP = 1000;

function isRoleEntry(item) {
  return Boolean(item)
    && typeof item === 'object'
    && typeof item.key === 'string'
    && typeof item.value === 'string';
}

export function createRoleInstructions(ctx, {
  prompts = defaultPrompts,
  timeoutMs = DEFAULT_INSTRUCTIONS_TIMEOUT_MS,
} = {}) {
  const entry = probeEntryApi(ctx);
  const capability = createCapability('session.instructions.entry');
  if (!entry) capability.markUnsupported('entry-unavailable');
  const applied = createBoundedLru({ max: APPLIED_CAP });
  const callTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_INSTRUCTIONS_TIMEOUT_MS;

  function isAvailable() {
    return capability.state() !== 'unsupported';
  }

  function hasList() {
    if (!entry) return false;
    try {
      return typeof entry.list === 'function';
    } catch {
      return false;
    }
  }

  async function timedCall(label, fn) {
    try {
      if (capability.state() === 'unsupported') return { ok: false };
      const raw = fn();
      const value = await withTimeout(Promise.resolve(raw), callTimeoutMs, `instructions.${label}`);
      if (capability.state() === 'unsupported') return { ok: false };
      try {
        if (typeof capability.markAvailable === 'function') capability.markAvailable();
      } catch {
        // ignore
      }
      return { ok: true, value };
    } catch (err) {
      const reason = err?.code === 'TIMEOUT' ? `${label}-timeout` : `${label}-rejected`;
      try {
        capability.markUnsupported(reason);
      } catch {
        // ignore
      }
      return { ok: false, timedOut: err?.code === 'TIMEOUT' };
    }
  }

  async function putRole(sessionID, role) {
    if (!isAvailable()) return false;
    if (typeof sessionID !== 'string' || sessionID.length === 0) return false;
    const normalizedRole = role === 'owner' ? 'owner' : 'peer';
    const value = prompts.swarmSystemPrompt({ role: normalizedRole });
    if (applied.get(sessionID) === value) return true;

    try {
      if (hasList()) {
        const listed = await timedCall('list', () => entry.list({ sessionID }));
        if (!listed.ok) return false;
        if (!isArrayOf(listed.value, isRoleEntry)) {
          capability.markUnsupported('list-shape');
          return false;
        }
        const current = listed.value.find((item) => item.key === ROLE_INSTRUCTION_KEY);
        if (current && current.value === value) {
          applied.set(sessionID, value);
          return true;
        }
      }

      const put = await timedCall(
        'put',
        () => entry.put({ sessionID, key: ROLE_INSTRUCTION_KEY, value }),
      );
      if (!put.ok || capability.state() === 'unsupported') {
        applied.delete(sessionID);
        return false;
      }
      applied.set(sessionID, value);
      return true;
    } catch {
      capability.markUnsupported('put-threw');
      applied.delete(sessionID);
      return false;
    }
  }

  function ensureRole(sessionID, role) {
    return putRole(sessionID, role);
  }

  async function removeRole(sessionID) {
    if (typeof sessionID === 'string') applied.delete(sessionID);
    if (typeof sessionID !== 'string' || sessionID.length === 0) return false;
    if (!isAvailable()) return false;
    try {
      const removed = await timedCall(
        'remove',
        () => entry.remove({ sessionID, key: ROLE_INSTRUCTION_KEY }),
      );
      return removed.ok && capability.state() !== 'unsupported';
    } catch {
      capability.markUnsupported('remove-threw');
      return false;
    }
  }

  function clear(sessionID) {
    if (typeof sessionID === 'string') applied.delete(sessionID);
  }

  function clearAll() {
    applied.clear();
  }

  const api = {
    get available() {
      return isAvailable();
    },
    key: ROLE_INSTRUCTION_KEY,
    putRole,
    ensureRole,
    removeRole,
    clear,
    clearAll,
    timeoutMs: callTimeoutMs,
  };
  Object.defineProperty(api, 'capability', {
    value: capability,
    enumerable: false,
  });
  Object.defineProperty(api, 'applied', {
    value: applied,
    enumerable: false,
  });
  return api;
}
