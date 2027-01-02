/**
 * Permission guard for the opencode-mcp server.
 *
 * Bottleneck #3 in `local/report.md`: the MCP layer only exposed `allowAll` and a
 * coarse `permissionPolicy`, so read-only Ops/Verify/Review jobs had to rely on
 * prompt instructions instead of hard, structural enforcement.
 *
 * This module adds an opt-in guard layer that is evaluated before the existing
 * permission policy:
 *
 *   - `readOnly` / `permissionProfile: "readonly"`  -> deny writes, privileged actions (`execute`, `opencode_api`), & mutating shell
 *   - `allowedTools[]`                              -> tool allowlist (statically denies unlisted write, command, and privileged actions)
 *   - `allowedWritePaths[]`                         -> write path allowlist
 *   - `commandAllowlist[]`                          -> regex command allowlist
 *
 * The guard never weakens the existing policy: when no constraint is active the
 * evaluator is `null` and callers keep their previous behaviour.
 */

import fs from 'node:fs';
import path from 'node:path';

/** Permission actions that mutate the workspace. */
const WRITE_ACTIONS = new Set([
  'write',
  'edit',
  'patch',
  'apply_patch',
  'delete',
  'rm',
  'remove',
  'create',
  'mkdir',
  'mv',
  'cp',
  'rename',
  'multiedit',
  'notebook_edit',
  'write_file',
  'create_file',
  'edit_file',
  'delete_file',
  'str_replace_editor',
  'apply_diff',
  'unlink',
  'rmdir',
]);

/** Permission actions that only read data. */
const READ_ACTIONS = new Set([
  'read',
  'glob',
  'grep',
  'list',
  'ls',
  'view',
  'find',
  'search',
  'status',
  'inspect',
  'fetch',
  'webfetch',
  'web_fetch',
]);

/** Permission actions that execute a shell command. */
const COMMAND_ACTIONS = new Set(['bash', 'shell', 'command', 'exec', 'run', 'terminal']);

/** Permission actions that execute arbitrary code/API calls outside the shell model. */
const PRIVILEGED_ACTIONS = new Set(['execute', 'opencode_api']);

/**
 * Shell metacharacters / chaining constructs that can smuggle a second command
 * or output redirection past a read-only command allowlist.
 */
