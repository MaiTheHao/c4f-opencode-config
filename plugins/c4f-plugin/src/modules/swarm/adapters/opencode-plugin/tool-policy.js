/**
 * Swarm tool policy applied through the shared context pipeline (priority 90).
 *
 * The four swarm tools stay globally registered so active members (including
 * active leaf peers) keep them, but per-request visibility is removed from
 * non-members using the mutable `event.tools` map. A host without mutable
 * `event.tools` is handled safely by the pipeline (one diagnostic, no throw).
 */

export const SWARM_TOOL_NAMES = Object.freeze([
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
]);

export function applySwarmToolPolicy(event, helpers) {
  if (!event || typeof event !== 'object' || !helpers) return false;
  const sessionID = typeof helpers.sessionIDOf === 'function'
    ? helpers.sessionIDOf(event)
    : event.sessionID;
  const member = typeof helpers.isMember === 'function'
    ? helpers.isMember(sessionID)
    : false;
  if (member) return false; // Active member (any agent incl. leaf peer) keeps all four.

  let removed = 0;
  for (const name of SWARM_TOOL_NAMES) {
    if (typeof helpers.deleteTool === 'function' && helpers.deleteTool(event, name)) {
      removed += 1;
    }
  }
  return removed > 0;
}
