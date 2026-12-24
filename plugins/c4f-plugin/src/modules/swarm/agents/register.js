function clonePermissions(permissions) {
  return permissions.map((rule) => ({
    action: rule.action,
    resource: rule.resource,
    effect: rule.effect,
  }));
}

function applyDefinition(agent, definition) {
  agent.name = definition.name;
  agent.description = definition.description;
  agent.mode = definition.mode;
  agent.hidden = definition.hidden;
  agent.system = definition.system;
  agent.permissions = clonePermissions(definition.permissions);
  if (definition.model !== undefined) {
    agent.model = {
      providerID: definition.model.providerID,
      id: definition.model.id,
      ...(definition.model.variant !== undefined ? { variant: definition.model.variant } : {}),
    };
  }
  if (definition.steps !== undefined) {
    agent.steps = definition.steps;
  }
}

export async function registerSwarmAgents(ctx, registry) {
  if (typeof ctx?.agent?.transform !== 'function') return undefined;
  if (!registry || typeof registry.list !== 'function' || typeof registry.agentId !== 'function') {
    throw new TypeError('registerSwarmAgents requires a swarm agent registry');
  }
  const definitions = registry.list();
  if (definitions.length === 0) return undefined;
  return ctx.agent.transform((editor) => {
    for (const definition of definitions) {
      editor.update(registry.agentId(definition.id), (agent) => {
        applyDefinition(agent, definition);
      });
    }
  });
}
