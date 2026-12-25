import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moduleDirFrom } from '../../../shared/paths.js';
import { errorMessage } from '../shared/errors.js';
import { parseConfig } from './schema.js';

/**
 * Config assets live in the merged module directory. Resolve them from this
 * file's own module root rather than a depth-sensitive `../../` URL so the
 * module works from both the repo tree and a standalone install.
 */
export const MODULE_DIR = resolve(moduleDirFrom(import.meta.url), '..');
export const DEFAULT_FILE = join(MODULE_DIR, 'model_insights.json');
export const OVERRIDE_FILE = join(MODULE_DIR, 'model_insights.override.json');
export const EXAMPLE_FILE = join(MODULE_DIR, 'model_insights.override.example.json');
export const LEGACY_OVERRIDE_REL_PATH = 'plugins/model-insights/model_insights.override.json';

const EMPTY_CONFIG = Object.freeze({
  schemaVersion: 2,
  recommendations: Object.freeze([]),
});

function legacyWarning(skipped) {
  return skipped > 0 ? `skipped ${skipped} unmappable legacy model(s)` : null;
}

function labelOf(file) {
  return file instanceof URL ? fileURLToPath(file) : String(file);
}

function recordDiagnostic(diagnostics, entry) {
  if (!diagnostics) return;
  try {
    if (typeof diagnostics === 'function') diagnostics(entry);
    else if (typeof diagnostics.record === 'function') diagnostics.record(entry);
  } catch {
    // Diagnostics must never affect config loading.
  }
}

async function readConfig(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    const wrapped = new Error(`cannot read ${labelOf(file)}: ${errorMessage(error)}`);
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
 * A valid override replaces the complete recommendation catalog (whole-catalog
 * replacement, documented in SETUP.md). If the canonical override is absent,
 * legacy override paths (supplied by the module from the install root) are
 * tried in order with a diagnostic warning. Invalid overrides are ignored with
 * a diagnostic. Explicit custom base files only use an override when one is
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
        legacyOverridePath: null,
      };
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        overrideError = errorMessage(error);
      } else if (Array.isArray(options.legacyOverridePaths)) {
        for (const legacyPath of options.legacyOverridePaths) {
          if (typeof legacyPath !== 'string' || legacyPath.length === 0) continue;
          try {
            const result = await readConfig(legacyPath);
            const message = `legacy override path used: ${legacyPath}`;
            recordDiagnostic(options.diagnostics, {
              module: 'model-insights',
              phase: 'config',
              code: 'legacy-override',
              message,
            });
            const skippedWarning = legacyWarning(result.skipped);
            return {
              config: result.config,
              source: 'override',
              overrideError: null,
              error: null,
              warning: skippedWarning ? `${message}; ${skippedWarning}` : message,
              legacyOverridePath: legacyPath,
            };
          } catch (legacyError) {
            if (legacyError?.code === 'ENOENT') continue;
            if (!overrideError) overrideError = errorMessage(legacyError);
            break;
          }
        }
      }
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
      legacyOverridePath: null,
    };
  } catch (error) {
    return {
      config: EMPTY_CONFIG,
      source: 'none',
      overrideError,
      error: errorMessage(error),
      warning: null,
      legacyOverridePath: null,
    };
  }
}