export const SHELL_METACHAR_PATTERNS = [
  /&/, // background chaining (&), &&, &>
  /\|\|/, // command chaining
  /;/, // command separator
  /\|/, // pipeline
  /`/, // command substitution
  /\$\(/, // command substitution
  /\$\{/, // parameter expansion
  /<\(/, // process substitution
  />\(/, // process substitution
  /</, // input/here-doc redirection: <, <<, <<<
  /\n/, // newline command separator
  /\r/, // carriage-return command separator
  />/, // covers >, >>, 1>, 2>, N>
  /(?:^|\s)git\s+(?:[^\n]*\s)?-c\s/, // git -c <key>=<val> config injection RCE
];

/**
 * Check whether a `git branch ...` invocation is mutating.
 *
 * Only read-only listing flags are accepted; any mutating flag or bare
 * positional argument (branch creation) makes the command mutating.
 */
function hasMutatingGitBranch(command) {
  if (typeof command !== 'string') return false;
  const tokens = command.trim().split(/\s+/);
  const branchIndexes = [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i] === 'git' && tokens[i + 1] === 'branch') branchIndexes.push(i + 2);
  }
  if (branchIndexes.length === 0) return false;

  const simpleReadOnlyFlags = new Set([
    '-a',
    '--all',
    '-r',
    '--remotes',
    '-v',
    '-vv',
    '--verbose',
    '--list',
    '--show-current',
    '--no-contains',
    '--contains',
    '--merged',
    '--no-merged',
    '--no-color',
  ]);
  const valueTakingFlags = new Set([
    '--contains',
    '--no-contains',
    '--merged',
    '--no-merged',
    '--sort',
    '--format',
  ]);
  const prefixedReadOnly = /^--(?:sort|format|color|abbrev)(?:=.*)?$/;

  for (const start of branchIndexes) {
    let consumedAsValue = false;
    let listMode = false;
    for (let i = start; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (consumedAsValue) {
        consumedAsValue = false;
        continue;
      }
      if (!token) continue;
      // `git branch --list <pattern>` takes positional glob patterns; without
      // --list a bare positional argument creates a new branch.
      if (!token.startsWith('-')) {
        if (listMode) continue;
        return true;
      }
      if (simpleReadOnlyFlags.has(token)) {
        if (token === '--list') listMode = true;
        if (valueTakingFlags.has(token)) consumedAsValue = true;
        continue;
      }
      if (prefixedReadOnly.test(token)) {
        if (!token.includes('=') && (token === '--sort' || token === '--format')) {
          consumedAsValue = true;
        }
        continue;
      }
      return true;
    }
  }
  return false;
}

const CURL_MUTATING_FLAG_RE =
  /\bcurl\b[\s\S]*(?:^|\s)(?:(?:-F|-T|-X|-d|-o|-O|-D|-c|-K)\S*|--(?:form|form-string|upload-file|json|request|data[\w-]*|output|remote-name|dump-header|cookie-jar|trace|trace-ascii|config)(?:=|\s|$))/;
const CURL_PRIVATE_HOST_RE =
  /\bcurl\b[\s\S]*(?:\/\/|\s|^)(?:localhost\b|127\.|0\.0\.0\.0|\[::1\]|169\.254\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i;
const CURL_FILE_SCHEME_RE = /\bcurl\b[\s\S]*\bfile:\/\//i;

/**
 * Strict positive allowlist for read-only `curl` invocations: only benign
 * status/header flags against non-loopback/non-private HTTP(S) URLs.
 */
const CURL_READONLY_PATTERN =
  /^curl(\s+(-[sSILf]+|--silent|--show-error|--head|--location|--fail))*\s+https?:\/\/(?!localhost\b|127\.|0\.0\.0\.0|\[::1\]|169\.254\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\S+$/;

/** Shell constructs that write, escalate or otherwise mutate state. */
const MUTATING_SHELL_PATTERNS = [
  />/, // covers > and >>
  /\brm\b/,
  /\bmv\b/,
  /\bcp\b/,
  /\bchmod\b/,
  /\bchown\b/,
  /\bsed\s+-i\b/,
  /\btee\b/,
  /\bdd\b/,
  /\bmkfs\b/,
  /\bsudo\b/,
  /\bgit\s+(push|commit|reset|checkout|clean|rebase|merge)\b/,
  /\bfind\b[\s\S]*\s-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)\b/,
  /\brg\b[\s\S]*\s--pre(?:-glob)?(?:=|\s|$)/,
  /\bgit\s+(diff|log|show)\b[\s\S]*--output(?:=|\s|$)/,
  /\bgit\s+(stash\s+(drop|clear|pop)|tag\s+-d|remote\s+(add|remove|set-url))\b/,
  CURL_MUTATING_FLAG_RE,
  CURL_PRIVATE_HOST_RE,
  CURL_FILE_SCHEME_RE,
];

/**
 * Conservative allowlist for read-only shell commands, used when the caller did
 * not supply `commandAllowlist` but enabled the readonly profile. `curl` is
 * validated separately with CURL_READONLY_PATTERN.
 */
const SAFE_SHELL_COMMAND =
  /^(ls|cat|head|tail|grep|rg|find|git\s+(status|log|diff|show|branch)|pwd|whoami|uname|df|du|ps|ss|journalctl|systemctl\s+status|node\s+-v|npm\s+-v)(\s|$)/;

function isSafeReadonlyShellCommand(resource) {
  if (typeof resource !== 'string') return false;
  if (CURL_READONLY_PATTERN.test(resource)) return true;
  return SAFE_SHELL_COMMAND.test(resource);
}

/**
 * Heuristic ReDoS/unsafe-regex detection for user-supplied commandAllowlist
 * patterns: nested quantifiers (including bounded ones) and repeated
 * overlapping alternations.
 */
function looksLikeUnsafeRegex(pattern) {
  if (/(?:[+*?]|\{\d+(?:,\d*)?\})\s*\)\s*(?:[+*?{]|\{\d)/.test(pattern)) return true;
  const groupRe = /\(([^()]+)\)\s*(?:[+*?]|\{\d)/g;
  let m;
  while ((m = groupRe.exec(pattern)) !== null) {
    const inner = m[1];
    if (!inner.includes('|')) continue;
    const branches = inner.split('|').map((b) => b.replace(/\\s/g, '').trim());
    for (let i = 0; i < branches.length; i += 1) {
      for (let j = 0; j < branches.length; j += 1) {
        if (i === j) continue;
        const a = branches[i];
        const b = branches[j];
        if (!a || !b) continue;
        if (a.startsWith(b) || b.startsWith(a)) return true;
      }
    }
  }
  return false;
}

/** Permission rule list injected into a session when readonly is requested. */
const READONLY_DENY_ACTIONS = [
  'edit',
  'write',
  'delete',
  'patch',
  'apply_patch',
  'execute',
  'opencode_api',
  'multiedit',
  'notebook_edit',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'str_replace_editor',
  'apply_diff',
  'unlink',
  'rmdir',
];
const READONLY_ALLOW_ACTIONS = ['read', 'glob', 'grep', 'list'];

function normalizeAction(action) {
  return String(action ?? '')
    .trim()
    .toLowerCase();
}

/**
 * Normalize an optional array of non-empty strings.
 *
 * @param {unknown} value raw option value
 * @param {string} name option name used in error messages
 * @param {{ lowercase?: boolean }} [options]
 * @returns {string[] | null} normalized list, or null when absent
 */
function normalizeStringArray(value, name, { lowercase = false } = {}) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new TypeError(`${name} must be an array of non-empty strings`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new TypeError(`${name}[${index}] must be a string, received ${typeof entry}`);
    }
    const trimmed = entry.trim();
    if (trimmed === '') {
      throw new TypeError(`${name}[${index}] must be a non-empty string`);
    }
    return lowercase ? trimmed.toLowerCase() : trimmed;
  });
}

/**
 * Validate and normalize guard options.
 *
 * `readOnly` and `permissionProfile: "readonly"` are kept consistent in both
 * directions. `allowAll` is intentionally incompatible with the readonly
 * profile: allowing everything while denying writes is a contradictory request.
 *
 * @param {Record<string, unknown>} [args] raw tool arguments
 * @param {{ allowAll?: boolean }} [options]
 * @returns {{
 *   permissionProfile: 'default' | 'readonly',
 *   readOnly: boolean,
 *   allowedTools: string[] | null,
 *   allowedWritePaths: string[] | null,
 *   commandAllowlist: string[] | null,
 *   compiledCommandAllowlist: RegExp[] | null,
 *   active: boolean,
 * }}
 */
export function parseGuardOptions(args = {}, { allowAll = false } = {}) {
  const raw = args ?? {};

  let readOnly = false;
  if (raw.readOnly !== undefined && raw.readOnly !== null) {
    if (typeof raw.readOnly !== 'boolean') {
      throw new TypeError('readOnly must be a boolean');
    }
    readOnly = raw.readOnly;
  }

  let permissionProfile = 'default';
  if (raw.permissionProfile !== undefined && raw.permissionProfile !== null) {
    if (raw.permissionProfile !== 'default' && raw.permissionProfile !== 'readonly') {
      throw new TypeError('permissionProfile must be "default" or "readonly"');
    }
    permissionProfile = raw.permissionProfile;
  }

  // Keep the two equivalent switches in sync in both directions.
  if (readOnly) permissionProfile = 'readonly';
  if (permissionProfile === 'readonly') readOnly = true;

  if (allowAll === true && permissionProfile === 'readonly') {
    throw new Error('allowAll cannot be combined with readOnly / permissionProfile="readonly"');
  }

  const allowedTools = normalizeStringArray(raw.allowedTools, 'allowedTools', { lowercase: true });
  const allowedWritePaths = normalizeStringArray(raw.allowedWritePaths, 'allowedWritePaths');
  const commandAllowlist = normalizeStringArray(raw.commandAllowlist, 'commandAllowlist');

  let compiledCommandAllowlist = null;
  if (commandAllowlist) {
    compiledCommandAllowlist = commandAllowlist.map((pattern) => {
      if (pattern.length > 512) {
        throw new TypeError(
          `commandAllowlist pattern is too long (${pattern.length} chars, maximum 512)`,
        );
      }
      if (looksLikeUnsafeRegex(pattern)) {
        throw new TypeError(
          `commandAllowlist pattern "${pattern}" looks unsafe (nested quantifier / ReDoS risk)`,
        );
      }
      try {
        return new RegExp(pattern);
      } catch (error) {
        throw new Error(
          `invalid commandAllowlist regex "${pattern}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  }

  const active = Boolean(
    readOnly ||
      allowedTools ||
      allowedWritePaths ||
      commandAllowlist,
  );

  return {
    permissionProfile,
    readOnly,
    allowedTools,
    allowedWritePaths,
    commandAllowlist,
    compiledCommandAllowlist,
    active,
  };
}

