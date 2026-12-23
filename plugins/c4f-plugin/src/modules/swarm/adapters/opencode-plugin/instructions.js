/**
 * Adapter for OpenCode 2.6.6 native session instruction entries.
 *
 * All `ctx.session.instructions` access is confined here. When the host does
 * not expose instruction entries, callers fall back to context injection.
 */

import * as defaultPrompts from './prompts.js';

export const ROLE_INSTRUCTION_KEY = 'c4f.swarm.role';

export function createRoleInstructions(ctx, { prompts = defaultPrompts } = {}) {
  const entry = ctx?.session?.instructions?.entry;
  const canPut = Boolean(entry && typeof entry.put === 'function');
  const canRemove = Boolean(entry && typeof entry.remove === 'function');
  const applied = new Map();

  async function putRole(sessionID, role) {
    if (!canPut || typeof sessionID !== 'string' || sessionID.length === 0) return false;
    const normalizedRole = role === 'owner' ? 'owner' : 'peer';
    const value = prompts.swarmSystemPrompt({ role: normalizedRole });
    if (applied.get(sessionID) === value) return true;
    try {
      if (typeof entry.list === 'function') {
        try {
          const rows = await entry.list({ sessionID });
          if (Array.isArray(rows)) {
            const current = rows.find((item) => item && item.key === ROLE_INSTRUCTION_KEY);
            if (current && current.value === value) {
              applied.set(sessionID, value);
              return true;
            }
          }
        } catch {
          // Listing is an optimization; fall through to put.
        }
      }
      await entry.put({ sessionID, key: ROLE_INSTRUCTION_KEY, value });
      applied.set(sessionID, value);
      return true;
    } catch {
      return false;
    }
  }

  function ensureRole(sessionID, role) {
    return putRole(sessionID, role);
  }

  async function removeRole(sessionID) {
    if (typeof sessionID === 'string') applied.delete(sessionID);
    if (!canRemove || typeof sessionID !== 'string' || sessionID.length === 0) return false;
    try {
      await entry.remove({ sessionID, key: ROLE_INSTRUCTION_KEY });
      return true;
    } catch {
      return false;
    }
  }

  return {
    available: canPut,
    key: ROLE_INSTRUCTION_KEY,
    putRole,
    ensureRole,
    removeRole,
  };
}
