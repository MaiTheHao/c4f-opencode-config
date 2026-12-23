import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { errorMessage } from '../shared/errors.js';
import { parseConfig } from './schema.js';

const DEFAULT_FILE = new URL('../../model_insights.json', import.meta.url);
const OVERRIDE_FILE = new URL('../../model_insights.override.json', import.meta.url);
const EMPTY_CONFIG = Object.freeze({
  schemaVersion: 2,
  recommendations: Object.freeze([]),
});

function legacyWarning(skipped) {
  return skipped > 0 ? `skipped ${skipped} unmappable legacy model(s)` : null;
}

async function readConfig(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    const label = file instanceof URL ? fileURLToPath(file) : String(file);
    const wrapped = new Error(`cannot read ${label}: ${errorMessage(error)}`);
    wrapped.code = error?.code;
    throw wrapped;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid JSON: ${errorMessage(error)}`);
  }
  return parseConfig(parsed);
}

/**
 * A valid override replaces the complete recommendation catalog. If it is
 * absent, the base file is used. Invalid overrides are ignored with a
 * diagnostic. Explicit custom base files only use an override when one is
 * explicitly supplied, keeping test and custom-path behavior deterministic.
 */
export async function loadConfig(options = {}) {
  const { file } = options;
  const overrideFile = options.overrideFile ?? OVERRIDE_FILE;
  const shouldTryOverride = file === undefined || options.overrideFile !== undefined;
  let overrideError = null;

  if (shouldTryOverride) {
    try {
      const result = await readConfig(overrideFile);
      return {
        config: result.config,
        source: 'override',
        overrideError: null,
        error: null,
        warning: legacyWarning(result.skipped),
      };
    } catch (error) {
      if (error?.code !== 'ENOENT') overrideError = errorMessage(error);
    }
  }

  try {
    const result = await readConfig(file ?? DEFAULT_FILE);
    return {
      config: result.config,
      source: file === undefined ? 'default' : 'custom',
      overrideError,
      error: null,
      warning: legacyWarning(result.skipped),
    };
  } catch (error) {
    return {
      config: EMPTY_CONFIG,
      source: 'none',
      overrideError,
      error: errorMessage(error),
      warning: null,
    };
  }
}
