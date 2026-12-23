// opencode_catalog tool + opencode://catalog resource payload builder.

import { toolResult } from '../wait-engine.js';
import {
  appendPersistentToRef,
  resolveModelMetadata,
} from '../model-metadata.js';

const SECTIONS = new Set(['all', 'models', 'agents', 'commands', 'skills', 'mcp']);
const FORMATS = new Set(['compact', 'full']);

export function oneLine(text, maxChars = 120) {
  const collapsed = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxChars <= 0) return '';
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars === 1) return '…';
  return collapsed.slice(0, maxChars - 1).trimEnd() + '…';
}

function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let providerID =
    raw.providerID ??
    raw.providerId ??
    (typeof raw.provider === 'string' ? raw.provider : raw.provider?.id);
  let id = raw.id ?? raw.modelID ?? raw.modelId;
  if ((!providerID || !id) && typeof raw.ref === 'string') {
    const head = raw.ref.split('#')[0];
    const slash = head.indexOf('/');
    if (slash > 0) {
      if (!providerID) providerID = head.slice(0, slash);
      if (!id) id = head.slice(slash + 1);
    }
  }
  let variants = [];
  if (Array.isArray(raw.variants)) {
    variants = raw.variants
      .map((v) => (typeof v === 'string' ? v : v?.id ?? v?.name))
      .filter((v) => typeof v === 'string' && v !== '');
  }
  const metadata = resolveModelMetadata(raw, variants);
  variants = metadata.variants;
  let ref = typeof raw.ref === 'string' && raw.ref ? raw.ref : null;
  if (!ref && providerID && id) {
    ref = `${providerID}/${id}` + (variants.length ? `#${variants.join(',')}` : '');
  }
  if (ref && metadata.supportsPersistent) {
    ref = appendPersistentToRef(ref);
  }
  if (!ref && !providerID && !id) return null;
  const name = typeof raw.name === 'string' ? raw.name : raw.name ?? null;
  const model = {
    ref: ref ?? null,
    providerID: providerID ?? null,
    id: id ?? null,
    name,
    variants,
    reasoning: metadata.reasoning,
    supportsPersistent: metadata.supportsPersistent,
  };
  return { ...model, ...deriveModelHints(raw, model) };
}

const FAST_MODEL_RE = /(flash|lightning|mini|nano|haiku|small|turbo|instant|fast)/i;
const SLOW_MODEL_RE = /(opus|pro\b|max|ultra|reasoning|thinking|o1|o3|r1|super)/i;

function deriveModelHints(raw, model) {
  const label = `${model.id ?? ''} ${model.name ?? ''}`;
  const fast = FAST_MODEL_RE.test(label);
  const slow = SLOW_MODEL_RE.test(label);
  const derivedTier = fast && !slow ? 'fast' : slow && !fast ? 'slow' : 'balanced';
  const speedTier =
    typeof raw.speedTier === 'string' && raw.speedTier.trim()
      ? raw.speedTier.trim()
      : derivedTier;
  const latencyHint =
    typeof raw.latencyHint === 'string' && raw.latencyHint.trim()
      ? raw.latencyHint.trim()
      : speedTier === 'fast'
        ? 'low'
        : speedTier === 'slow'
          ? 'high'
          : 'medium';
  const recommendedFor = Array.isArray(raw.recommendedFor)
    ? raw.recommendedFor.filter((v) => typeof v === 'string' && v.trim() !== '')
    : speedTier === 'fast'
      ? ['ops', 'code', 'docs']
      : speedTier === 'slow'
        ? ['review', 'architecture', 'planning']
        : ['code', 'review'];
  return { speedTier, latencyHint, recommendedFor };
}

function normalizeAgent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.hidden === true) return null;
  const id = raw.id ?? raw.name;
  if (id === undefined || id === null || id === '') return null;
  return {
    id: String(id),
    name: typeof raw.name === 'string' ? raw.name : String(id),
    mode: raw.mode ?? null,
    description: typeof raw.description === 'string' ? raw.description : '',
  };
}

function normalizeCommand(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return { name: raw, description: '' };
  if (typeof raw !== 'object') return null;
  const name = raw.name ?? raw.id;
  if (name === undefined || name === null || name === '') return null;
  return {
    name: String(name),
    description: typeof raw.description === 'string' ? raw.description : '',
  };
}

function normalizeSkill(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return { id: raw, name: raw, description: '' };
  if (typeof raw !== 'object') return null;
  const id = raw.id ?? raw.name;
  if (id === undefined || id === null || id === '') return null;
  return {
    id: String(id),
    name: typeof raw.name === 'string' ? raw.name : String(id),
    description: typeof raw.description === 'string' ? raw.description : '',
  };
}

function normalizeMcp(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return { name: raw, status: 'unknown' };
  if (typeof raw !== 'object') return { name: String(raw), status: 'unknown' };
  const name = raw.name ?? raw.id ?? String(raw);
  let status = raw.status;
  if (status && typeof status === 'object') status = status.status ?? status.state ?? 'unknown';
  return {
    name: String(name),
    status:
      status === undefined || status === null || status === ''
        ? 'unknown'
        : String(status),
  };
}

function matchesQuery(fields, query) {
  const q = String(query).trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(q));
}

