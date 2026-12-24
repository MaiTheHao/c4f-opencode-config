import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fileExists, isEnabled } from '../../shared/index.js';

export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 50;

// Canonical DB location; must match scripts/config.py (DEFAULT_DB_REL_PATH).
export const DEFAULT_DB_REL_PATH = 'local/agents/code-retrieval/code_bm25.db';
// Legacy read fallback when the canonical database does not exist.
export const LEGACY_DB_REL_PATH = 'local/agents/retrieval/code_bm25.db';

const ENV_PREFIX = 'C4F_CODE_RETRIEVAL_';
const LEGACY_ENV_PREFIX = 'C4F_RETRIEVAL_';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

// The Python indexer ships inside this module; there is no separate skill copy.
export const DEFAULT_SCRIPTS_DIR = resolve(MODULE_DIR, 'scripts');

const legacyFallbackNotified = new Set();

export class RetrievalConfigError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'RetrievalConfigError';
    this.details = details;
  }
}

/** Read canonical `C4F_CODE_RETRIEVAL_<name>` first, then legacy `C4F_RETRIEVAL_<name>`. */
function envValue(env, name) {
  const map = env ?? {};
  const canonical = map[`${ENV_PREFIX}${name}`];
  if (canonical !== undefined) return canonical;
  return map[`${LEGACY_ENV_PREFIX}${name}`];
}

/**
 * Plugin options (ctx.options.codeRetrieval) with environment fallbacks.
 * Paths are resolved lazily at tool-call time because a session can move to
 * another directory or worktree after setup.
 */
export function normalizeOptions(input = {}, env = process.env) {
  const map = env ?? {};
  const toolEnv = { C4F_CODE_RETRIEVAL_TOOL: envValue(map, 'TOOL') };
  const codemodeEnv = envValue(map, 'CODEMODE');
  return {
    enabled: isEnabled(input, 'C4F_CODE_RETRIEVAL_TOOL', toolEnv),
    scriptsDir: String(input.scriptsDir ?? envValue(map, 'SCRIPTS') ?? DEFAULT_SCRIPTS_DIR),
    root: String(input.root ?? envValue(map, 'ROOT') ?? ''),
    db: String(input.db ?? envValue(map, 'DB') ?? ''),
    // First-class tool by default: a single-shot lookup with a small schema, and
    // the "retrieve before grep" rule should not depend on a Code Mode detour.
    // Opt back in with codeRetrieval.codemode=true or
    // C4F_CODE_RETRIEVAL_CODEMODE=1 (legacy C4F_RETRIEVAL_CODEMODE accepted).
    codemode: input.codemode === undefined
      ? codemodeEnv === '1'
      : input.codemode !== false,
  };
}

/**
 * Directory of the session that is calling the tool.
 *
 * `ctx.location` is fixed when the plugin is set up (process/location startup),
 * but a session can be moved to another workspace afterwards. `session.get`
 * returns the session's current location, so the tool always searches the
 * workspace the session is actually in.
 */
async function sessionDirectory(ctx, sessionID) {
  if (!sessionID || typeof ctx?.session?.get !== 'function') return undefined;
  try {
    const info = await ctx.session.get({ sessionID });
    const directory = info?.location?.directory;
    return typeof directory === 'string' && directory ? directory : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Project root, resolved per tool call:
 * explicit argument > plugin option/env > the session's current location >
 * the plugin setup location.
 */
export async function resolveRoot({ options, ctx, input = {}, sessionID } = {}) {
  const sessionDir = await sessionDirectory(ctx, sessionID);
  const base = sessionDir ?? ctx?.location?.directory ?? process.cwd();
  const candidate = String(input.root ?? options?.root ?? '');
  if (!candidate) return base;
  return isAbsolute(candidate) ? candidate : resolve(base, candidate);
}

/** Pin a path to its canonical location, resolving symlinks where possible. */
function canonicalize(dbPath) {
  try {
    return realpathSync(dbPath);
  } catch {
    // The database file typically does not exist yet: realpath the nearest
    // existing ancestor and re-attach the remainder.
  }
  let current = dbPath;
  const tail = [];
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return dbPath;
    tail.unshift(basename(current));
    try {
      return resolve(realpathSync(parent), ...tail);
    } catch {
      current = parent;
    }
  }
}

function noteLegacyFallback({ diagnostics, legacyCandidate, canonicalCandidate }) {
  if (!diagnostics || typeof diagnostics.record !== 'function') return;
  if (legacyFallbackNotified.has(legacyCandidate)) return;
  legacyFallbackNotified.add(legacyCandidate);
  try {
    diagnostics.record({
      module: 'codeRetrieval',
      phase: 'config',
      code: 'legacy-db-path',
      message: `using legacy index database at ${legacyCandidate}; canonical path is ${canonicalCandidate}`,
    });
  } catch {
    // Diagnostics must never break tool execution.
  }
}

/**
 * Index database for a root; mirrors the Python precedence (--db, env, project
 * local/). Canonical path `local/agents/code-retrieval/code_bm25.db` is used;
 * when absent but a legacy `local/agents/retrieval/code_bm25.db` exists, the
 * legacy file is read with a diagnostic (no destructive migration).
 */
export function resolveDbPath({ options, root, diagnostics } = {}) {
  const configured = String(options?.db ?? '');
  if (configured) {
    const candidate = isAbsolute(configured) ? configured : resolve(root, configured);
    return canonicalize(candidate);
  }

  const canonicalCandidate = resolve(root, DEFAULT_DB_REL_PATH);
  if (existsSync(canonicalCandidate)) return canonicalize(canonicalCandidate);

  const legacyCandidate = resolve(root, LEGACY_DB_REL_PATH);
  if (existsSync(legacyCandidate)) {
    noteLegacyFallback({ diagnostics, legacyCandidate, canonicalCandidate });
    return canonicalize(legacyCandidate);
  }

  return canonicalize(canonicalCandidate);
}

/** Fail early with an actionable message instead of a missing-file search. */
export async function resolveScriptsDir(options) {
  const scriptsDir = options.scriptsDir;
  const entry = resolve(scriptsDir, 'index.py');
  if (!(await fileExists(entry))) {
    throw new RetrievalConfigError(
      `Retrieval indexer not found at ${entry}. The plugin ships scripts/ beside its module; set codeRetrieval.scriptsDir, C4F_CODE_RETRIEVAL_SCRIPTS (legacy C4F_RETRIEVAL_SCRIPTS) only for a custom location.`,
      { scriptsDir, entry },
    );
  }
  return scriptsDir;
}
