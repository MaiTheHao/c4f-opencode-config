import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { BusError } from '../../contract/domain-errors.js';
import { WORKSPACE_MODE, WORKSPACE_MODES } from '../../contract/constants.js';
import { validateSpaceId, validateMemberName } from '../../contract/board-schemas.js';

const MAX_BUFFER = 10 * 1024 * 1024;
export const DEFAULT_GIT_TIMEOUT_MS = 5000;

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
    const pathPreExisted = await pathExists(workspacePath);
    const branchPreExisted = await refExists(rootDir, branchRef, gitOpts);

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

  return { prepare, inspect, cleanup };
}
