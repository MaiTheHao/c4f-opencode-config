/**
 * Config-only context store backed by the module-local JSON files. It derives
 * rendered recommendation text and diagnostics from user config; it never
 * touches the runtime model registry.
 *
 * Refresh is change-driven (`mtimeMs` + `size` with a cached ENOENT state per
 * path) rather than timer-driven; no periodic timer runs unless the caller
 * explicitly configures a positive `refreshMs`. Rendered text is snapshotted
 * per session (bounded LRU, cap 500) so config edits never change the system
 * prompt of an existing session.
 */

import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createBoundedLru } from '../../../shared/lru.js';
import {
  DEFAULT_FILE,
  OVERRIDE_FILE,
  loadConfig as defaultLoadConfig,
} from '../config/loader.js';
import { errorMessage } from '../shared/errors.js';
import { renderRecommendations } from './render.js';

export const SESSION_TEXT_CAP = 500;

function toLoadOptions(options) {
  const loadOptions = {};
  const file = options.file ?? options.configFile;
  if (file !== undefined) loadOptions.file = file;
  if (options.overrideFile !== undefined) loadOptions.overrideFile = options.overrideFile;
  if (Array.isArray(options.legacyOverridePaths) && options.legacyOverridePaths.length > 0) {
    loadOptions.legacyOverridePaths = options.legacyOverridePaths;
  }
  if (options.diagnostics !== undefined) loadOptions.diagnostics = options.diagnostics;
  return loadOptions;
}

function candidatePathsFor(loadOptions) {
  const paths = new Set();
  paths.add(loadOptions.file ?? DEFAULT_FILE);
  const tryOverride = loadOptions.file === undefined || loadOptions.overrideFile !== undefined;
  if (tryOverride) {
    paths.add(loadOptions.overrideFile ?? OVERRIDE_FILE);
    for (const legacyPath of loadOptions.legacyOverridePaths ?? []) {
      if (typeof legacyPath === 'string' && legacyPath.length > 0) paths.add(legacyPath);
    }
  }
  return [...paths];
}

function stateChanged(previous, next) {
  if (!previous) return true;
  if (previous.exists !== next.exists) return true;
  if (!previous.exists) return false;
  return previous.mtimeMs !== next.mtimeMs || previous.size !== next.size;
}

