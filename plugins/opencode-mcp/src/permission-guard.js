import fs from 'node:fs';
import path from 'node:path';
import { parse as parseShell } from 'shell-quote';

const WRITE_ACTIONS = new Set([
  'write', 'edit', 'patch', 'apply_patch', 'delete', 'rm', 'remove', 'create', 'mkdir', 'mv', 'cp',
  'rename', 'multiedit', 'notebook_edit', 'write_file', 'create_file', 'edit_file', 'delete_file',
  'str_replace_editor', 'apply_diff', 'unlink', 'rmdir',
]);
const READ_ACTIONS = new Set([
  'read', 'glob', 'grep', 'list', 'ls', 'view', 'find', 'search', 'status', 'inspect', 'fetch',
  'webfetch', 'web_fetch',
]);
const COMMAND_ACTIONS = new Set(['bash', 'shell', 'command', 'exec', 'run', 'terminal']);
const PRIVILEGED_ACTIONS = new Set(['execute', 'opencode_api']);
const UNSAFE_CONTROL_CHARS_RE = /[\n\r\0]/;
const MAX_SHELL_COMMAND_LENGTH = 65536;
const PLAIN_COMMAND_RE = /^[a-z0-9._-]+$/i;

function scanShellQuotesAndExpansions(command) {
  let quote = null;
  let sawExpansion = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      if (quote === '"') {
        const next = command[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') i += 1;
        continue;
      }
      if (i + 1 >= command.length) return { balanced: false, sawExpansion };
      i += 1;
      continue;
    }
    if (quote === '"') { if (ch === '"') { quote = null; continue; } }
    else if (ch === "'") { quote = "'"; continue; }
    else if (ch === '"') { quote = '"'; continue; }
    if (ch === '`') { sawExpansion = true; continue; }
    if (ch === '$') {
      const next = command[i + 1];
      if ((quote === null && (next === "'" || next === '"')) || next === '(' || next === '{') {
        sawExpansion = true;
      }
      continue;
    }
    if (quote === null && (ch === '<' || ch === '>') && command[i + 1] === '(') sawExpansion = true;
  }
  return { balanced: quote === null, sawExpansion };
}

function analyzeShellCommand(command) {
  if (typeof command !== 'string') return { safe: false, tokens: [] };
  if (command === '') return { safe: true, tokens: [] };
  if (command.length > MAX_SHELL_COMMAND_LENGTH || UNSAFE_CONTROL_CHARS_RE.test(command)) {
    return { safe: false, tokens: [] };
  }
  const { balanced, sawExpansion } = scanShellQuotesAndExpansions(command);
  if (!balanced || sawExpansion) return { safe: false, tokens: [] };
  let envExpansion = false;
  let parsed;
  try {
    parsed = parseShell(command, (varName) => {
      if (varName !== '') envExpansion = true;
      return '';
    });
  } catch {
    return { safe: false, tokens: [] };
  }
  if (envExpansion || !Array.isArray(parsed)) return { safe: false, tokens: [] };
  const tokens = [];
  for (const token of parsed) {
    if (typeof token === 'string') tokens.push(token);
    else if (token && typeof token === 'object' && token.op === 'glob' && typeof token.pattern === 'string') tokens.push(token.pattern);
    else return { safe: false, tokens: [] };
  }
  return { safe: true, tokens };
}

function tokenBasename(token) {
  const index = token.lastIndexOf('/');
  return index === -1 ? token : token.slice(index + 1);
}

const GIT_MUTATING_SUBCOMMANDS = new Set([
  'push', 'commit', 'reset', 'checkout', 'clean', 'rebase', 'merge', 'config', 'restore', 'switch',
  'apply', 'archive', 'format-patch', 'pull', 'fetch', 'clone', 'worktree', 'update-ref',
  'cherry-pick', 'revert', 'am', 'mv', 'rm', 'init', 'add', 'stage', 'bisect', 'notes', 'submodule',
]);
const GIT_READONLY_SAFE_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'show', 'branch', 'tag']);
const GIT_UNSAFE_GLOBAL_FLAGS = new Set([
  '-c', '-C', '--config-env', '--git-dir', '--work-tree', '--exec-path', '--namespace',
  '--super-prefix', '--attr-source',
]);
const GIT_STASH_MUTATING_ACTIONS = new Set(['drop', 'clear', 'pop', 'apply']);
const GIT_REMOTE_MUTATING_ACTIONS = new Set(['add', 'remove', 'set-url']);

