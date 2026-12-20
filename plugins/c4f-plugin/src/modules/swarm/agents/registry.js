import _ from 'lodash';
import { SWARM_AGENT_PREFIX } from './factory.js';
import { configError } from './config-error.js';

export function createSwarmAgentRegistry(definitions = []) {
  if (!Array.isArray(definitions)) {
    throw configError('definitions must be an array');
  }
  const order = [];
  const byId = new Map();
  for (const definition of definitions) {
    if (!_.isPlainObject(definition) || typeof definition.id !== 'string') {
      throw configError('definition must be a normalized swarm agent');
    }
    if (byId.has(definition.id)) {
      throw configError(`Duplicate swarm agent id: ${definition.id}`, { id: definition.id });
    }
    byId.set(definition.id, definition);
    order.push(definition.id);
  }

  function list() {
    return order.map((id) => byId.get(id));
  }

  function get(id) {
    return byId.get(id) ?? null;
  }

  function has(id) {
    return byId.has(id);
  }

  function agentId(id) {
    return `${SWARM_AGENT_PREFIX}${id}`;
  }

  return { list, get, has, agentId };
}
