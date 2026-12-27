import { createHash } from 'node:crypto';
import { BusError } from '../../contract/domain-errors.js';
import { parseModelReferenceString } from '../../contract/board-schemas.js';
import { MESSAGE_KIND } from '../../contract/constants.js';
import {
  enrichModelRow,
  normalizeVariantId,
  stripPersistentModelRef,
  variantIdsFromRow,
} from '../../core/model-capabilities.js';
import { buildPromptMetadata } from './origin-acl.js';
import { listAgents as discoverAgentRows } from './agents.js';

const CHAT_MODEL_TYPES = ['chat'];
const PRIMARY_MODES = new Set(['primary', 'all']);
export const AGENT_CACHE_TTL_MS = 60000;
export const MODEL_CACHE_TTL_MS = 60000;

function deterministicMessageId(kind, parts) {
  const hash = createHash('sha256')
    .update(parts.map((part) => (part === undefined || part === null ? '' : String(part))).join('\u0000'))
    .digest('hex')
    .slice(0, 32);
  return `msg_${kind}_${hash}`;
}

function deliveryError(err, action) {
  if (err instanceof BusError && err.code === 'DELIVERY_FAILED') return err;
  return new BusError('DELIVERY_FAILED', {
    message: err && typeof err.message === 'string' ? err.message : String(err),
    action,
  });
}

function isPrimaryMode(mode) {
  return PRIMARY_MODES.has(mode);
}

function mapNativeRow(row, { includeLocation = false } = {}) {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || row.id.length === 0) {
    return null;
  }
  const mode = typeof row.mode === 'string' ? row.mode : 'primary';
  if (!isPrimaryMode(mode)) return null;
  if (row.hidden === true) return null;
  const mapped = {
    id: row.id,
    name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.id,
    description: typeof row.description === 'string' ? row.description : '',
    mode,
    hidden: Boolean(row.hidden),
    source: 'native',
  };
  if (includeLocation) {
    if (row.scope !== undefined) mapped.scope = row.scope;
    if (row.file !== undefined) mapped.file = row.file;
  }
  return mapped;
}

