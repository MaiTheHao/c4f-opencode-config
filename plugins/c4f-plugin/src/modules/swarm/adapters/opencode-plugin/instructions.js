/**
 * Adapter for OpenCode 2.6.6 native session instruction entries.
 *
 * All `ctx.session.instructions` access is confined here. When the host does
 * not expose instruction entries, or when an entry operation throws, rejects,
 * or returns an unexpected shape, the capability is latched unsupported and
 * callers fall back to context injection.
 */

import * as defaultPrompts from './prompts.js';
import {
  createCapability,
  guardedCall,
  isArrayOf,
  probeEntryApi,
} from '../../../../shared/experimental-capability.js';

export const ROLE_INSTRUCTION_KEY = 'c4f.swarm.role';

function isRoleEntry(item) {
  return Boolean(item)
    && typeof item === 'object'
    && typeof item.key === 'string'
    && typeof item.value === 'string';
}

export function createRoleInstructions(ctx, { prompts = defaultPrompts } = {}) {
  const entry = probeEntryApi(ctx);
  const capability = createCapability('session.instructions.entry');
  if (!entry) capability.markUnsupported('entry-unavailable');
  const applied = new Map();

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

  async function putRole(sessionID, role) {
    if (!isAvailable()) return false;
    if (typeof sessionID !== 'string' || sessionID.length === 0) return false;
    const normalizedRole = role === 'owner' ? 'owner' : 'peer';
    const value = prompts.swarmSystemPrompt({ role: normalizedRole });
    if (applied.get(sessionID) === value) return true;

    try {
      if (hasList()) {
        const rows = await guardedCall(
          capability,
          () => entry.list({ sessionID }),
        );
        if (capability.state() === 'unsupported') return false;
        if (!isArrayOf(rows, isRoleEntry)) {
          capability.markUnsupported('list-shape');
          return false;
        }
        const current = rows.find((item) => item.key === ROLE_INSTRUCTION_KEY);
        if (current && current.value === value) {
          applied.set(sessionID, value);
          return true;
        }
      }

      await guardedCall(
        capability,
        () => entry.put({ sessionID, key: ROLE_INSTRUCTION_KEY, value }),
      );
      if (capability.state() === 'unsupported') {
        // Host state is unknown after a failed write; drop the cache so a
        // later host/API recovery cannot be masked by a stale value.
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
      await guardedCall(
        capability,
        () => entry.remove({ sessionID, key: ROLE_INSTRUCTION_KEY }),
      );
      return capability.state() !== 'unsupported';
    } catch {
      capability.markUnsupported('remove-threw');
      return false;
    }
  }

  const api = {
    get available() {
      return isAvailable();
    },
    key: ROLE_INSTRUCTION_KEY,
    putRole,
    ensureRole,
    removeRole,
  };
  Object.defineProperty(api, 'capability', {
    value: capability,
    enumerable: false,
  });
  return api;
}