export function createContextStore(options = {}, deps = {}) {
  const loadOptions = toLoadOptions(options ?? {});
  const loadConfigImpl = typeof deps.loadConfig === 'function' ? deps.loadConfig : defaultLoadConfig;
  const statImpl = typeof deps.stat === 'function' ? deps.stat : stat;
  const diagnosticsCollector = options?.diagnostics;
  const candidatePaths = candidatePathsFor(loadOptions);
  const sessionTexts = createBoundedLru({ max: SESSION_TEXT_CAP });

  let cachedText = '';
  let diagnostics = [];
  let loaded = false;
  let states = new Map();
  let inflight = null;
  let timer = null;

  function recordCollector(entry) {
    try {
      if (diagnosticsCollector && typeof diagnosticsCollector.record === 'function') {
        diagnosticsCollector.record(entry);
      }
    } catch {
      // Diagnostics recording must never break config refresh.
    }
  }

  async function statDirMtime(dir) {
    try {
      const info = await statImpl(dir);
      return typeof info?.mtimeMs === 'number' ? info.mtimeMs : null;
    } catch {
      return null;
    }
  }

  async function probePath(path, previous) {
    if (
      previous
      && previous.exists === false
      && previous.missing === true
      && previous.dirMtimeMs !== undefined
      && previous.dirMtimeMs !== null
    ) {
      const dirMtimeMs = await statDirMtime(dirname(path));
      if (dirMtimeMs === previous.dirMtimeMs) return previous;
    }
    try {
      const info = await statImpl(path);
      return { exists: true, mtimeMs: info.mtimeMs, size: info.size };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const dirMtimeMs = await statDirMtime(dirname(path));
        return { exists: false, missing: true, dirMtimeMs };
      }
      return { exists: false, missing: false, errorCode: error?.code ?? 'STAT_FAILED' };
    }
  }

  function applyResult(result) {
    const nextDiagnostics = [result?.error, result?.overrideError, result?.warning]
      .filter((message) => typeof message === 'string' && message.length > 0);
    if (result?.error && loaded) {
      // Keep the last good rendered text on config errors; surface the error.
      diagnostics = nextDiagnostics;
    } else {
      cachedText = renderRecommendations(result?.config);
      diagnostics = nextDiagnostics;
    }
    loaded = true;
    if (result?.error) {
      recordCollector({
        module: 'model-insights',
        phase: 'config',
        code: 'config-error',
        message: result.error,
      });
    }
    if (result?.overrideError) {
      recordCollector({
        module: 'model-insights',
        phase: 'config',
        code: 'override-error',
        message: result.overrideError,
      });
    }
  }

  async function doRefreshIfChanged(force) {
    const nextStates = new Map();
    let changed = Boolean(force) || !loaded;
    for (const path of candidatePaths) {
      const previous = states.get(path);
      const next = await probePath(path, previous);
      if (stateChanged(previous, next)) changed = true;
      nextStates.set(path, next);
    }
    states = nextStates;

    if (changed) {
      try {
        const result = await loadConfigImpl(loadOptions);
        applyResult(result);
      } catch (error) {
        const message = errorMessage(error);
        diagnostics = [message];
        loaded = true;
        recordCollector({
          module: 'model-insights',
          phase: 'config',
          code: 'config-error',
          message,
        });
      }
    }
    return { text: cachedText, changed, diagnostics: [...diagnostics] };
  }

  /**
   * Reload config only when a candidate file's mtime/size changed (or on the
   * first run / explicit force). ENOENT paths stay negative-cached until their
   * directory mtime changes. Returns `{ text, changed, diagnostics }`.
   */
  function startRefresh(force) {
    const promise = doRefreshIfChanged(force).finally(() => {
      if (inflight === promise) inflight = null;
    });
    inflight = promise;
    return promise;
  }

  let forcedAfterInflight = null;

  function refreshIfChanged(refreshOptions = {}) {
    const force = refreshOptions?.force === true;
    if (inflight) {
      if (!force) return inflight;
      // A forced refresh must not coalesce onto a non-forced mtime check that
      // is already running; schedule one explicit forced re-parse after it.
      if (forcedAfterInflight) return forcedAfterInflight;
      const current = inflight;
      forcedAfterInflight = current
        .catch(() => {})
        .then(() => {
          forcedAfterInflight = null;
          return startRefresh(true);
        });
      return forcedAfterInflight;
    }
    return startRefresh(force);
  }

  function refresh() {
    return refreshIfChanged({ force: true });
  }

  function getText() {
    return cachedText;
  }

  function getDiagnostics() {
    return [...diagnostics];
  }

  function isLoaded() {
    return loaded;
  }

  function getSessionText(sessionID) {
    if (typeof sessionID !== 'string' || sessionID.length === 0) return cachedText;
    const existing = sessionTexts.get(sessionID);
    if (existing !== undefined) return existing;
    const text = cachedText;
    sessionTexts.set(sessionID, text);
    return text;
  }

  function peekSessionText(sessionID) {
    if (typeof sessionID !== 'string' || sessionID.length === 0) return undefined;
    return sessionTexts.get(sessionID);
  }

  function setSessionText(sessionID, text) {
    if (typeof sessionID !== 'string' || sessionID.length === 0) return;
    sessionTexts.set(sessionID, typeof text === 'string' ? text : '');
  }

  function clearSessions() {
    sessionTexts.clear();
  }

  function start(intervalMs) {
    if (timer !== null) return;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    timer = setInterval(() => {
      refreshIfChanged().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  function dispose() {
    stop();
    sessionTexts.clear();
  }

  const api = {
    getText,
    getDiagnostics,
    refresh,
    refreshIfChanged,
    getSessionText,
    peekSessionText,
    setSessionText,
    clearSessions,
    isLoaded,
    start,
    stop,
    dispose,
  };

  Object.defineProperties(api, {
    timerActive: { get: () => timer !== null, enumerable: false },
    sessionCount: { get: () => sessionTexts.size, enumerable: false },
    sessionCapacity: { value: SESSION_TEXT_CAP, enumerable: false },
  });

  const configuredRefreshMs = Number(options?.refreshMs);
  if (Number.isFinite(configuredRefreshMs) && configuredRefreshMs > 0) {
    start(configuredRefreshMs);
  }

  return api;
}