export function createOpenCodeRuntime({ ctx, prompts, rootDir, registry, now: nowOption, agentCacheTtlMs } = {}) {
  let primaryAgentsCache = [];
  let primaryAgentsAt = null;
  const now = typeof nowOption === 'function' ? nowOption : Date.now;
  const cacheTtlMs = Number.isFinite(agentCacheTtlMs) && agentCacheTtlMs >= 0
    ? agentCacheTtlMs
    : AGENT_CACHE_TTL_MS;
  let chatModelsCache = null;
  let chatModelsAt = null;
  let chatModelsInFlight = null;

  async function loadChatModels({ refresh = false } = {}) {
    if (
      !refresh
      && Array.isArray(chatModelsCache)
      && chatModelsAt !== null
      && now() - chatModelsAt < MODEL_CACHE_TTL_MS
    ) {
      return chatModelsCache;
    }
    if (!refresh && chatModelsInFlight) return chatModelsInFlight;
    const promise = (async () => {
      try {
        if (!ctx?.model || typeof ctx.model.list !== 'function') return [];
        const result = await ctx.model.list({ types: CHAT_MODEL_TYPES });
        return Array.isArray(result?.data) ? result.data : [];
      } catch {
        return [];
      }
    })();
    if (!refresh) chatModelsInFlight = promise;
    let rows;
    try {
      rows = await promise;
    } finally {
      if (!refresh && chatModelsInFlight === promise) chatModelsInFlight = null;
    }
    chatModelsCache = rows;
    chatModelsAt = now();
    return rows;
  }

  function modelValidationError(reason) {
    return new BusError('INVALID_ACTION', {
      field: 'model',
      reason: reason ?? 'model must be a non-empty string',
    });
  }

  function variantValidationError(reason) {
    return new BusError('INVALID_ACTION', {
      field: 'variant',
      reason: reason ?? 'variant must be a non-empty string',
    });
  }

  function normalizeExplicitVariant(options) {
    if (options === undefined) return undefined;
    let value = options;
    if (value && typeof value === 'object') value = value.variant;
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw variantValidationError();
    }
    const variant = value.trim();
    if (variant.includes('#')) {
      throw variantValidationError('variant must not contain #');
    }
    return normalizeVariantId(variant);
  }

  function validateVariantForRow(row, variant, modelLabel) {
    const ids = variantIdsFromRow(row);
    if (ids === undefined) return;
    if (!ids.includes(variant)) {
      throw new BusError('INVALID_ACTION', {
        field: 'variant',
        reason: `unknown model variant "${variant}" for ${modelLabel}`,
        variant,
        availableVariants: ids,
      });
    }
  }

  function findCatalogEntry(models, base) {
    let entry = models.find(
      (m) => m && typeof m === 'object' && `${m.providerID}/${m.id}` === base,
    );
    if (!entry) {
      entry = models.find((m) => m && typeof m === 'object' && m.id === base);
    }
    if (!entry) {
      const slash = base.indexOf('/');
      if (slash > 0 && slash < base.length - 1) {
        const providerID = base.slice(0, slash);
        const id = base.slice(slash + 1);
        entry = models.find(
          (m) => m && typeof m === 'object' && m.providerID === providerID && m.id === id,
        );
      }
    }
    return entry;
  }

  function canonicalModelRef(providerID, id, variant) {
    return {
      id,
      providerID,
      ...(variant !== undefined ? { variant } : {}),
    };
  }

  async function resolveModelRef(model, options) {
    const explicitVariant = normalizeExplicitVariant(options);
    if (model === undefined || model === null || model === '') {
      if (explicitVariant !== undefined) {
        throw modelValidationError('variant requires a model');
      }
      return undefined;
    }

    if (typeof model === 'object' && !Array.isArray(model)) {
      if (
        typeof model.id !== 'string'
        || model.id.trim().length === 0
        || typeof model.providerID !== 'string'
        || model.providerID.trim().length === 0
      ) {
        throw modelValidationError();
      }
      const id = model.id.trim();
      const providerID = model.providerID.trim();
      if (id.includes('#')) {
        throw modelValidationError('model.id must not contain #variant; pass model.variant');
      }
      let variant;
      if (model.variant !== undefined) {
        if (typeof model.variant !== 'string' || model.variant.trim().length === 0) {
          throw variantValidationError();
        }
        const rawVariant = model.variant.trim();
        if (rawVariant.includes('#')) {
          throw variantValidationError('variant must not contain #');
        }
        variant = normalizeVariantId(rawVariant);
      }
      if (explicitVariant !== undefined) {
        if (variant !== undefined && variant !== explicitVariant) {
          throw variantValidationError('variant conflicts with model variant');
        }
        variant = explicitVariant;
      }
      if (variant !== undefined) {
        const models = await loadChatModels();
        const entry = models.find(
          (m) => m && typeof m === 'object' && m.providerID === providerID && m.id === id,
        );
        validateVariantForRow(entry, variant, `${providerID}/${id}`);
      }
      return canonicalModelRef(providerID, id, variant);
    }

    if (typeof model !== 'string') {
      throw modelValidationError();
    }

    const parsed = parseModelReferenceString(model);
    let variant = parsed.variant === undefined ? undefined : normalizeVariantId(parsed.variant);
    if (explicitVariant !== undefined) {
      if (variant !== undefined && variant !== explicitVariant) {
        throw variantValidationError('variant conflicts with model #variant suffix');
      }
      variant = explicitVariant;
    }

    const models = await loadChatModels();
    const entry = findCatalogEntry(models, parsed.base);
    if (
      !entry
      || typeof entry.id !== 'string'
      || entry.id.trim().length === 0
      || typeof entry.providerID !== 'string'
      || entry.providerID.trim().length === 0
    ) {
      throw modelValidationError();
    }
    const id = entry.id.trim();
    const providerID = entry.providerID.trim();
    if (variant !== undefined) {
      validateVariantForRow(entry, variant, `${providerID}/${id}`);
    }
    return canonicalModelRef(providerID, id, variant);
  }

  async function resolveModel(model, options) {
    return resolveModelRef(model, options);
  }

  async function switchModel(input = {}) {
    const { sessionID, model, variant } = input;
    if (typeof sessionID !== 'string' || sessionID.trim().length === 0) {
      throw new BusError('INVALID_ACTION', { field: 'sessionID' });
    }
    const resolved = await resolveModelRef(
      model,
      variant !== undefined ? { variant } : undefined,
    );
    if (!resolved) throw modelValidationError();
    if (!ctx?.session || typeof ctx.session.switchModel !== 'function') {
      throw new BusError('DELIVERY_FAILED', {
        message: 'session.switchModel is not available',
        action: 'switchModel',
      });
    }
    try {
      await ctx.session.switchModel({
        sessionID,
        model: canonicalModelRef(resolved.providerID, resolved.id, resolved.variant),
      });
    } catch (err) {
      throw deliveryError(err, 'switchModel');
    }
  }

  async function inheritedModelFor(parentSessionID) {
    if (typeof parentSessionID !== 'string' || parentSessionID.length === 0) return undefined;
    if (!ctx?.session || typeof ctx.session.get !== 'function') return undefined;
    try {
      const info = await ctx.session.get({ sessionID: parentSessionID });
      const parentModel = info?.model;
      if (!parentModel) return undefined;
      const stripped = stripPersistentModelRef(parentModel);
      if (stripped === parentModel) return undefined;
      if (!stripped) return undefined;
      return await resolveModelRef(stripped);
    } catch {
      return undefined;
    }
  }

  async function resolveInheritedModel(parentSessionID) {
    return inheritedModelFor(parentSessionID);
  }

  async function createPeerSession(input = {}) {
    const {
      name,
      model,
      variant,
      agent,
      workspacePath,
      rootDir: sessionRootDir,
      parentSessionID,
      skipParentModelLookup = false,
    } = input;
    const explicitModel = await resolveModelRef(
      model,
      variant !== undefined ? { variant } : undefined,
    );
    const resolvedModel = explicitModel
      ?? (skipParentModelLookup ? undefined : await inheritedModelFor(parentSessionID));
    const directory = workspacePath ?? sessionRootDir;

    const createArgs = {
      title: name,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(agent ? { agent } : {}),
      location: { directory },
    };

    let created;
    try {
      created = await ctx.session.create(createArgs);
    } catch (err) {
      throw deliveryError(err, 'createPeerSession');
    }

    const sessionID = created?.id;
    if (typeof sessionID !== 'string' || sessionID.length === 0) {
      throw new BusError('DELIVERY_FAILED', {
        message: 'session.create did not return Session.Info.id',
        action: 'createPeerSession',
      });
    }

    return { sessionID, workspacePath: directory };
  }

  async function briefPeer(input = {}) {
    const { sessionID, space, name, channel, seq, from } = input;
    const text = prompts.peerBriefing(input);
    const id = deterministicMessageId('brief', [space, seq, name]);
    const metadata = buildPromptMetadata({
      sessionID,
      space,
      seq,
      channel,
      from: from ?? 'coordinator',
      kind: MESSAGE_KIND.BRIEF,
    });

    try {
      await ctx.session.prompt({
        sessionID,
        id,
        text,
        delivery: 'steer',
        resume: true,
        metadata,
      });
    } catch (err) {
      throw deliveryError(err, 'briefPeer');
    }
  }

  async function wakeMember(input = {}) {
    const {
      sessionID,
      space,
      name,
      seq,
      channel,
      from,
      kind = MESSAGE_KIND.POST,
      delivery = 'steer',
    } = input;
    const opts = { ...input, kind, delivery };
    const text = prompts.boardWakeText(opts);
    const id = deterministicMessageId('wake', [space, seq, sessionID]);
    const metadata = buildPromptMetadata({
      sessionID,
      space,
      seq,
      channel,
      from,
      kind,
    });

    try {
      await ctx.session.prompt({
        sessionID,
        id,
        text,
        delivery,
        resume: true,
        metadata,
      });
    } catch (err) {
      throw deliveryError(err, 'wakeMember');
    }
  }

  async function sendPrompt(input = {}) {
    const { sessionID, text, delivery = 'steer' } = input;
    try {
      await ctx.session.prompt({
        sessionID,
        text,
        delivery,
        resume: true,
      });
    } catch (err) {
      throw deliveryError(err, 'sendPrompt');
    }
  }

  async function interruptTurn(sessionID) {
    try {
      await ctx.session.interrupt({ sessionID, resume: false });
    } catch (err) {
      throw deliveryError(err, 'interruptTurn');
    }
  }

  async function listModels() {
    const rows = await loadChatModels({ refresh: true });
    return rows.map(enrichModelRow);
  }

  function scanOptions(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const projectDir =
      opts.projectDir ?? opts.cwd ?? rootDir ?? ctx?.location?.directory ?? process.cwd();
    return { ...opts, projectDir };
  }

  async function listAgents(options = {}) {
    try {
      return await discoverAgentRows(scanOptions(options));
    } catch {
      return [];
    }
  }

  async function readCtxAgentRows() {
    if (typeof ctx?.agent?.list !== 'function') return null;
    try {
      const result = await ctx.agent.list();
      if (Array.isArray(result)) return result;
      if (result && Array.isArray(result.data)) return result.data;
      return null;
    } catch {
      return null;
    }
  }

  function registryRows() {
    if (!registry || typeof registry.list !== 'function') return [];
    const rows = [];
    for (const definition of registry.list()) {
      if (!definition || typeof definition.id !== 'string') continue;
      if (!isPrimaryMode(definition.mode ?? 'primary')) continue;
      if (definition.hidden === true) continue;
      const canonical = typeof registry.agentId === 'function'
        ? registry.agentId(definition.id)
        : `swarm/${definition.id}`;
      rows.push({
        id: canonical,
        name: typeof definition.name === 'string' && definition.name.length > 0
          ? definition.name
          : definition.id,
        description: typeof definition.description === 'string' ? definition.description : '',
        mode: definition.mode ?? 'primary',
        hidden: Boolean(definition.hidden),
        source: 'swarm',
      });
    }
    return rows;
  }

  function mergeAgentRows(nativeRows) {
    const merged = new Map();
    for (const row of nativeRows) merged.set(row.id, row);
    for (const row of registryRows()) merged.set(row.id, row);
    return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async function listPrimaryAgents(options = {}) {
    const ctxRows = await readCtxAgentRows();
    let nativeRows;
    if (ctxRows !== null) {
      nativeRows = ctxRows
        .map((row) => mapNativeRow(row))
        .filter(Boolean);
    } else {
      let scanned = [];
      try {
        scanned = await discoverAgentRows(scanOptions(options));
      } catch {
        scanned = [];
      }
      nativeRows = scanned
        .map((row) => mapNativeRow(row, { includeLocation: true }))
        .filter(Boolean);
    }
    const merged = mergeAgentRows(nativeRows);
    primaryAgentsCache = merged.map((row) => ({ ...row }));
    primaryAgentsAt = now();
    return merged.map((row) => ({ ...row }));
  }

  function peekPrimaryAgents() {
    return primaryAgentsCache.map((row) => ({ ...row }));
  }

  function hasFreshPrimaryAgents() {
    if (primaryAgentsCache.length === 0) return false;
    if (primaryAgentsAt === null) return true;
    return now() - primaryAgentsAt < cacheTtlMs;
  }

  async function resolveAgentId(requested) {
    const raw = typeof requested === 'string' ? requested.trim() : '';
    if (raw.length === 0) {
      throw new BusError('INVALID_ACTION', { field: 'agent' });
    }
    const agents = hasFreshPrimaryAgents()
      ? peekPrimaryAgents()
      : await listPrimaryAgents();
    const match = agents.find(
      (row) => row.id === raw && isPrimaryMode(row.mode) && row.hidden !== true,
    );
    if (!match) {
      throw new BusError('INVALID_ACTION', { field: 'agent', agent: requested });
    }
    return match.id;
  }

  return {
    createPeerSession,
    resolveInheritedModel,
    briefPeer,
    wakeMember,
    sendPrompt,
    interruptTurn,
    resolveModel,
    switchModel,
    listModels,
    listAgents,
    listPrimaryAgents,
    peekPrimaryAgents,
    hasFreshPrimaryAgents,
    resolveAgentId,
    get primaryAgentsAt() {
      return primaryAgentsAt;
    },
  };
}
