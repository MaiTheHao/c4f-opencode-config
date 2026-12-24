/**
 * Structured, swallow-free diagnostics collector for plugin modules and shell.
 *
 * Entry shape: `{ module, phase, code, message, at }`.
 * Recorded errors never throw; optional debug lines go to stderr (or a custom
 * sink) only when debug mode is enabled.
 */

const DEFAULT_LIMIT = 1000;

function normalizeMessage(message) {
  if (message === undefined || message === null) return '';
  if (typeof message === 'string') return message;
  if (message instanceof Error) return message.message;
  try {
    return String(message);
  } catch {
    return '';
  }
}

export function createDiagnostics(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const sink = typeof opts.sink === 'function'
    ? opts.sink
    : (line) => {
      try {
        process.stderr.write(`${line}\n`);
      } catch {
        // Diagnostics output must never affect the host process.
      }
    };
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_LIMIT;
  const entries = [];
  let debugEnabled = opts.debug === true;

  function record(input = {}) {
    const raw = input && typeof input === 'object' && !(input instanceof Error)
      ? input
      : { message: input instanceof Error ? input.message : normalizeMessage(input), code: input?.code };
    const entry = {
      module: typeof raw.module === 'string' && raw.module.length > 0 ? raw.module : 'plugin',
      phase: typeof raw.phase === 'string' && raw.phase.length > 0 ? raw.phase : 'unknown',
      code: typeof raw.code === 'string' && raw.code.length > 0 ? raw.code : 'error',
      message: normalizeMessage(raw.message ?? raw.error),
      at: typeof raw.at === 'number' ? raw.at : now(),
    };
    entries.push(entry);
    if (entries.length > limit) entries.splice(0, entries.length - limit);
    if (debugEnabled) {
      try {
        sink(`[c4f-plugin] ${entry.module} ${entry.phase} ${entry.code}: ${entry.message}`);
      } catch {
        // Sink errors are ignored.
      }
    }
    return entry;
  }

  function list(filter) {
    if (!filter || typeof filter !== 'object') return entries.slice();
    const pairs = Object.entries(filter);
    return entries.filter((entry) => pairs.every(([key, value]) => entry[key] === value));
  }

  function snapshot() {
    const byModule = {};
    for (const entry of entries) {
      byModule[entry.module] = (byModule[entry.module] ?? 0) + 1;
    }
    return {
      count: entries.length,
      total: entries.length,
      byModule,
      entries: entries.slice(),
    };
  }

  function clear() {
    entries.length = 0;
  }

  function setDebug(enabled) {
    debugEnabled = enabled === true;
  }

  return {
    record,
    list,
    snapshot,
    clear,
    setDebug,
  };
}