/**
 * Build the OpenCode session permission rules for a guard.
 *
 * The readonly profile statically denies write and privileged actions
 * (`execute`, `opencode_api`) while allowing read actions. In `allowedTools`
 * mode (non-readonly), write, command, and privileged actions not listed in
 * `allowedTools` are denied statically by default. Fine-grained
 * tool/path/command constraints are enforced at runtime by
 * `createPermissionEvaluator`.
 *
 * @param {ReturnType<typeof parseGuardOptions> | null | undefined} guard
 * @param {string} [dir] session working directory (reserved for future rules)
 * @returns {Array<{ action: string, resource: string, effect: 'allow' | 'deny' }> | undefined}
 */
export function buildSessionPermissions(guard, dir) {
  if (!guard || !guard.active) return undefined;
  const readOnly = guard.readOnly === true;
  const rules = [];

  if (readOnly) {
    const allowedReadActions = guard.allowedTools
      ? READONLY_ALLOW_ACTIONS.filter((action) => guard.allowedTools.includes(action))
      : READONLY_ALLOW_ACTIONS;
    rules.push(
      ...READONLY_DENY_ACTIONS.map((action) => ({ action, resource: '*', effect: 'deny' })),
      ...allowedReadActions.map((action) => ({ action, resource: '*', effect: 'allow' })),
    );
  }

  if (guard.allowedTools) {
    const allowed = new Set(guard.allowedTools);
    if (readOnly) {
      // Readonly already denies writes and unknown actions structurally; only
      // narrow read actions that the caller did not allow.
      for (const action of READ_ACTIONS) {
        if (!allowed.has(action)) {
          rules.push({ action, resource: '*', effect: 'deny' });
        }
      }
    } else {
      for (const action of guard.allowedTools) {
        // Leave command/write gating to the runtime evaluator when a regex or
        // path allowlist also applies, so static allows cannot bypass it.
        if (guard.compiledCommandAllowlist && isCommandAction(action)) continue;
        if (guard.allowedWritePaths && isWriteAction(action)) continue;
        rules.push({ action, resource: '*', effect: 'allow' });
      }
      for (const action of [...WRITE_ACTIONS, ...COMMAND_ACTIONS, ...PRIVILEGED_ACTIONS]) {
        if (!allowed.has(action)) {
          rules.push({ action, resource: '*', effect: 'deny' });
        }
      }
    }
  }

  if (guard.allowedWritePaths && !readOnly) {
    const base = typeof dir === 'string' && dir !== '' ? dir : process.cwd();
    const writeActions = [...WRITE_ACTIONS].filter(
      (action) => !guard.allowedTools || guard.allowedTools.includes(action),
    );
    for (const action of writeActions) {
      for (const allowed of guard.allowedWritePaths) {
        if (typeof allowed !== 'string' || allowed.trim() === '') continue;
        const resolved = path.resolve(base, allowed);
        rules.push({ action, resource: resolved, effect: 'allow' });
        rules.push({ action, resource: `${resolved}${path.sep}**`, effect: 'allow' });
      }
    }
  }

  return rules.length > 0 ? rules : undefined;
}

