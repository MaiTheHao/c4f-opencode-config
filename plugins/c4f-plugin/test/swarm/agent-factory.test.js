import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SWARM_AGENT_PREFIX,
  defineSwarmAgent,
  permissionRule,
  mergePermissionRules,
} from '../../src/modules/swarm/agents/factory.js';
import { createSwarmAgentRegistry } from '../../src/modules/swarm/agents/registry.js';
import { registerSwarmAgents } from '../../src/modules/swarm/agents/register.js';
import { SWARM_AGENT_DEFINITIONS } from '../../src/modules/swarm/agents/definitions/index.js';

test('defineSwarmAgentAcceptsValidSpec', () => {
  assert.equal(SWARM_AGENT_PREFIX, 'swarm/');
  assert.deepEqual(SWARM_AGENT_DEFINITIONS, []);

  const minimal = defineSwarmAgent({ id: 'builder' });
  assert.deepEqual(minimal, {
    id: 'builder',
    name: 'builder',
    description: '',
    mode: 'primary',
    hidden: false,
    system: '',
    permissions: [],
  });
  assert.equal(Object.isFrozen(minimal), true);
  assert.equal(Object.isFrozen(minimal.permissions), true);

  const full = defineSwarmAgent({
    id: 'planner',
    name: 'Swarm Planner',
    description: 'Plans work',
    mode: 'all',
    hidden: true,
    system: 'Plan carefully.',
    permissions: [{ action: 'edit', resource: '*', effect: 'ask' }],
    model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
    steps: 12,
  });
  assert.equal(full.name, 'Swarm Planner');
  assert.equal(full.mode, 'all');
  assert.equal(full.hidden, true);
  assert.equal(full.system, 'Plan carefully.');
  assert.deepEqual(full.permissions, [{ action: 'edit', resource: '*', effect: 'ask' }]);
  assert.deepEqual(full.model, { providerID: 'openai', id: 'gpt-5', variant: 'high' });
  assert.equal(full.steps, 12);
  assert.equal(Object.isFrozen(full.model), true);
  assert.equal(Object.isFrozen(full.permissions[0]), true);

  const subagent = defineSwarmAgent({ id: 'helper-1', mode: 'subagent' });
  assert.equal(subagent.mode, 'subagent');
});

test('defineSwarmAgentRejectsBadSpec', () => {
  assert.throws(() => defineSwarmAgent('builder'), /definition/);
  assert.throws(() => defineSwarmAgent({}), /id/);
  assert.throws(() => defineSwarmAgent({ id: 'Builder' }), /id/);
  assert.throws(() => defineSwarmAgent({ id: 'bad/id' }), /id/);
  assert.throws(() => defineSwarmAgent({ id: 'builder', extra: true }), /Unknown definition field/);
  assert.throws(() => defineSwarmAgent({ id: 'builder', name: '  ' }), /name/);
  assert.throws(() => defineSwarmAgent({ id: 'builder', mode: 'worker' }), /mode/);
  assert.throws(() => defineSwarmAgent({ id: 'builder', hidden: 'no' }), /hidden/);
  assert.throws(() => defineSwarmAgent({ id: 'builder', system: 42 }), /system/);
  assert.throws(
    () => defineSwarmAgent({ id: 'builder', permissions: [{ action: 'edit', resource: '*', effect: 'maybe' }] }),
    /effect/,
  );
  assert.throws(
    () => defineSwarmAgent({ id: 'builder', permissions: [{ action: '', resource: '*', effect: 'allow' }] }),
    /action/,
  );
  assert.throws(
    () => defineSwarmAgent({ id: 'builder', permissions: [{ action: 'edit', resource: '*', effect: 'allow', extra: 1 }] }),
    /Unknown permission rule field/,
  );
  assert.throws(() => defineSwarmAgent({ id: 'builder', permissions: 'allow' }), /permissions/);
  assert.throws(() => defineSwarmAgent({ id: 'builder', model: { providerID: 'x' } }), /model.id/);
  assert.throws(() => defineSwarmAgent({ id: 'builder', model: { id: 'x', providerID: 'p', extra: 1 } }), /Unknown model field/);
  assert.throws(
    () => defineSwarmAgent({ id: 'builder', model: { id: 'x', providerID: 'p', variant: '' } }),
    /model\.variant/,
  );
  assert.throws(
    () => defineSwarmAgent({ id: 'builder', model: { id: 'x', providerID: 'p', variant: '  ' } }),
    /model\.variant/,
  );
  assert.throws(
    () => defineSwarmAgent({ id: 'builder', model: { id: 'x', providerID: 'p', variant: 42 } }),
    /model\.variant/,
  );
  assert.throws(() => defineSwarmAgent({ id: 'builder', steps: 0 }), /steps/);
  assert.throws(() => defineSwarmAgent({ id: 'builder', steps: 1.5 }), /steps/);
});