export async function getCatalog(args = {}, context = {}) {
  const bridge = context?.bridge;
  if (!bridge || typeof bridge.getCatalog !== 'function') {
    throw new Error('OpenCode bridge is unavailable');
  }
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

  let dir;
  if (a.dir !== undefined && a.dir !== null) {
    if (typeof a.dir !== 'string' || a.dir.trim() === '') {
      throw new Error('dir must be a non-empty string');
    }
    dir = a.dir;
  }
  let section = 'all';
  if (a.section !== undefined && a.section !== null) {
    if (typeof a.section !== 'string' || !SECTIONS.has(a.section)) {
      throw new Error(
        `section must be one of all, models, agents, commands, skills, mcp (got ${JSON.stringify(a.section)})`,
      );
    }
    section = a.section;
  }
  let provider;
  if (a.provider !== undefined && a.provider !== null) {
    if (typeof a.provider !== 'string') throw new Error('provider must be a string');
    provider = a.provider;
  }
  let query;
  if (a.query !== undefined && a.query !== null) {
    if (typeof a.query !== 'string') throw new Error('query must be a string');
    query = a.query;
  }
  let format = 'compact';
  if (a.format !== undefined && a.format !== null) {
    if (typeof a.format !== 'string' || !FORMATS.has(a.format)) {
      throw new Error(
        `format must be one of compact, full (got ${JSON.stringify(a.format)})`,
      );
    }
    format = a.format;
  }
  let verbose = false;
  if (a.verbose !== undefined && a.verbose !== null) {
    if (typeof a.verbose !== 'boolean') {
      throw new Error(`verbose must be a boolean (got ${JSON.stringify(a.verbose)})`);
    }
    verbose = a.verbose;
  }
  const effectiveFormat = verbose ? 'full' : format;

  const callArgs = { section };
  if (dir !== undefined) callArgs.dir = dir;
  if (provider !== undefined) callArgs.provider = provider;
  if (query !== undefined) callArgs.query = query;

  const rawCatalog = await bridge.getCatalog(callArgs);
  const catalog = rawCatalog && typeof rawCatalog === 'object' ? rawCatalog : {};

  let models = (Array.isArray(catalog.models) ? catalog.models : [])
    .map(normalizeModel)
    .filter(Boolean);
  let agents = (Array.isArray(catalog.agents) ? catalog.agents : [])
    .map(normalizeAgent)
    .filter(Boolean);
  let commands = (Array.isArray(catalog.commands) ? catalog.commands : [])
    .map(normalizeCommand)
    .filter(Boolean);
  let skills = (Array.isArray(catalog.skills) ? catalog.skills : [])
    .map(normalizeSkill)
    .filter(Boolean);
  let mcp = (Array.isArray(catalog.mcp) ? catalog.mcp : [])
    .map(normalizeMcp)
    .filter(Boolean);

  if (provider !== undefined && provider !== '') {
    models = models.filter((m) => m.providerID === provider);
  }
  if (query !== undefined && query.trim() !== '') {
    models = models.filter((m) => matchesQuery([m.ref, m.providerID, m.id, m.name], query));
    agents = agents.filter((x) => matchesQuery([x.id, x.name, x.description], query));
    commands = commands.filter((x) => matchesQuery([x.name, x.description], query));
    skills = skills.filter((x) => matchesQuery([x.id, x.name, x.description], query));
    mcp = mcp.filter((x) => matchesQuery([x.name], query));
  }
  if (section !== 'all') {
    if (section !== 'models') models = [];
    if (section !== 'agents') agents = [];
    if (section !== 'commands') commands = [];
    if (section !== 'skills') skills = [];
    if (section !== 'mcp') mcp = [];
  }

  if (effectiveFormat === 'compact') {
    models = models.map((m) => ({
      id: m.id,
      ref: m.ref,
      speedTier: m.speedTier,
      latencyHint: m.latencyHint,
      recommendedFor: [...m.recommendedFor],
    }));
    agents = agents.map((x) => ({
      id: x.id,
      description: oneLine(x.description, 120),
    }));
    commands = commands.map((x) => ({
      name: x.name,
      description: oneLine(x.description, 120),
    }));
    skills = skills.map((x) => ({
      id: x.id,
      description: oneLine(x.description, 120),
    }));
    mcp = mcp.map((x) => ({ name: x.name, status: x.status }));
  } else {
    models = models.map((m) => ({
      ref: m.ref,
      providerID: m.providerID,
      id: m.id,
      name: m.name,
      variants: [...m.variants],
      reasoning: m.reasoning ?? null,
      supportsPersistent: m.supportsPersistent === true,
      speedTier: m.speedTier,
      latencyHint: m.latencyHint,
      recommendedFor: [...m.recommendedFor],
    }));
    agents = agents.map((x) => ({
      id: x.id,
      name: x.name,
      mode: x.mode,
      description: x.description,
    }));
    commands = commands.map((x) => ({
      name: x.name,
      description: x.description,
    }));
    skills = skills.map((x) => ({
      id: x.id,
      name: x.name,
      description: x.description,
    }));
    mcp = mcp.map((x) => ({ name: x.name, status: x.status }));
  }

  return {
    directory: dir ?? null,
    format: effectiveFormat,
    models,
    agents,
    commands,
    skills,
    mcp,
  };
}

export default async function catalogTool(args = {}, context = {}) {
  const payload = await getCatalog(args, context);
  return toolResult(payload, false);
}