function findGitInvocations(tokens) {
  const invocations = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokenBasename(tokens[i]) !== 'git') continue;
    let j = i + 1;
    let configOverride = false;
    while (j < tokens.length) {
      const token = tokens[j];
      if (GIT_UNSAFE_GLOBAL_FLAGS.has(token)) { configOverride = true; j += 2; continue; }
      const eq = token.indexOf('=');
      if (eq > 0 && GIT_UNSAFE_GLOBAL_FLAGS.has(token.slice(0, eq))) {
        configOverride = true; j += 1; continue;
      }
      if ((token.startsWith('-c') || token.startsWith('-C')) && token.length > 2) {
        configOverride = true; j += 1; continue;
      }
      if (token.startsWith('-')) { j += 1; continue; }
      break;
    }
    const subcommand = j < tokens.length ? tokens[j] : null;
    invocations.push({ index: i, subcommand, configOverride, args: j < tokens.length ? tokens.slice(j + 1) : [] });
  }
  return invocations;
}

const GIT_BRANCH_SIMPLE_FLAGS = new Set([
  '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '--show-current',
  '--no-contains', '--contains', '--merged', '--no-merged', '--no-color',
]);
const GIT_BRANCH_OPTIONAL_ARG_FLAGS = new Set(['--contains', '--no-contains', '--merged', '--no-merged']);
const GIT_BRANCH_REQUIRED_ARG_FLAGS = new Set(['--sort', '--format']);
const GIT_BRANCH_PREFIXED_READONLY_RE = /^--(?:sort|format|color|abbrev)(?:=.*)?$/;

function isGitBranchMutating(args) {
  let listMode = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token) continue;
    if (!token.startsWith('-')) { if (listMode) continue; return true; }
    if (GIT_BRANCH_SIMPLE_FLAGS.has(token)) {
      if (token === '--list') listMode = true;
      if (GIT_BRANCH_OPTIONAL_ARG_FLAGS.has(token) && i + 1 < args.length && !args[i + 1].startsWith('-')) i += 1;
      continue;
    }
    if (GIT_BRANCH_PREFIXED_READONLY_RE.test(token)) {
      if (!token.includes('=') && GIT_BRANCH_REQUIRED_ARG_FLAGS.has(token) && i + 1 < args.length) i += 1;
      continue;
    }
    return true;
  }
  return false;
}

const GIT_TAG_VALUE_FLAGS = new Set(['--sort', '--contains', '--merged', '--points-at']);
const GIT_TAG_PREFIXED_VALUE_RE = /^--(?:sort|contains|merged|points-at)=/;

function isGitTagMutating(args) {
  let listMode = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('-')) { if (listMode) continue; return true; }
    if (token === '-d' || token === '--delete') return true;
    if (token === '-l' || token === '--list') { listMode = true; continue; }
    if (token === '-n' || /^-n\d+$/.test(token)) continue;
    if (GIT_TAG_PREFIXED_VALUE_RE.test(token)) continue;
    if (GIT_TAG_VALUE_FLAGS.has(token)) {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) i += 1;
      continue;
    }
    return true;
  }
  return false;
}

function isGitInvocationMutating(invocation) {
  if (invocation.configOverride) return true;
  const { subcommand, args } = invocation;
  if (subcommand === null) return false;
  if (GIT_MUTATING_SUBCOMMANDS.has(subcommand)) return true;
  if (subcommand === 'branch') return isGitBranchMutating(args);
  if (subcommand === 'diff' || subcommand === 'log' || subcommand === 'show') {
    return args.some((arg) => arg === '--output' || arg.startsWith('--output='));
  }
  if (subcommand === 'stash') return args.some((arg) => GIT_STASH_MUTATING_ACTIONS.has(arg));
  if (subcommand === 'tag') return isGitTagMutating(args);
  if (subcommand === 'remote') return args.some((arg) => GIT_REMOTE_MUTATING_ACTIONS.has(arg));
  return false;
}

