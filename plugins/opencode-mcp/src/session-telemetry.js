import path from 'node:path';

const MAX_SESSION_ENTRIES = 500;
const MAX_APPROVED_PERMISSIONS = 100;
const sessionRegistry = new Map();
const approvedPermissionsRegistry = new Map();

/**
 * Record the start metadata for a session. Keeps at most 500 entries,
 * evicting the oldest entry when the cap is exceeded.
 */
export function recordSessionStart(
  sessionID,
  { startedAt = Date.now(), dir = null, agent, model, title, label } = {},
) {
  if (sessionID === undefined || sessionID === null || sessionID === '') {
    return;
  }

  const key = String(sessionID);
  const entry = { startedAt, dir };
  if (agent !== undefined) entry.agent = agent;
  if (model !== undefined) entry.model = model;
  if (title !== undefined) entry.title = title;
  if (label !== undefined) entry.label = label;

  // Refresh insertion order so this entry is no longer the oldest.
  sessionRegistry.delete(key);
  sessionRegistry.set(key, entry);
  // A fresh session start resets any stale approved-permission audit entries.
  approvedPermissionsRegistry.delete(key);

  while (sessionRegistry.size > MAX_SESSION_ENTRIES) {
    const oldestKey = sessionRegistry.keys().next().value;
    sessionRegistry.delete(oldestKey);
  }
}

/**
 * Return a copy of the stored session metadata, or null when unknown.
 */
export function getSessionMeta(sessionID) {
  if (sessionID === undefined || sessionID === null) return null;
  const entry = sessionRegistry.get(String(sessionID));
  if (!entry) return null;
  return { ...entry };
}

/**
 * Record the time a session settled so total elapsed stops growing after completion.
 */
export function recordSessionEnd(sessionID, finishedAt = Date.now()) {
  if (sessionID === undefined || sessionID === null || sessionID === '') return;
  const key = String(sessionID);
  const entry = sessionRegistry.get(key);
  if (!entry || entry.finishedAt !== undefined) return;
  const ts = parseTimestamp(finishedAt);
  if (ts !== null) entry.finishedAt = ts;
}

/**
 * Persist session-scoped run limits so later waits keep enforcing them.
 */
export function recordSessionLimits(sessionID, limits) {
  if (sessionID === undefined || sessionID === null || sessionID === '') return;
  if (!limits || typeof limits !== 'object') return;
  const entry = sessionRegistry.get(String(sessionID));
  if (!entry) return;
  const stored = entry.limits && typeof entry.limits === 'object' ? { ...entry.limits } : {};
  for (const key of ['maxRunSeconds', 'idleTimeoutSeconds', 'maxSteps']) {
    const value = limits[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      stored[key] = value;
    }
  }
  entry.limits = stored;
}

/**
 * Persist the cumulative step count for a session across waits.
 */
export function recordSessionStep(sessionID, stepCount) {
  if (sessionID === undefined || sessionID === null || sessionID === '') return;
  const entry = sessionRegistry.get(String(sessionID));
  if (!entry) return;
  if (typeof stepCount === 'number' && Number.isFinite(stepCount)) {
    entry.stepCount = stepCount;
  }
}

/**
 * Persist the guard configuration so later `opencode_session(wait)` calls inherit it.
 */
export function recordSessionGuard(sessionID, guard) {
  if (sessionID === undefined || sessionID === null || sessionID === '') return;
  if (!guard || typeof guard !== 'object' || !guard.active) return;
  const entry = sessionRegistry.get(String(sessionID));
  if (!entry) return;
  const stored = { permissionProfile: guard.permissionProfile ?? 'default' };
  if (Array.isArray(guard.allowedTools)) stored.allowedTools = [...guard.allowedTools];
  if (Array.isArray(guard.allowedWritePaths)) {
    stored.allowedWritePaths = [...guard.allowedWritePaths];
  }
  if (Array.isArray(guard.commandAllowlist)) {
    stored.commandAllowlist = [...guard.commandAllowlist];
  }
  entry.guard = stored;
}

/**
 * Record the most recent observed activity timestamp for a session.
 */
export function recordSessionActivity(sessionID, timestamp = Date.now()) {
  if (sessionID === undefined || sessionID === null || sessionID === '') return;
  const key = String(sessionID);
  const entry = sessionRegistry.get(key);
  if (!entry) return;
  const ts = parseTimestamp(timestamp);
  if (ts !== null) entry.lastActivityAt = ts;
}

/**
 * Record approved permission audit entries for a session.
 * Entries are deduped by id + timestamp and bounded to the most recent 100.
 */