/**
 * @param {unknown} action
 * @returns {boolean} true for workspace-mutating actions
 */
export function isWriteAction(action) {
  return WRITE_ACTIONS.has(normalizeAction(action));
}

/**
 * @param {unknown} action
 * @returns {boolean} true for read-only actions
 */
export function isReadAction(action) {
  return READ_ACTIONS.has(normalizeAction(action));
}

/**
 * @param {unknown} action
 * @returns {boolean} true for shell/command actions
 */
export function isCommandAction(action) {
  return COMMAND_ACTIONS.has(normalizeAction(action));
}

/**
 * @param {unknown} action
 * @returns {boolean} true for privileged arbitrary code/API execution actions
 */
export function isPrivilegedAction(action) {
  return PRIVILEGED_ACTIONS.has(normalizeAction(action));
}

/**
 * Strict path containment check.
 *
 * A resource is allowed only when it resolves to an allowed path or to a
 * descendant of one. Comparing with `allowedPath + path.sep` prevents sibling
 * prefixes (`src` vs `src-evil`) and `../` traversal from escaping.
 *
 * @param {unknown} resourcePath path supplied by the permission request
 * @param {string[] | null | undefined} allowedWritePaths allowed roots
 * @param {string} [baseDir] base directory used to resolve relative paths
 * @returns {boolean}
 */
function resolveRealPath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    const parent = path.dirname(targetPath);
    if (parent === targetPath) return targetPath;
    return path.join(resolveRealPath(parent), path.basename(targetPath));
  }
}

