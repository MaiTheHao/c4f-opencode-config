/**
 * Config-only context store. Refreshes rendered recommendation text and
 * diagnostics from user config; never touches the runtime model registry.
 */

import { loadConfig } from '../config/loader.js';
import { errorMessage } from '../shared/errors.js';
import { renderRecommendations } from './render.js';

function toLoadOptions(options) {
  const loadOptions = {};
  const file = options.file ?? options.configFile;
  if (file !== undefined) loadOptions.file = file;
  if (options.overrideFile !== undefined) loadOptions.overrideFile = options.overrideFile;
  return loadOptions;
}

export function createContextStore(options = {}) {
  const loadOptions = toLoadOptions(options ?? {});
  let cachedText = '';
  let diagnostics = [];
  let timer = null;

  async function refresh() {
    let nextText = '';
    let nextDiagnostics = [];
    try {
      const result = await loadConfig(loadOptions);
      nextText = renderRecommendations(result.config);
      nextDiagnostics = [result.error, result.overrideError, result.warning]
        .filter((message) => typeof message === 'string' && message.length > 0);
    } catch (error) {
      nextText = '';
      nextDiagnostics = [errorMessage(error)];
    }
    cachedText = nextText;
    diagnostics = nextDiagnostics;
  }

  function getText() {
    return cachedText;
  }

  function getDiagnostics() {
    return [...diagnostics];
  }

  function start(intervalMs) {
    if (timer !== null) return;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    timer = setInterval(() => {
      refresh().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  return {
    getText,
    getDiagnostics,
    refresh,
    start,
    stop,
  };
}
