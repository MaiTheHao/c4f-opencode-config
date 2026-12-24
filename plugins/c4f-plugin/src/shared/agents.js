/**
 * Leaf subagent ids mirrored from the repo `agents/**` definitions.
 * Leaf agents cannot dispatch subagents; shared context consumers use this
 * gate to skip orchestrator-only prompt sections and tools.
 */
export const LEAF_AGENT_IDS = Object.freeze(new Set([
  'slaves/builder/worker',
  'slaves/builder/scout',
  'slaves/builder/reviewer',
  'slaves/planner/analyzer',
  'slaves/planner/critic',
  'slaves/planner/webscout',
  'research/sub/auditor',
  'research/sub/researcher',
  'research/sub/scout',
]));

/** Extract a string agent id from a string or `{ id | name }` object. */
export function agentIdOf(agent) {
  if (typeof agent === 'string') return agent;
  if (!agent || typeof agent !== 'object') return undefined;
  const id = agent.id ?? agent.name;
  return typeof id === 'string' ? id : undefined;
}

/** Return true when `agent` resolves to one of the leaf subagent ids. */
export function isLeafAgent(agent) {
  const id = agentIdOf(agent);
  return typeof id === 'string' && LEAF_AGENT_IDS.has(id);
}