const MUTATING_COMMANDS = new Set(['rm', 'mv', 'cp', 'chmod', 'chown', 'tee', 'dd', 'mkfs', 'sudo']);
const DANGEROUS_FIND_FLAGS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);
const CURL_MUTATING_SHORT_CHARS = new Set(['F', 'T', 'X', 'd', 'o', 'O', 'D', 'c', 'K', ':', 'J', 'b', 'x', 'w']);
const CURL_SHORT_ARG_FLAGS = new Set(['A', 'C', 'e', 'E', 'H', 'm', 'r', 'u', 'U', 'y', 'Y', 'z']);
const CURL_MUTATING_LONG_FLAGS = new Set([
  '--form', '--form-string', '--upload-file', '--json', '--request', '--output', '--remote-name',
  '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--config', '--stderr',
  '--unix-socket', '--abstract-unix-socket', '--resolve', '--connect-to', '--next',
  '--remote-header-name', '--remote-name-all', '--output-dir', '--proxy', '--socks4', '--socks5',
  '--write-out', '--cookie', '--url-query',
]);
const CURL_READONLY_SHORT_FLAGS = new Set(['s', 'S', 'I', 'L', 'f']);
const CURL_READONLY_LONG_FLAGS = new Set(['--silent', '--show-error', '--head', '--location', '--fail']);

function isCurlMutatingFlag(token) {
  if (token.startsWith('--')) {
    const name = token.split('=')[0];
    return CURL_MUTATING_LONG_FLAGS.has(name) || name.startsWith('--data') || name.startsWith('--socks');
  }
  if (token.startsWith('-') && token.length > 1) {
    for (let i = 1; i < token.length; i += 1) {
      const ch = token[i];
      if (CURL_MUTATING_SHORT_CHARS.has(ch)) return true;
      if (CURL_SHORT_ARG_FLAGS.has(ch)) return false;
    }
  }
  return false;
}

function isPrivateOrLoopbackHost(hostname) {
  if (typeof hostname !== 'string' || hostname === '') return true;
  const host = hostname.toLowerCase().replaceAll('[', '').replaceAll(']', '').replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.includes(':')) {
    return (
      host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1' ||
      host.startsWith('::ffff:') ||
      /^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(host) ||
      host.startsWith('64:ff9b::') ||
      /^f[cd][0-9a-f]{2}:/.test(host) ||
      /^fe[89ab][0-9a-f]:/.test(host)
    );
  }
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const first = Number(match[1]);
  const second = Number(match[2]);
  const third = Number(match[3]);
  return (
    first === 0 || first === 10 || first === 127 || first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 192 && second === 0 && third === 0) ||
    (first === 198 && (second === 18 || second === 19))
  );
}

function isUnsafeCurlTarget(token) {
  if (token.includes('\\') || /^file:\/\//i.test(token)) return true;
  let parsed;
  try {
    parsed = new URL(token);
  } catch {
    try {
      parsed = new URL(`http://${token}`);
    } catch {
      return false;
    }
    return isPrivateOrLoopbackHost(parsed.hostname);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  return isPrivateOrLoopbackHost(parsed.hostname);
}

function isCurlMutating(args) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--url') {
      if (i + 1 < args.length && isUnsafeCurlTarget(args[i + 1])) return true;
      i += 1;
      continue;
    }
    if (token.startsWith('--url=')) {
      if (isUnsafeCurlTarget(token.slice('--url='.length))) return true;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      if (isCurlMutatingFlag(token)) return true;
      continue;
    }
    if (isUnsafeCurlTarget(token)) return true;
  }
  return false;
}

