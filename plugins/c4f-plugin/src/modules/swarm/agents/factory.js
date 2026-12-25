import { configError } from './config-error.js';

export const SWARM_AGENT_PREFIX = 'swarm/';

export function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MODES = new Set(['primary', 'all', 'subagent']);
const EFFECTS = new Set(['allow', 'ask', 'deny']);
const ALLOWED_FIELDS = new Set([
  'id',
  'name',
  'description',
  'mode',
  'hidden',
  'system',
  'permissions',
  'model',
  'steps',
]);
const MODEL_FIELDS = new Set(['providerID', 'id', 'variant']);
const RULE_FIELDS = new Set(['action', 'resource', 'effect']);

function assertKnownFields(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw configError(`Unknown ${label} field: ${key}`, { field: key });
    }
  }
}

function normalizeRule(rule, { label = 'permission rule' } = {}) {
  if (!isPlainObject(rule)) {
    throw configError(`${label} must be an object`);
  }
  assertKnownFields(rule, RULE_FIELDS, label);
  if (typeof rule.action !== 'string' || rule.action.trim().length === 0) {
    throw configError(`${label}.action must be a non-empty string`, { field: 'action' });
  }
  if (typeof rule.resource !== 'string' || rule.resource.trim().length === 0) {
    throw configError(`${label}.resource must be a non-empty string`, { field: 'resource' });
  }
  if (typeof rule.effect !== 'string' || !EFFECTS.has(rule.effect)) {
    throw configError(`${label}.effect must be allow, ask, or deny`, { field: 'effect' });
  }
  return Object.freeze({
    action: rule.action,
    resource: rule.resource,
    effect: rule.effect,
  });
}

export function permissionRule(action, resource, effect) {
  return normalizeRule({ action, resource, effect });
}

export function mergePermissionRules(...ruleLists) {
  const merged = [];
  for (const list of ruleLists) {
    if (!Array.isArray(list)) {
      throw configError('permission rule list must be an array');
    }
    for (const rule of list) {
      merged.push(normalizeRule(rule));
    }
  }
  return merged;
}

function normalizeModel(model) {
  if (!isPlainObject(model)) {
    throw configError('model must be an object');
  }
  assertKnownFields(model, MODEL_FIELDS, 'model');
  if (typeof model.providerID !== 'string' || model.providerID.trim().length === 0) {
    throw configError('model.providerID must be a non-empty string', { field: 'providerID' });
  }
  if (typeof model.id !== 'string' || model.id.trim().length === 0) {
    throw configError('model.id must be a non-empty string', { field: 'id' });
  }
  const out = { providerID: model.providerID, id: model.id };
  if (model.variant !== undefined) {
    if (typeof model.variant !== 'string' || model.variant.trim().length === 0) {
      throw configError('model.variant must be a non-empty string', { field: 'variant' });
    }
    out.variant = model.variant;
  }
  return Object.freeze(out);
}

function normalizePermissions(permissions) {
  if (permissions === undefined) return Object.freeze([]);
  if (!Array.isArray(permissions)) {
    throw configError('permissions must be an array');
  }
  return Object.freeze(permissions.map((rule) => normalizeRule(rule)));
}

export function defineSwarmAgent(spec) {
  if (!isPlainObject(spec)) {
    throw configError('swarm agent definition must be an object');
  }
  assertKnownFields(spec, ALLOWED_FIELDS, 'definition');

  if (typeof spec.id !== 'string' || !ID_RE.test(spec.id)) {
    throw configError('id must be lowercase [a-z0-9][a-z0-9_-]{0,31}', { field: 'id' });
  }
  const id = spec.id;

  let name = id;
  if (spec.name !== undefined) {
    if (typeof spec.name !== 'string' || spec.name.trim().length === 0) {
      throw configError('name must be a non-empty string', { field: 'name' });
    }
    name = spec.name;
  }

  let description = '';
  if (spec.description !== undefined) {
    if (typeof spec.description !== 'string') {
      throw configError('description must be a string', { field: 'description' });
    }
    description = spec.description;
  }

  const mode = spec.mode === undefined ? 'primary' : spec.mode;
  if (typeof mode !== 'string' || !MODES.has(mode)) {
    throw configError('mode must be primary, all, or subagent', { field: 'mode' });
  }

  const hidden = spec.hidden === undefined ? false : spec.hidden;
  if (typeof hidden !== 'boolean') {
    throw configError('hidden must be a boolean', { field: 'hidden' });
  }

  const system = spec.system === undefined ? '' : spec.system;
  if (typeof system !== 'string') {
    throw configError('system must be a string', { field: 'system' });
  }

  const permissions = normalizePermissions(spec.permissions);

  let model;
  if (spec.model !== undefined) model = normalizeModel(spec.model);

  let steps;
  if (spec.steps !== undefined) {
    if (!Number.isInteger(spec.steps) || spec.steps <= 0) {
      throw configError('steps must be a positive integer', { field: 'steps' });
    }
    steps = spec.steps;
  }

  const definition = {
    id,
    name,
    description,
    mode,
    hidden,
    system,
    permissions,
  };
  if (model !== undefined) definition.model = model;
  if (steps !== undefined) definition.steps = steps;

  return Object.freeze(definition);
}