export function isPathAllowed(resourcePath, allowedWritePaths, baseDir) {
  if (typeof resourcePath !== 'string' || resourcePath.trim() === '') return false;
  if (!Array.isArray(allowedWritePaths) || allowedWritePaths.length === 0) return false;

  const base = typeof baseDir === 'string' && baseDir !== '' ? baseDir : process.cwd();
  const target = resolveRealPath(path.resolve(base, resourcePath));

  return allowedWritePaths.some((allowed) => {
    if (typeof allowed !== 'string' || allowed.trim() === '') return false;
    const allowedPath = resolveRealPath(path.resolve(base, allowed));
    return target === allowedPath || target.startsWith(allowedPath + path.sep);
  });
}

export function hasMutatingShellCommand(resources) {
  const list = Array.isArray(resources) ? resources : [resources];
  return list.some(
    (resource) =>
      typeof resource === 'string' &&
      (MUTATING_SHELL_PATTERNS.some((pattern) => pattern.test(resource)) ||
        hasMutatingGitBranch(resource)),
  );
}

export function hasShellChainingOrSubshell(cmd) {
  if (typeof cmd !== 'string' || cmd === '') return false;
  return SHELL_METACHAR_PATTERNS.some((pattern) => pattern.test(cmd));
}

/**
 * Create a runtime permission evaluator for the guard.
 *
 * @param {ReturnType<typeof parseGuardOptions> | null | undefined} guard
 * @param {{ dir?: string, fallbackPolicy?: 'ask' | 'once' | 'always' | 'reject' }} [options]
 * @returns {((perm: { action?: unknown, resources?: unknown }, sid?: string) => {
 *   decision: 'once' | 'always' | 'reject' | 'ask',
 *   reason: string,
 * }) | null}
 */
export function createPermissionEvaluator(guard, { dir, fallbackPolicy = 'ask' } = {}) {
  if (!guard || !guard.active) return null;

  const isReadOnly = guard.readOnly === true;

  return (perm) => {
    const action = normalizeAction(perm?.action);
    const resources = Array.isArray(perm?.resources) ? perm.resources.map(String) : [];

    // Step A: explicit tool allowlist wins over every other rule.
    if (guard.allowedTools && !guard.allowedTools.includes(action)) {
      return { decision: 'reject', reason: `tool "${action}" is not in allowedTools` };
    }

    // Step B: readonly profile.
    if (isReadOnly) {
      if (isPrivilegedAction(action)) {
        return {
          decision: 'reject',
          reason: `privileged action "${action}" blocked by readonly profile`,
        };
      }

      if (isWriteAction(action)) {
        return {
          decision: 'reject',
          reason: `write action "${action}" blocked by readonly profile`,
        };
      }

      if (isCommandAction(action)) {
        if (
          hasMutatingShellCommand(resources) ||
          resources.some((resource) => hasShellChainingOrSubshell(resource))
        ) {
          return {
            decision: 'reject',
            reason: 'mutating shell command blocked by readonly profile',
          };
        }

        if (guard.compiledCommandAllowlist) {
          const allMatch = resources.every((resource) =>
            guard.compiledCommandAllowlist.some((pattern) => pattern.test(resource)),
          );
          if (!allMatch || resources.length === 0) {
            return { decision: 'reject', reason: 'command did not match commandAllowlist' };
          }
          return {
            decision: 'once',
            reason: 'command matched commandAllowlist in readonly profile',
          };
        }

        const allSafe =
          resources.length > 0 && resources.every((resource) => isSafeReadonlyShellCommand(resource));
        if (!allSafe) {
          return {
            decision: 'reject',
            reason: 'shell command not permitted in readonly profile',
          };
        }
        return { decision: 'once', reason: 'read-only shell command allowed by readonly profile' };
      }

      if (isReadAction(action)) {
        return { decision: 'once', reason: 'read action allowed by readonly profile' };
      }

      return { decision: 'reject', reason: `action "${action}" blocked by readonly profile` };
    }

    // Step C: command allowlist outside the readonly profile.
    if (guard.compiledCommandAllowlist && isCommandAction(action)) {
      const allMatch =
        resources.length > 0 &&
        resources.every((resource) =>
          guard.compiledCommandAllowlist.some((pattern) => pattern.test(resource)),
        );
      if (!allMatch) {
        return { decision: 'reject', reason: 'command did not match commandAllowlist' };
      }
    }

    // Step D: write path allowlist.
    if (guard.allowedWritePaths && isWriteAction(action)) {
      const allAllowed =
        resources.length > 0 &&
        resources.every((resource) => isPathAllowed(resource, guard.allowedWritePaths, dir));
      if (!allAllowed) {
        return { decision: 'reject', reason: 'write path outside allowedWritePaths' };
      }
    }

    return {
      decision: fallbackPolicy,
      reason: 'allowed by guard; deferred to permissionPolicy',
    };
  };
}