function isAllowedReadonlyCurlUrl(token) {
  if (token.includes('\\')) return false;
  let parsed;
  try {
    parsed = new URL(token);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  return Boolean(parsed.hostname) && !isPrivateOrLoopbackHost(parsed.hostname);
}

function isCurlReadonlySafe(tokens) {
  if (tokens.length < 2 || tokens[0] !== 'curl' || !PLAIN_COMMAND_RE.test(tokens[0])) return false;
  let urlCount = 0;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--') return false;
    if (token.startsWith('--')) {
      if (!CURL_READONLY_LONG_FLAGS.has(token)) return false;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      for (let j = 1; j < token.length; j += 1) {
        if (!CURL_READONLY_SHORT_FLAGS.has(token[j])) return false;
      }
      continue;
    }
    if (!isAllowedReadonlyCurlUrl(token)) return false;
    urlCount += 1;
  }
  return urlCount === 1;
}

const SED_DANGEROUS_SCRIPT_RE =
  /(?:^|[;\n])(?:\d+|\$)?\s*[wWe](?:\s|$)|\/[gpiI0-9]*[wWe][a-zA-Z0-9]*(?:\s|$)/;

function isSedMutating(args) {
  const scripts = [];
  let sawScriptFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--in-place' || arg.startsWith('--in-place=') || /^-[^-]*i/.test(arg)) return true;
    if (arg === '-f' || arg === '--file' || arg.startsWith('--file=')) return true;
    if (arg === '-e' || arg === '--expression') {
      if (i + 1 < args.length) scripts.push(args[i + 1]);
      i += 1;
      sawScriptFlag = true;
      continue;
    }
    if (arg.startsWith('--expression=')) {
      scripts.push(arg.slice('--expression='.length));
      sawScriptFlag = true;
      continue;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      const chars = arg.slice(1);
      for (let k = 0; k < chars.length; k += 1) {
        if (chars[k] === 'f') return true;
        if (chars[k] === 'e') {
          const rest = chars.slice(k + 1);
          if (rest) scripts.push(rest);
          else if (i + 1 < args.length) { scripts.push(args[i + 1]); i += 1; }
          sawScriptFlag = true;
          break;
        }
      }
      continue;
    }
    if (arg.startsWith('--')) continue;
    if (!sawScriptFlag && scripts.length === 0) scripts.push(arg);
  }
  return scripts.some((script) => SED_DANGEROUS_SCRIPT_RE.test(script));
}

function hasMutatingTokens(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const name = tokenBasename(tokens[i]);
    if (MUTATING_COMMANDS.has(name) || /^mkfs(?:\.|$)/.test(name)) return true;
    if (name === 'sed' && isSedMutating(tokens.slice(i + 1))) return true;
    if (name === 'find' && tokens.slice(i + 1).some((arg) => DANGEROUS_FIND_FLAGS.has(arg.split('=')[0]))) return true;
    if (name === 'rg' && tokens.slice(i + 1).some((arg) => /^--pre(?:-glob)?(?:=|$)/.test(arg))) return true;
    if (name === 'curl' && isCurlMutating(tokens.slice(i + 1))) return true;
  }
  return false;
}

const SAFE_READONLY_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'pwd', 'whoami', 'uname', 'df', 'du', 'ps', 'ss', 'journalctl',
]);
const JOURNALCTL_MUTATING_FLAGS = new Set([
  '--rotate', '--flush', '--relinquish-var', '--sync', '--update-catalog', '--setup-keys', '--verify-key',
]);
const SYSTEMCTL_UNSAFE_STATUS_FLAGS = new Set(['-H', '--host', '-M', '--machine', '--root', '--image']);

