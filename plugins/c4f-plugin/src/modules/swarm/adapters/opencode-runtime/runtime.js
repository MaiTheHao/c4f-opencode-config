import { createHash } from 'node:crypto';
import { BusError } from '../../contract/domain-errors.js';
import { MESSAGE_KIND } from '../../contract/constants.js';
import { buildPromptMetadata } from './origin-acl.js';
import { listAgents as discoverAgentRows } from './agents.js';

const CHAT_MODEL_TYPES = ['chat'];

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

export function createOpenCodeRuntime({ ctx, prompts, rootDir } = {}) {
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

  async function createWorkerSession(input = {}) {
    const { name, model, agent, workspacePath, rootDir } = input;
    const resolvedModel = await resolveModelRef(model);
    const directory = workspacePath ?? rootDir;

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
      throw deliveryError(err, 'createWorkerSession');
    }

    const sessionID = created?.id;
    if (typeof sessionID !== 'string' || sessionID.length === 0) {
      throw new BusError('DELIVERY_FAILED', {
        message: 'session.create did not return Session.Info.id',
        action: 'createWorkerSession',
      });
    }

    return { sessionID, workspacePath: directory };
  }

  async function briefWorker(input = {}) {
    const { sessionID, space, name, channel, seq, from } = input;
    const text = prompts.workerBriefing(input);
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
        delivery: 'queue',
        resume: true,
        metadata,
      });
    } catch (err) {
      throw deliveryError(err, 'briefWorker');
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
      delivery = 'queue',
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
    const { sessionID, text, delivery = 'queue' } = input;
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

  async function listAgents(options = {}) {
    try {
      const opts = options && typeof options === 'object' ? options : {};
      const projectDir =
        opts.projectDir ?? opts.cwd ?? rootDir ?? ctx?.location?.directory ?? process.cwd();
      return discoverAgentRows({ ...opts, projectDir });
    } catch {
      return [];
    }
  }

  async function listPrimaryAgents(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    return listAgents({ ...opts, filter: 'primary' });
  }

  return {
    createWorkerSession,
    briefWorker,
    wakeMember,
    sendPrompt,
    interruptTurn,
    listModels,
    listAgents,
    listPrimaryAgents,
  };
}
