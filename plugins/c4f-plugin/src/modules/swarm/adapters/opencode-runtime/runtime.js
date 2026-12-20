import { createHash } from 'node:crypto';
import { BusError } from '../../contract/domain-errors.js';
import { MESSAGE_KIND } from '../../contract/constants.js';
import { buildPromptMetadata } from './origin-acl.js';
import { listAgents as discoverAgentRows } from './agents.js';

const CHAT_MODEL_TYPES = ['chat'];
const PRIMARY_MODES = new Set(['primary', 'all']);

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

export function createOpenCodeRuntime({ ctx, prompts, rootDir, registry } = {}) {
  let primaryAgentsCache = [];

  async function loadChatModels() {
    try {
      if (!ctx?.model || typeof ctx.model.list !== 'function') return [];
      const result = await ctx.model.list({ types: CHAT_MODEL_TYPES });
      return Array.isArray(result?.data) ? result.data : [];
    } catch {
      return [];
    }
  }

  async function resolveModelRef(model) {
    if (model === undefined || model === null || model === '') return undefined;

    if (typeof model === 'object' && !Array.isArray(model)) {
      if (
        typeof model.id !== 'string' ||
        model.id.length === 0 ||
        typeof model.providerID !== 'string' ||
        model.providerID.length === 0
      ) {
        throw new BusError('INVALID_ACTION', { field: 'model' });
      }
      return model;
    }

    if (typeof model !== 'string') {
      throw new BusError('INVALID_ACTION', { field: 'model' });
    }

    const requested = model.trim();
    if (requested.length === 0) {
      throw new BusError('INVALID_ACTION', { field: 'model' });
    }

    const models = await loadChatModels();
    let entry = models.find(
      (m) => m && typeof m === 'object' && `${m.providerID}/${m.id}` === requested,
    );
    if (!entry) {
      entry = models.find((m) => m && typeof m === 'object' && m.id === requested);
    }
    if (!entry) {
      const slash = requested.indexOf('/');
      if (slash > 0 && slash < requested.length - 1) {
        const providerID = requested.slice(0, slash);
        const id = requested.slice(slash + 1);
        entry = models.find(
          (m) => m && typeof m === 'object' && m.providerID === providerID && m.id === id,
        );
      }
    }

    if (
      !entry ||
      typeof entry.id !== 'string' ||
      entry.id.length === 0 ||
      typeof entry.providerID !== 'string' ||
      entry.providerID.length === 0
    ) {
      throw new BusError('INVALID_ACTION', { field: 'model' });
    }

    const ref = { id: entry.id, providerID: entry.providerID };
    if (entry.variant !== undefined) ref.variant = entry.variant;
    return ref;
  }

  async function createPeerSession(input = {}) {
    const { name, model, agent, workspacePath, rootDir: sessionRootDir } = input;
    const resolvedModel = await resolveModelRef(model);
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
    try {
      if (!ctx?.model || typeof ctx.model.list !== 'function') return [];
      const result = await ctx.model.list({ types: CHAT_MODEL_TYPES });
      return Array.isArray(result?.data) ? result.data : [];
    } catch {
      return [];
    }
  }

  function scanOptions(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const projectDir =
      opts.projectDir ?? opts.cwd ?? rootDir ?? ctx?.location?.directory ?? process.cwd();
    return { ...opts, projectDir };
  }

  async function listAgents(options = {}) {
    try {
      return discoverAgentRows(scanOptions(options));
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
        scanned = discoverAgentRows(scanOptions(options));
      } catch {
        scanned = [];
      }
      nativeRows = scanned
        .map((row) => mapNativeRow(row, { includeLocation: true }))
        .filter(Boolean);
    }
    const merged = mergeAgentRows(nativeRows);
    primaryAgentsCache = merged.map((row) => ({ ...row }));
    return merged.map((row) => ({ ...row }));
  }

  function peekPrimaryAgents() {
    return primaryAgentsCache.map((row) => ({ ...row }));
  }

  async function resolveAgentId(requested) {
    const raw = typeof requested === 'string' ? requested.trim() : '';
    if (raw.length === 0) {
      throw new BusError('INVALID_ACTION', { field: 'agent' });
    }
    const agents = await listPrimaryAgents();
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
    briefPeer,
    wakeMember,
    sendPrompt,
    interruptTurn,
    listModels,
    listAgents,
    listPrimaryAgents,
    peekPrimaryAgents,
    resolveAgentId,
  };
}