export function recordApprovedPermissions(sessionID, entries) {
  if (sessionID === undefined || sessionID === null || sessionID === '') {
    return [];
  }
  const list = Array.isArray(entries) ? entries : entries ? [entries] : [];
  const key = String(sessionID);
  const existing = approvedPermissionsRegistry.get(key) ?? [];
  const seen = new Set(
    existing.map((e) => `${String(e?.id ?? '')}::${String(e?.timestamp ?? '')}`),
  );
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const dedupeKey = `${String(entry.id ?? '')}::${String(entry.timestamp ?? '')}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    existing.push({ ...entry });
  }
  if (existing.length > MAX_APPROVED_PERMISSIONS) {
    existing.splice(0, existing.length - MAX_APPROVED_PERMISSIONS);
  }
  approvedPermissionsRegistry.delete(key);
  approvedPermissionsRegistry.set(key, existing);
  while (approvedPermissionsRegistry.size > MAX_SESSION_ENTRIES) {
    const oldestKey = approvedPermissionsRegistry.keys().next().value;
    approvedPermissionsRegistry.delete(oldestKey);
  }
  return existing.map((e) => ({ ...e }));
}

/**
 * Return recorded approved permission audit entries for a session.
 */
export function getApprovedPermissions(sessionID) {
  if (sessionID === undefined || sessionID === null || sessionID === '') return [];
  const entries = approvedPermissionsRegistry.get(String(sessionID));
  if (!Array.isArray(entries)) return [];
  return entries.map((e) => ({ ...e }));
}

/**
 * Remove stored metadata for a session.
 */
export function clearSessionMeta(sessionID) {
  if (sessionID === undefined || sessionID === null) return;
  const key = String(sessionID);
  sessionRegistry.delete(key);
  approvedPermissionsRegistry.delete(key);
}

function parseTimestamp(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Compute total elapsed time since the session started.
 * Falls back to the session creation timestamp, then to fallbackElapsedMs.
 */
export function computeTotalElapsedMs(
  sessionID,
  { session = null, fallbackElapsedMs = 0, finishedAt = null, now = Date.now() } = {},
) {
  const fallback = Number.isFinite(fallbackElapsedMs) ? fallbackElapsedMs : 0;
  const nowMs = Number.isFinite(now) ? now : Date.now();

  const meta = getSessionMeta(sessionID);
  let startedAt = meta ? parseTimestamp(meta.startedAt) : null;

  if (startedAt === null) {
    startedAt = parseTimestamp(session?.time?.created);
  }

  if (startedAt === null) {
    return fallback;
  }

  let endAt = parseTimestamp(finishedAt);
  if (endAt === null && meta) endAt = parseTimestamp(meta.finishedAt);
  if (endAt === null) endAt = parseTimestamp(session?.time?.idle);
  const endMs = endAt !== null ? endAt : nowMs;

  return Math.max(fallback, Math.max(0, endMs - startedAt));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed[0] !== '{' && trimmed[0] !== '[') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

const WRITE_TOOL_NAMES = new Set([
  'edit',
  'write',
  'patch',
  'apply_patch',
  'create_file',
  'write_file',
  'edit_file',
  'delete_file',
  'multiedit',
  'str_replace_editor',
]);

const PATH_KEYS = [
  'path',
  'filePath',
  'file_path',
  'target_file',
  'TargetFile',
  'filename',
  'file',
];

function normalizeToolName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  return trimmed;
}

export function getToolName(block) {
  if (!block || typeof block !== 'object') return null;
  return normalizeToolName(
    block.name
      ?? (typeof block.tool === 'string' ? block.tool : block.tool?.name)
      ?? block.toolName
      ?? block.tool_name
      ?? block.call?.name
      ?? block.call?.tool
      ?? block.function?.name,
  );
}

function getToolInput(block) {
  if (!block || typeof block !== 'object') return null;
  const raw = block.input
    ?? block.args
    ?? block.arguments
    ?? block.parameters
    ?? block.function?.arguments;
  const parsed = parseMaybeJson(raw);
  return isPlainObject(parsed) ? parsed : null;
}

function cleanPathString(value) {
  let result = value.trim();
  if (result.startsWith('file://')) {
    result = result.slice('file://'.length);
  }
  return result;
}

function collectPathsFromContainer(container, out) {
  if (!container) return;
  if (typeof container === 'string') {
    const value = cleanPathString(container);
    if (value) out.push(value);
    return;
  }
  if (Array.isArray(container)) {
    for (const item of container) {
      if (typeof item === 'string') {
        const value = cleanPathString(item);
        if (value) out.push(value);
      } else if (isPlainObject(item)) {
        collectPathsFromContainer(item, out);
      }
    }
    return;
  }
  if (!isPlainObject(container)) return;

  let found = false;
  for (const key of PATH_KEYS) {
    const value = container[key];
    if (typeof value === 'string' && value.trim()) {
      out.push(value.trim());
      found = true;
    }
  }

  if (Array.isArray(container.edits)) {
    for (const edit of container.edits) {
      collectPathsFromContainer(edit, out);
    }
  }

  if (!found) {
    const uri = container.uri;
    if (typeof uri === 'string' && uri.trim()) {
      const value = cleanPathString(uri);
      if (value) out.push(value);
    }
  }
}

function extractChangedPaths(block, input) {
  const paths = [];
  if (input) collectPathsFromContainer(input, paths);

  const resources = block?.resources ?? input?.resources ?? block?.resource;
  if (resources !== undefined) {
    collectPathsFromContainer(resources, paths);
  }

  // Also consider resources nested on message/tool call metadata outside input.
  if (block?.metadata?.resources !== undefined) {
    collectPathsFromContainer(block.metadata.resources, paths);
  }

  return paths;
}

function normalizeChangedPath(filePath, baseDir) {
  if (!baseDir) return filePath;

  const resolvedBase = path.resolve(baseDir);
  const resolvedPath = path.resolve(resolvedBase, filePath);
  const relative = path.relative(resolvedBase, resolvedPath);

  const isInside = relative === ''
    || (!relative.startsWith('..') && !path.isAbsolute(relative));

  if (isInside) {
    return relative === '' ? '.' : relative;
  }
  return resolvedPath;
}

function pickNumericField(obj, keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function readTokenUsage(msg) {
  const candidates = [msg?.usage, msg?.tokens, msg?.info?.usage, msg?.info?.tokens];
  for (const candidate of candidates) {
    if (!isPlainObject(candidate)) continue;

    const input = pickNumericField(candidate, ['input', 'inputTokens', 'prompt_tokens']);
    const output = pickNumericField(candidate, ['output', 'outputTokens', 'completion_tokens']);
    const reasoning = pickNumericField(candidate, ['reasoning', 'reasoningTokens']);
    const total = pickNumericField(candidate, ['total', 'totalTokens']);

    if (
      input === undefined
      && output === undefined
      && reasoning === undefined
      && total === undefined
    ) {
      continue;
    }

    const inVal = input ?? 0;
    const outVal = output ?? 0;
    const reasonVal = reasoning ?? 0;
    return {
      input: inVal,
      output: outVal,
      reasoning: reasonVal,
      total: total ?? inVal + outVal + reasonVal,
    };
  }
  return null;
}

const TOOL_BLOCK_TYPES = new Set(['tool_use', 'tool_call', 'tool']);

/**
 * Collect tool blocks from a message descriptor across content/parts/toolCalls.
 * Shared by telemetry extraction and partial-turn scanning.
 */
export function collectToolBlocks(msg) {
  const blocks = [];
  if (!msg || typeof msg !== 'object') return blocks;

  if (TOOL_BLOCK_TYPES.has(msg.type)) blocks.push(msg);

  const containers = [msg.content, msg.parts];
  for (const container of containers) {
    if (!Array.isArray(container)) continue;
    for (const block of container) {
      if (!isPlainObject(block)) continue;
      if (TOOL_BLOCK_TYPES.has(block.type)) blocks.push(block);
    }
  }

  const calls = Array.isArray(msg.toolCalls)
    ? msg.toolCalls
    : Array.isArray(msg.tool_calls)
      ? msg.tool_calls
      : null;
  if (calls) {
    for (const call of calls) {
      if (typeof call === 'string') {
        blocks.push({ type: 'tool', name: call });
      } else if (isPlainObject(call)) {
        blocks.push({ type: 'tool', ...call });
      }
    }
  }

  return blocks;
}

/**
 * Extract execution telemetry from an array of OpenCode message descriptors.
 */
export function extractTelemetryFromMessages(messagesDesc, { baseDir = null } = {}) {
  const result = {
    toolCallCount: 0,
    tokenUsage: null,
    changedFiles: [],
    completedTools: [],
  };

  if (!Array.isArray(messagesDesc)) return result;

  const changedSet = new Set();
  let tokenAccumulator = null;

  for (const msg of messagesDesc) {
    if (!msg || typeof msg !== 'object') continue;

    const usage = readTokenUsage(msg);
    if (usage) {
      if (!tokenAccumulator) {
        tokenAccumulator = { input: 0, output: 0, reasoning: 0, total: 0 };
      }
      tokenAccumulator.input += usage.input;
      tokenAccumulator.output += usage.output;
      tokenAccumulator.reasoning += usage.reasoning;
      tokenAccumulator.total += usage.total;
    }

    const blocks = collectToolBlocks(msg);
    for (const block of blocks) {
      result.toolCallCount += 1;
      const name = getToolName(block);
      if (name) {
        result.completedTools.push(name);
      }

      if (!name) continue;
      const lowerName = name.toLowerCase();
      if (!WRITE_TOOL_NAMES.has(lowerName)) continue;

      const input = getToolInput(block);
      const paths = extractChangedPaths(block, input);
      for (const filePath of paths) {
        const normalized = normalizeChangedPath(filePath, baseDir);
        if (normalized) changedSet.add(normalized);
      }
    }
  }

  result.tokenUsage = tokenAccumulator;
  result.changedFiles = [...changedSet].sort();
  return result;
}