function isSafeReadonlyShellCommand(analysis) {
  if (!analysis.safe) return false;
  const { tokens } = analysis;
  if (tokens.length === 0) return false;
  const [command, subcommand] = tokens;
  if (!PLAIN_COMMAND_RE.test(command)) return false;
  if (command === 'curl') return isCurlReadonlySafe(tokens);
  if (SAFE_READONLY_COMMANDS.has(command)) {
    if (command === 'journalctl') {
      return !tokens.slice(1).some((arg) =>
        arg.startsWith('--vacuum-') || JOURNALCTL_MUTATING_FLAGS.has(arg.split('=')[0]),
      );
    }
    return true;
  }
  if (command === 'git') {
    const invocation = findGitInvocations(tokens)[0];
    return Boolean(
      invocation && invocation.index === 0 && !invocation.configOverride &&
      GIT_READONLY_SAFE_SUBCOMMANDS.has(subcommand),
    );
  }
  if (command === 'systemctl') {
    if (subcommand !== 'status') return false;
    return !tokens.slice(2).some((arg) =>
      /^-[HM]/.test(arg) || SYSTEMCTL_UNSAFE_STATUS_FLAGS.has(arg.split('=')[0]),
    );
  }
  if (command === 'node' || command === 'npm') return tokens.length === 2 && subcommand === '-v';
  return false;
}

function isMutatingAnalysis(analysis) {
  if (!analysis.safe) return true;
  if (analysis.tokens.length === 0) return false;
  return hasMutatingTokens(analysis.tokens) || findGitInvocations(analysis.tokens).some(isGitInvocationMutating);
}