test('permissionHelpersPreserveOrder', () => {
  const one = permissionRule('edit', '*', 'allow');
  assert.deepEqual(one, { action: 'edit', resource: '*', effect: 'allow' });

  const first = [permissionRule('edit', '*', 'deny')];
  const second = [
    permissionRule('edit', 'src/**', 'allow'),
    permissionRule('shell', 'rm *', 'deny'),
  ];
  const merged = mergePermissionRules(first, [], second);
  assert.deepEqual(merged.map((rule) => `${rule.action}:${rule.resource}:${rule.effect}`), [
    'edit:*:deny',
    'edit:src/**:allow',
    'shell:rm *:deny',
  ]);
  assert.equal(first.length, 1, 'inputs are not mutated');
  assert.equal(second.length, 2, 'inputs are not mutated');
  assert.notEqual(merged[0], first[0], 'rules are cloned');
  assert.deepEqual(mergePermissionRules(), []);
  assert.throws(() => mergePermissionRules('nope'), /array/);
  assert.throws(() => permissionRule('edit', '*', 'sometimes'), /effect/);
});

test('registryRejectsDuplicateId', () => {
  const a = defineSwarmAgent({ id: 'builder', description: 'builds' });
  const b = defineSwarmAgent({ id: 'planner', description: 'plans' });
  const registry = createSwarmAgentRegistry([b, a]);
  assert.deepEqual(registry.list().map((definition) => definition.id), ['planner', 'builder']);
  assert.equal(registry.get('builder'), a);
  assert.equal(registry.get('missing'), null);
  assert.equal(registry.has('builder'), true);
  assert.equal(registry.has('missing'), false);
  assert.equal(registry.agentId('builder'), 'swarm/builder');
  assert.match(registry.agentId('builder'), /^swarm\//);
  assert.notEqual(registry.list(), registry.list());

  assert.throws(
    () => createSwarmAgentRegistry([a, defineSwarmAgent({ id: 'builder' })]),
    /Duplicate/,
  );
});

test('registerSwarmAgentsUpsertsOnlyNamespaced', async () => {
  const registry = createSwarmAgentRegistry([
    defineSwarmAgent({
      id: 'builder',
      name: 'Builder',
      description: 'Builds',
      mode: 'all',
      hidden: false,
      system: 'Be careful.',
      permissions: [{ action: 'edit', resource: '*', effect: 'allow' }],
      model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
      steps: 4,
    }),
  ]);

  const updates = new Map();
  let transformCalls = 0;
  const ctx = {
    agent: {
      transform: async (callback) => {
        transformCalls += 1;
        callback({
          update(id, updater) {
            const target = { id, untouched: true };
            updater(target);
            updates.set(id, target);
          },
        });
      },
    },
  };

  await registerSwarmAgents(ctx, registry);
  assert.equal(transformCalls, 1);
  assert.deepEqual([...updates.keys()], ['swarm/builder']);
  const applied = updates.get('swarm/builder');
  assert.equal(applied.untouched, true);
  assert.equal(applied.name, 'Builder');
  assert.equal(applied.description, 'Builds');
  assert.equal(applied.mode, 'all');
  assert.equal(applied.hidden, false);
  assert.equal(applied.system, 'Be careful.');
  assert.deepEqual(applied.permissions, [{ action: 'edit', resource: '*', effect: 'allow' }]);
  assert.deepEqual(applied.model, { providerID: 'openai', id: 'gpt-5', variant: 'high' });
  assert.equal(applied.steps, 4);
  assert.notEqual(applied.permissions, registry.get('builder').permissions);
  assert.notEqual(applied.permissions[0], registry.get('builder').permissions[0]);
  assert.notEqual(applied.model, registry.get('builder').model);
  assert.deepEqual(Object.keys(applied.model).sort(), ['id', 'providerID', 'variant']);

  await registerSwarmAgents({}, registry);
  await registerSwarmAgents(null, registry);
});


test('registerSwarmAgentsCopiesModelVariant', async () => {
  const registry = createSwarmAgentRegistry([
    {
      id: 'forged',
      name: 'Forged',
      description: '',
      mode: 'primary',
      hidden: false,
      system: '',
      permissions: [],
      model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
    },
  ]);
  const updates = new Map();
  const ctx = {
    agent: {
      transform: async (callback) => {
        callback({
          update(id, updater) {
            const target = { id };
            updater(target);
            updates.set(id, target);
          },
        });
      },
    },
  };
  await registerSwarmAgents(ctx, registry);
  const applied = updates.get('swarm/forged');
  assert.deepEqual(applied.model, { providerID: 'openai', id: 'gpt-5', variant: 'high' });
  assert.equal(applied.model.variant, 'high');
});
