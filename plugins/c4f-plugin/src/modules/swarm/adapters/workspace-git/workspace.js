import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { BusError } from '../../contract/domain-errors.js';
import { WORKSPACE_MODE, WORKSPACE_MODES } from '../../contract/constants.js';
import { validateSpaceId, validateMemberName } from '../../contract/board-schemas.js';

const MAX_BUFFER = 10 * 1024 * 1024;
export const DEFAULT_GIT_TIMEOUT_MS = 5000;
const MAX_VERIFY_OUTPUT_CHARS = 8000;

export const ALLOWED_VERIFY_BINARIES = new Set([
  'npm',
  'pnpm',
  'yarn',
  'node',
  'python3',
  'pytest',
  'cargo',
  'go',
  'make',
  'ctest',
]);

const SHELL_META_RE = /[\s;&|`$<>(){}[\]\\'"!*?~\n\r]/;

function invalidVerifyCommand(message, extra = {}) {
  throw new BusError('INVALID_ACTION', {
    field: 'verifyCommand',
    message,
    ...extra,
  });
}

export function validateVerifyCommand(verifyCommand) {
  if (verifyCommand === undefined || verifyCommand === null) return null;
  if (!Array.isArray(verifyCommand) || verifyCommand.length === 0) {
    invalidVerifyCommand('verifyCommand must be a non-empty array [binary, ...args]');
  }
  for (let i = 0; i < verifyCommand.length; i += 1) {
    const arg = verifyCommand[i];
    if (typeof arg !== 'string') {
      invalidVerifyCommand(`verifyCommand[${i}] must be a string`, {
        reason: 'non_string',
        index: i,
      });
    }
    if (arg.includes('\0')) {
      invalidVerifyCommand(`verifyCommand[${i}] must not contain NUL bytes`, {
        reason: 'nul_byte',
        index: i,
      });
    }
  }
  const binary = verifyCommand[0];
  if (binary.length === 0) {
    invalidVerifyCommand('verifyCommand binary must be non-empty', {
      reason: 'empty_binary',
    });
  }
  if (binary.includes('..')) {
    invalidVerifyCommand('verifyCommand binary must not contain path traversal', {
      reason: 'path_traversal',
      binary,
    });
  }
  if (SHELL_META_RE.test(binary)) {
    invalidVerifyCommand('verifyCommand binary must not contain shell metacharacters', {
      reason: 'shell_metacharacters',
      binary,
    });
  }
  const base = path.basename(binary);
  if (!ALLOWED_VERIFY_BINARIES.has(base)) {
    invalidVerifyCommand(
      `verifyCommand binary ${base || binary} is not allowlisted; allowed: ${[...ALLOWED_VERIFY_BINARIES].join(', ')}`,
      { reason: 'binary_not_allowed', binary },
    );
  }
  return [...verifyCommand];
}

const landQueues = new Map();

function withLandLock(rootDir, fn) {
  const key = path.resolve(rootDir);
  const previous = landQueues.get(key) ?? Promise.resolve();
  const run = previous.then(() => fn());
  const tail = run.then(() => undefined, () => undefined);
  landQueues.set(key, tail);
  tail.then(() => {
    if (landQueues.get(key) === tail) landQueues.delete(key);
  });
  return run;
}

function truncateVerifyOutput(text) {
  const value = String(text ?? '');
  if (value.length <= MAX_VERIFY_OUTPUT_CHARS) return value;
  return `${value.slice(0, MAX_VERIFY_OUTPUT_CHARS)}\n… [truncated ${value.length - MAX_VERIFY_OUTPUT_CHARS} chars]`;
}

function execVerify(binary, args, { cwd, timeoutMs, maxBuffer = MAX_BUFFER }) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(result);
    };
    const combined = (stdout, stderr) => {
      const parts = [];
      if (typeof stdout === 'string' && stdout.length > 0) parts.push(stdout);
      if (typeof stderr === 'string' && stderr.length > 0) parts.push(stderr);
      return parts.join('\n');
    };
    try {
      child = execFile(
        binary,
        args,
        {
          cwd,
          shell: false,
          encoding: 'utf8',
          maxBuffer,
          killSignal: 'SIGKILL',
          detached: process.platform !== 'win32',
        },
        (err, stdout, stderr) => {
          const output = combined(stdout, stderr);
          if (!err) {
            finish({ ok: true, exitCode: 0, output: truncateVerifyOutput(output) });
            return;
          }
          const exitCode = typeof err.code === 'number'
            ? err.code
            : (typeof err.code === 'string' && /^\d+$/.test(err.code) ? Number(err.code) : null);
          finish({
            ok: false,
            exitCode,
            output: truncateVerifyOutput(output || err.message || String(err)),
          });
        },
      );
    } catch (err) {
      finish({
        ok: false,
        exitCode: null,
        output: truncateVerifyOutput(err?.message ?? String(err)),
      });
      return;
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const timeoutError = `verify command timed out after ${timeoutMs}ms`;
        killProcessTree(child);
        finish({
          ok: false,
          exitCode: null,
          timedOut: true,
          output: truncateVerifyOutput(timeoutError),
        });
      }, timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
  });
}

function killProcessTree(child) {
  if (!child || typeof child.pid !== 'number') return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Process already gone.
    }
  }
}

function execGit(args, { cwd, maxBuffer }, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timer = null;
    const finish = (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    };
    try {
      child = execFile(
        'git',
        args,
        {
          cwd,
          encoding: 'utf8',
          maxBuffer,
          killSignal: 'SIGKILL',
          detached: process.platform !== 'win32',
        },
        (err, stdout, stderr) => {
          finish(err, typeof stdout === 'string' ? stdout : '', typeof stderr === 'string' ? stderr : '');
        },
      );
    } catch (err) {
      finish(err, '', err?.message ?? '');
      return;
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const timeoutError = new Error(`git command timed out after ${timeoutMs}ms`);
        timeoutError.code = 'ETIMEDOUT';
        timeoutError.killed = true;
        killProcessTree(child);
        finish(timeoutError, '', timeoutError.message);
      }, timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
  });
}

async function tryGit(args, cwd, { timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  try {
    const { stdout, stderr } = await execGit(
      args,
      { cwd, maxBuffer: MAX_BUFFER },
      timeoutMs,
    );
    return { ok: true, code: 0, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err) {
    const stdout = typeof err?.stdout === 'string' ? err.stdout : '';
    const stderr =
      typeof err?.stderr === 'string' && err.stderr.length > 0
        ? err.stderr
        : err?.message ?? 'git command failed';
    if (typeof err?.code !== 'number') {
      throw new BusError('DELIVERY_FAILED', {
        message: (stderr || String(err?.message ?? err)).trim(),
        args,
      });
    }
    return { ok: false, code: err.code, stdout, stderr };
  }
}

async function assertGit(args, cwd, opts) {
  const res = await tryGit(args, cwd, opts);
  if (!res.ok) {
    const message = (res.stderr || res.stdout || 'git command failed').trim();
    throw new BusError('DELIVERY_FAILED', { message, args });
  }
  return res.stdout;
}

async function isGitRepo(rootDir, opts) {
  const res = await tryGit(['-C', rootDir, 'rev-parse', '--is-inside-work-tree'], undefined, opts);
  return res.ok && res.stdout.trim() === 'true';
}

async function refExists(rootDir, ref, opts) {
  const res = await tryGit(['-C', rootDir, 'rev-parse', '--verify', '--quiet', ref], undefined, opts);
  return res.ok && res.stdout.trim().length > 0;
}

async function revParseRef(rootDir, ref, opts) {
  const res = await tryGit(['-C', rootDir, 'rev-parse', '--verify', '--quiet', ref], undefined, opts);
  return res.ok && res.stdout.trim().length > 0 ? res.stdout.trim() : null;
}

async function branchHasWorktree(rootDir, branchRef, opts) {
  const res = await tryGit(['-C', rootDir, 'worktree', 'list', '--porcelain'], undefined, opts);
  if (!res.ok) return false;
  const target = `branch ${branchRef}`;
  return res.stdout.split(/\r?\n/).some((line) => line.trim() === target);
}

async function worktreePaths(rootDir, opts) {
  const res = await tryGit(['-C', rootDir, 'worktree', 'list', '--porcelain'], undefined, opts);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.resolve(line.slice('worktree '.length).trim()));
}

async function isOrphanEmptyWorkspaceDir(rootDir, workspacePath, opts) {
  let entries;
  try {
    entries = await fs.readdir(workspacePath);
  } catch {
    return false;
  }
  if (entries.length === 0) return true;
  if (!entries.includes('.git')) return false;
  const repoCheck = await tryGit(
    ['-C', workspacePath, 'rev-parse', '--is-inside-work-tree'],
    undefined,
    opts,
  );
  if (!repoCheck.ok || repoCheck.stdout.trim() !== 'true') return true;
  const status = await tryGit(['-C', workspacePath, 'status', '--porcelain'], undefined, opts);
  if (!status.ok || status.stdout.trim().length > 0) return false;
  const head = await revParseRef(workspacePath, 'HEAD', opts);
  if (!head) return false;
  return isAncestor(rootDir, head, 'HEAD', opts);
}

function parseConflictFiles(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  const files = [];
  // First line is the merged tree OID; conflicted paths follow until a blank line.
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim().length === 0) break;
    files.push(line.trim());
  }
  return files;
}

async function inspectMergeability(rootDir, branch, opts) {
  try {
    const res = await tryGit(
      ['-C', rootDir, 'merge-tree', '--write-tree', '--name-only', 'HEAD', branch],
      undefined,
      opts,
    );
    if (res.ok) return { mergeable: true, conflictFiles: [] };
    if (res.code === 1) {
      return { mergeable: false, conflictFiles: parseConflictFiles(res.stdout) };
    }
    return { mergeable: null, conflictFiles: [] };
  } catch {
    return { mergeable: null, conflictFiles: [] };
  }
}

async function isAncestor(rootDir, ref, target, opts) {
  const args = ['-C', rootDir, 'merge-base', '--is-ancestor', ref, target];
  const res = await tryGit(args, undefined, opts);
  if (res.ok) return true;
  if (res.code === 1) return false;
  const text = `${res.stderr}\n${res.stdout}`;
  if (/not a valid|bad object|unknown revision|ambiguous|needed a single revision/i.test(text)) {
    return false;
  }
  throw new BusError('DELIVERY_FAILED', {
    message: text.trim() || 'git merge-base --is-ancestor failed',
    args,
  });
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw new BusError('DELIVERY_FAILED', {
      message: err?.message ?? String(err),
      path: target,
    });
  }
}

async function ensureDirectory(target) {
  try {
    await fs.mkdir(target, { recursive: true });
  } catch (err) {
    throw new BusError('DELIVERY_FAILED', {
      message: err?.message ?? String(err),
      path: target,
    });
  }
}

async function removeDirectory(target) {
  try {
    await fs.rm(target, { recursive: true, force: true });
  } catch (err) {
    throw new BusError('DELIVERY_FAILED', {
      message: err?.message ?? String(err),
      path: target,
    });
  }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolve the main checkout for a directory inside (or outside) a git repo.
 *
 * When rootDir is inside a git repo, the first `git worktree list` entry is
 * the main checkout, so linked worktrees share the main checkout's `local/`
 * state. Non-git directories and any git failure fall back to rootDir.
 * This helper never throws.
 *
 * @param {string} rootDir
 * @returns {Promise<string>}
 */
export async function resolveSharedRoot(rootDir, { timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  let fallback;
  try {
    fallback = path.resolve(
      typeof rootDir === 'string' && rootDir.trim().length > 0 ? rootDir : '.',
    );
  } catch {
    return process.cwd();
  }
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) return fallback;
  try {
    const res = await tryGit(
      ['-C', rootDir, 'worktree', 'list', '--porcelain'],
      undefined,
      { timeoutMs },
    );
    if (!res.ok) return fallback;
    const line = res.stdout
      .split(/\r?\n/)
      .find((entry) => entry.startsWith('worktree '));
    if (!line) return fallback;
    const worktreePath = line.slice('worktree '.length).trim();
    if (worktreePath.length === 0) return fallback;
    return path.resolve(worktreePath);
  } catch {
    return fallback;
  }
}

function validateMode(mode) {
  const resolved = mode === undefined ? WORKSPACE_MODE.INHERIT : mode;
  if (typeof resolved !== 'string' || !WORKSPACE_MODES.has(resolved)) {
    throw new BusError('INVALID_ACTION', { field: 'mode', mode });
  }
  return resolved;
}

function validateSpaceAndName(space, name, { requireName }) {
  const spaceId = validateSpaceId(space);
  let memberName;
  if (name !== undefined) {
    memberName = validateMemberName(name);
  } else if (requireName) {
    throw new BusError('INVALID_ID', { name });
  }
  return { spaceId, name: memberName };
}

export function createWorkspaceManager(opts = {}) {
  const baseRootDir = opts.rootDir === undefined ? undefined : path.resolve(opts.rootDir);
  const workspaceRoot = path.resolve(
    opts.workspaceRoot ?? path.join(
      baseRootDir ?? process.cwd(),
      'local',
      'agents',
      'worktrees',
    ),
  );
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_GIT_TIMEOUT_MS;
  const gitOpts = { timeoutMs };
  const gitRepoCacheTtlMs = 30000;
  const gitRepoCacheMax = 64;
  const gitRepoCache = new Map();

  async function isGitRepoCached(rootDir) {
    const key = rootDir;
    const nowMs = Date.now();
    const cached = gitRepoCache.get(key);
    if (cached && nowMs - cached.at < gitRepoCacheTtlMs) {
      gitRepoCache.delete(key);
      gitRepoCache.set(key, cached);
      return cached.value;
    }
    if (cached) gitRepoCache.delete(key);
    const value = await isGitRepo(rootDir, gitOpts);
    gitRepoCache.set(key, { value, at: Date.now() });
    while (gitRepoCache.size > gitRepoCacheMax) {
      const oldest = gitRepoCache.keys().next().value;
      gitRepoCache.delete(oldest);
    }
    return value;
  }

  function resolveRootDir(callRootDir) {
    const candidate = callRootDir ?? baseRootDir;
    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      throw new BusError('INVALID_ACTION', { field: 'rootDir' });
    }
    return path.resolve(candidate);
  }

  function workspacePathFor(spaceId, name) {
    const target = path.resolve(workspaceRoot, spaceId, name);
    if (!isInside(workspaceRoot, target)) {
      throw new BusError('INVALID_ACTION', { field: 'path' });
    }
    return target;
  }

  function resolveCallPath(spaceId, name, providedPath) {
    const expected = workspacePathFor(spaceId, name);
    if (providedPath === undefined || providedPath === null) return expected;
    if (typeof providedPath !== 'string') {
      throw new BusError('INVALID_ACTION', { field: 'path' });
    }
    const resolved = path.resolve(providedPath);
    if (resolved === expected) return resolved;
    const legacy = path.resolve(
      os.tmpdir(),
      'opencode-swarm',
      spaceId,
      name,
    );
    if (resolved === legacy) return resolved;
    throw new BusError('INVALID_ACTION', { field: 'path', path: providedPath });
  }

  function resolveBranch(spaceId, name, branch) {
    const expected = `swarm/${spaceId}/${name}`;
    if (branch !== undefined && branch !== null && branch !== expected) {
      throw new BusError('INVALID_ACTION', { field: 'branch', branch });
    }
    return expected;
  }

  async function prepare(input = {}) {
    const mode = validateMode(input.mode);
    const { spaceId, name } = validateSpaceAndName(input.space, input.name, {
      requireName: mode !== 'inherit',
    });
    const rootDir = resolveRootDir(input.rootDir);

    if (mode === WORKSPACE_MODE.INHERIT) {
      return { mode: WORKSPACE_MODE.INHERIT, path: rootDir, branch: null, rootDir };
    }

    const workspacePath = workspacePathFor(spaceId, name);
    if (!(await isGitRepoCached(rootDir))) {
      return { mode: WORKSPACE_MODE.INHERIT, path: rootDir, branch: null, rootDir };
    }

    const branch = resolveBranch(spaceId, name, undefined);
    await ensureDirectory(path.dirname(workspacePath));

    const branchRef = `refs/heads/${branch}`;
    let pathPreExisted = await pathExists(workspacePath);
    if (pathPreExisted) {
      const listed = (await worktreePaths(rootDir, gitOpts))
        .some((entry) => entry === path.resolve(workspacePath));
      if (!listed && await isOrphanEmptyWorkspaceDir(rootDir, workspacePath, gitOpts)) {
        try {
          await assertGit(['-C', rootDir, 'worktree', 'prune'], undefined, gitOpts);
          await removeDirectory(workspacePath);
          pathPreExisted = false;
        } catch {
          // Best effort orphan cleanup; git worktree add below will report errors.
        }
      }
    }
    const branchPreExisted = await refExists(rootDir, branchRef, gitOpts);
    let staleBranchSha = null;
    if (branchPreExisted) {
      const attached = await branchHasWorktree(rootDir, branchRef, gitOpts);
      const merged = await isAncestor(rootDir, branchRef, 'HEAD', gitOpts);
      if (!attached && merged) {
        // Stale already-merged branch left by an earlier crash; safe to remove.
        // Unmerged or attached branches are never deleted.
        const sha = await revParseRef(rootDir, branchRef, gitOpts);
        if (sha) {
          await assertGit(['-C', rootDir, 'update-ref', '-d', branchRef], undefined, gitOpts);
          staleBranchSha = sha;
        }
      }
    }

    async function rollbackPrepare() {
      try {
        if (!pathPreExisted && await pathExists(workspacePath)) {
          try {
            await assertGit(['-C', rootDir, 'worktree', 'remove', '--force', workspacePath], undefined, gitOpts);
          } catch {
            try {
              await removeDirectory(workspacePath);
            } catch {
              // best effort rollback
            }
          }
        }
        if (await isGitRepoCached(rootDir)) {
          try {
            await assertGit(['-C', rootDir, 'worktree', 'prune'], undefined, gitOpts);
          } catch {
            // best effort rollback
          }
          if (staleBranchSha && !(await refExists(rootDir, branchRef, gitOpts))) {
            try {
              await assertGit(['-C', rootDir, 'update-ref', branchRef, staleBranchSha], undefined, gitOpts);
            } catch {
              // best effort rollback
            }
          }
          if (!branchPreExisted && await refExists(rootDir, branchRef, gitOpts)) {
            try {
              await assertGit(['-C', rootDir, 'update-ref', '-d', branchRef], undefined, gitOpts);
            } catch {
              // best effort rollback
            }
          }
        }
      } catch {
        // Best effort rollback must never hide the original prepare failure.
      }
    }

    try {
      await assertGit(
        ['-C', rootDir, 'worktree', 'add', '-b', branch, workspacePath, 'HEAD'],
        undefined,
        gitOpts,
      );
    } catch (err) {
      await rollbackPrepare();
      throw err;
    }

    return { mode, path: workspacePath, branch, rootDir };
  }

  async function inspect(input = {}) {
    const mode = validateMode(input.mode);
    const { spaceId, name } = validateSpaceAndName(input.space, input.name, {
      requireName: mode !== 'inherit',
    });

    if (mode === WORKSPACE_MODE.INHERIT) {
      return { dirty: false, unmerged: false, head: null };
    }

    const rootDir = resolveRootDir(input.rootDir);
    const workspacePath = resolveCallPath(spaceId, name, input.path);
    const branch = resolveBranch(spaceId, name, input.branch);

    if (!(await pathExists(workspacePath))) {
      let unmerged = false;
      if (await refExists(rootDir, branch, gitOpts)) {
        const merged = await isAncestor(rootDir, branch, 'HEAD', gitOpts);
        unmerged = !merged;
      }
      return { dirty: false, unmerged, head: null, missing: true };
    }

    const statusOut = await assertGit(['-C', workspacePath, 'status', '--porcelain'], undefined, gitOpts);
    const dirty = statusOut.trim().length > 0;
    const head = (await assertGit(['-C', workspacePath, 'rev-parse', 'HEAD'], undefined, gitOpts)).trim();

    const merged = await isAncestor(rootDir, branch, 'HEAD', gitOpts);

    return { dirty, unmerged: !merged, head };
  }

  async function inspectDetailed(input = {}) {
    const mode = validateMode(input.mode);
    const { spaceId, name } = validateSpaceAndName(input.space, input.name, {
      requireName: mode !== 'inherit',
    });
    const base = await inspect(input);
    if (mode === WORKSPACE_MODE.INHERIT) {
      return {
        ...base,
        aheadCount: 0,
        changedFiles: [],
        diffStat: '',
        mergeable: null,
        conflictFiles: [],
      };
    }
    const rootDir = resolveRootDir(input.rootDir);
    const branch = resolveBranch(spaceId, name, input.branch);
    const branchExists = await refExists(rootDir, branch, gitOpts)
      || await refExists(rootDir, `refs/heads/${branch}`, gitOpts);
    if (!branchExists) {
      return {
        ...base,
        aheadCount: 0,
        changedFiles: [],
        diffStat: '',
        mergeable: null,
        conflictFiles: [],
      };
    }
    const revList = await tryGit(
      ['-C', rootDir, 'rev-list', '--count', `HEAD..${branch}`],
      undefined,
      gitOpts,
    );
    const aheadCount = revList.ok ? (Number(revList.stdout.trim()) || 0) : 0;
    const names = await tryGit(
      ['-C', rootDir, 'diff', '--name-only', `HEAD...${branch}`],
      undefined,
      gitOpts,
    );
    const changedFiles = names.ok
      ? names.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      : [];
    const stat = await tryGit(
      ['-C', rootDir, 'diff', '--stat', `HEAD...${branch}`],
      undefined,
      gitOpts,
    );
    const diffStat = stat.ok ? stat.stdout.trim() : '';
    const merge = await inspectMergeability(rootDir, branch, gitOpts);
    return {
      ...base,
      aheadCount,
      changedFiles,
      diffStat,
      mergeable: merge.mergeable,
      conflictFiles: merge.conflictFiles,
    };
  }

  async function cleanup(input = {}) {
    const mode = validateMode(input.mode);
    const { spaceId, name } = validateSpaceAndName(input.space, input.name, {
      requireName: mode !== 'inherit',
    });

    if (mode === WORKSPACE_MODE.INHERIT) return { removed: false };

    const rootDir = resolveRootDir(input.rootDir);
    const workspacePath = resolveCallPath(spaceId, name, input.path);
    const branch = resolveBranch(spaceId, name, input.branch);

    if (workspacePath === rootDir || isInside(workspacePath, rootDir)) {
      throw new BusError('INVALID_ACTION', { field: 'path', path: input.path });
    }

    if (!(await pathExists(workspacePath))) {
      if (await isGitRepoCached(rootDir)) {
        await assertGit(['-C', rootDir, 'worktree', 'prune'], undefined, gitOpts);
        if (await refExists(rootDir, `refs/heads/${branch}`, gitOpts)) {
          await assertGit(['-C', rootDir, 'branch', '-D', branch], undefined, gitOpts);
        }
      }
      return { removed: false };
    }

    await assertGit(['-C', rootDir, 'worktree', 'remove', '--force', workspacePath], undefined, gitOpts);
    await assertGit(['-C', rootDir, 'worktree', 'prune'], undefined, gitOpts);
    if (await refExists(rootDir, `refs/heads/${branch}`, gitOpts)) {
      await assertGit(['-C', rootDir, 'branch', '-D', branch], undefined, gitOpts);
    }
    return { removed: true };
  }

  async function land(input = {}) {
    const { spaceId, name } = validateSpaceAndName(input.space, input.name, {
      requireName: true,
    });
    const branch = resolveBranch(spaceId, name, input.branch);
    const verify = validateVerifyCommand(input.verifyCommand);
    const rootDir = resolveRootDir(input.rootDir);
    const requestedTimeout = Number(input.verifyTimeoutMs);
    const verifyTimeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? requestedTimeout
      : 60000;

    return withLandLock(rootDir, async () => {
      if (!(await isGitRepo(rootDir, gitOpts))) {
        throw new BusError('INVALID_ACTION', {
          field: 'rootDir',
          rootDir,
          message: 'rootDir is not a git repository',
        });
      }
      const branchRef = `refs/heads/${branch}`;
      if (!(await refExists(rootDir, branchRef, gitOpts))) {
        throw new BusError('INVALID_ACTION', {
          field: 'branch',
          branch,
          message: `branch ${branch} does not exist`,
        });
      }

      const statusRes = await tryGit(
        ['-C', rootDir, 'status', '--porcelain'],
        undefined,
        gitOpts,
      );
      if (!statusRes.ok) {
        throw new BusError('DELIVERY_FAILED', {
          message: (statusRes.stderr || statusRes.stdout || 'git status failed').trim(),
        });
      }
      if (statusRes.stdout.trim().length > 0) {
        throw new BusError('WORKSPACE_DIRTY', {
          space: spaceId,
          name,
          reason: 'root_dirty',
          message: 'Root workspace has uncommitted changes; commit or stash before landing',
        });
      }

      const previousHead = (await assertGit(
        ['-C', rootDir, 'rev-parse', 'HEAD'],
        undefined,
        gitOpts,
      )).trim();

      if (input.baseHead !== undefined && input.baseHead !== null) {
        const expected = String(input.baseHead).trim();
        if (previousHead !== expected) {
          throw new BusError('TASK_CONFLICT', {
            space: spaceId,
            name,
            reason: 'stale_base_head',
            expected: input.baseHead,
            actual: previousHead,
          });
        }
      }

      const detailed = await inspectDetailed({
        space: spaceId,
        mode: 'share',
        name,
        branch,
        rootDir,
      });
      if (detailed.mergeable === false) {
        throw new BusError('TASK_CONFLICT', {
          space: spaceId,
          name,
          reason: 'merge_conflict',
          conflictFiles: Array.isArray(detailed.conflictFiles) ? detailed.conflictFiles : [],
        });
      }

      let mergeFailure = null;
      try {
        const mergeRes = await tryGit(
          ['-C', rootDir, 'merge', '--no-edit', branch],
          undefined,
          gitOpts,
        );
        if (!mergeRes.ok) {
          mergeFailure = (mergeRes.stderr || mergeRes.stdout || 'git merge failed').trim();
        }
      } catch (err) {
        mergeFailure = err?.message ?? String(err);
      }
      if (mergeFailure !== null) {
        try {
          await tryGit(['-C', rootDir, 'merge', '--abort'], undefined, gitOpts);
        } catch {
          // Best-effort abort; the original merge failure is surfaced below.
        }
        throw new BusError('TASK_CONFLICT', {
          space: spaceId,
          name,
          reason: 'merge_failed',
          message: mergeFailure,
        });
      }

      const landedHead = (await assertGit(
        ['-C', rootDir, 'rev-parse', 'HEAD'],
        undefined,
        gitOpts,
      )).trim();

      let verifyExitCode = null;
      let verifyOutput = null;
      if (verify) {
        const verifyResult = await execVerify(verify[0], verify.slice(1), {
          cwd: rootDir,
          timeoutMs: verifyTimeoutMs,
        });
        verifyExitCode = verifyResult.exitCode;
        verifyOutput = verifyResult.output;
        if (!verifyResult.ok) {
          await assertGit(
            ['-C', rootDir, 'reset', '--hard', previousHead],
            undefined,
            gitOpts,
          );
          return {
            landed: false,
            verified: false,
            rolledBack: true,
            previousHead,
            attemptedBranch: branch,
            verifyExitCode,
            verifyOutput,
          };
        }
      }

      return {
        landed: true,
        commitSha: landedHead,
        previousHead,
        branch,
        changedFiles: Array.isArray(detailed.changedFiles) ? detailed.changedFiles : [],
        diffStat: typeof detailed.diffStat === 'string' ? detailed.diffStat : '',
        verified: verify ? true : null,
        verifyOutput: verify ? verifyOutput : null,
      };
    });
  }

  return { prepare, inspect, inspectDetailed, cleanup, land };
}