function looksLikeUnsafeRegex(pattern) {
  if (/\\[1-9]/.test(pattern)) return true;
  if (/(?:(?:\.\*|\.\+).*){3,}/.test(pattern)) return true;
  if (/(?:[+*?]|\{\d+(?:,\d*)?\})\s*\)\s*(?:[+*?{]|\{\d)/.test(pattern)) return true;
  const groupRe = /\(([^()]+)\)\s*(?:[+*?]|\{\d)/g;
  let match;
  while ((match = groupRe.exec(pattern)) !== null) {
    const inner = match[1];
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

const READONLY_DENY_ACTIONS = [
  'edit', 'write', 'delete', 'patch', 'apply_patch', 'execute', 'opencode_api', 'multiedit',
  'notebook_edit', 'write_file', 'edit_file', 'create_file', 'delete_file', 'str_replace_editor',
  'apply_diff', 'unlink', 'rmdir',
];
const READONLY_ALLOW_ACTIONS = ['read', 'glob', 'grep', 'list'];

function normalizeAction(action) {
  return String(action ?? '').trim().toLowerCase();
}

function normalizeStringArray(value, name, { lowercase = false } = {}) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array of non-empty strings`);
  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new TypeError(`${name}[${index}] must be a string, received ${typeof entry}`);
    }
    const trimmed = entry.trim();
    if (trimmed === '') throw new TypeError(`${name}[${index}] must be a non-empty string`);
    return lowercase ? trimmed.toLowerCase() : trimmed;
  });
}

export function parseGuardOptions(args = {}, { allowAll = false } = {}) {
  const raw = args ?? {};
  let readOnly = false;
  if (raw.readOnly !== undefined && raw.readOnly !== null) {
    if (typeof raw.readOnly !== 'boolean') throw new TypeError('readOnly must be a boolean');
    readOnly = raw.readOnly;
  }
  let permissionProfile = 'default';
  if (raw.permissionProfile !== undefined && raw.permissionProfile !== null) {
    if (raw.permissionProfile !== 'default' && raw.permissionProfile !== 'readonly') {
      throw new TypeError('permissionProfile must be "default" or "readonly"');
    }
    permissionProfile = raw.permissionProfile;
  }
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
        throw new TypeError(`commandAllowlist pattern is too long (${pattern.length} chars, maximum 512)`);
      }
      if (looksLikeUnsafeRegex(pattern)) {
        throw new TypeError(`commandAllowlist pattern "${pattern}" looks unsafe (nested quantifier / ReDoS risk)`);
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

  const active = Boolean(readOnly || allowedTools || allowedWritePaths || commandAllowlist);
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
      for (const action of READ_ACTIONS) {
        if (!allowed.has(action)) rules.push({ action, resource: '*', effect: 'deny' });
      }
    } else {
      for (const action of guard.allowedTools) {
        if (guard.compiledCommandAllowlist && isCommandAction(action)) continue;
        if (guard.allowedWritePaths && isWriteAction(action)) continue;
        rules.push({ action, resource: '*', effect: 'allow' });
      }
      for (const action of [...WRITE_ACTIONS, ...COMMAND_ACTIONS, ...PRIVILEGED_ACTIONS]) {
        if (!allowed.has(action)) rules.push({ action, resource: '*', effect: 'deny' });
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

export function isWriteAction(action) {
  return WRITE_ACTIONS.has(normalizeAction(action));
}

export function isReadAction(action) {
  return READ_ACTIONS.has(normalizeAction(action));
}

export function isCommandAction(action) {
  return COMMAND_ACTIONS.has(normalizeAction(action));
}

export function isPrivilegedAction(action) {
  return PRIVILEGED_ACTIONS.has(normalizeAction(action));
}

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
  return list.some((resource) => typeof resource === 'string' && isMutatingAnalysis(analyzeShellCommand(resource)));
}

export function hasShellChainingOrSubshell(cmd) {
  if (typeof cmd !== 'string' || cmd === '') return false;
  const analysis = analyzeShellCommand(cmd);
  if (!analysis.safe) return true;
  return findGitInvocations(analysis.tokens).some((invocation) => invocation.configOverride);
}

export function createPermissionEvaluator(guard, { dir, fallbackPolicy = 'ask' } = {}) {
  if (!guard || !guard.active) return null;
  const isReadOnly = guard.readOnly === true;
  return (perm) => {
    const action = normalizeAction(perm?.action);
    const resources = Array.isArray(perm?.resources) ? perm.resources.map(String) : [];

    if (guard.allowedTools && !guard.allowedTools.includes(action)) {
      return { decision: 'reject', reason: `tool "${action}" is not in allowedTools` };
    }

    if (isReadOnly) {
      if (isPrivilegedAction(action)) {
        return { decision: 'reject', reason: `privileged action "${action}" blocked by readonly profile` };
      }
      if (isWriteAction(action)) {
        return { decision: 'reject', reason: `write action "${action}" blocked by readonly profile` };
      }
      if (isCommandAction(action)) {
        const analyses = resources.map((resource) => analyzeShellCommand(resource));
        if (analyses.some(isMutatingAnalysis)) {
          return { decision: 'reject', reason: 'mutating shell command blocked by readonly profile' };
        }
        if (guard.compiledCommandAllowlist) {
          const allMatch = resources.every((resource) =>
            guard.compiledCommandAllowlist.some((pattern) => pattern.test(resource)),
          );
          if (!allMatch || resources.length === 0) {
            return { decision: 'reject', reason: 'command did not match commandAllowlist' };
          }
          return { decision: 'once', reason: 'command matched commandAllowlist in readonly profile' };
        }
        const allSafe = resources.length > 0 && analyses.every(isSafeReadonlyShellCommand);
        if (!allSafe) {
          return { decision: 'reject', reason: 'shell command not permitted in readonly profile' };
        }
        return { decision: 'once', reason: 'read-only shell command allowed by readonly profile' };
      }
      if (isReadAction(action)) {
        return { decision: 'once', reason: 'read action allowed by readonly profile' };
      }
      return { decision: 'reject', reason: `action "${action}" blocked by readonly profile` };
    }

    if (guard.compiledCommandAllowlist && isCommandAction(action)) {
      const allMatch = resources.length > 0 && resources.every((resource) =>
        guard.compiledCommandAllowlist.some((pattern) => pattern.test(resource)),
      );
      if (!allMatch) {
        return { decision: 'reject', reason: 'command did not match commandAllowlist' };
      }
    }

    if (guard.allowedWritePaths && isWriteAction(action)) {
      const allAllowed = resources.length > 0 && resources.every((resource) =>
        isPathAllowed(resource, guard.allowedWritePaths, dir),
      );
      if (!allAllowed) {
        return { decision: 'reject', reason: 'write path outside allowedWritePaths' };
      }
    }

    return { decision: fallbackPolicy, reason: 'allowed by guard; deferred to permissionPolicy' };
  };
}
