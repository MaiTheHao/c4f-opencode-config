import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BusError } from '../../contract/domain-errors.js';
import { WORKSPACE_MODE, WORKSPACE_MODES } from '../../contract/constants.js';
import { validateSpaceId, validateMemberName } from '../../contract/board-schemas.js';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 10 * 1024 * 1024;

async function tryGit(args, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
    });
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

async function assertGit(args, cwd) {
  const res = await tryGit(args, cwd);
  if (!res.ok) {
    const message = (res.stderr || res.stdout || 'git command failed').trim();
    throw new BusError('DELIVERY_FAILED', { message, args });
  }
  return res.stdout;
}

async function isGitRepo(rootDir) {
  const res = await tryGit(['-C', rootDir, 'rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

async function refExists(rootDir, ref) {
  const res = await tryGit(['-C', rootDir, 'rev-parse', '--verify', '--quiet', ref]);
  return res.ok && res.stdout.trim().length > 0;
}

async function isAncestor(rootDir, ref, target) {
  const args = ['-C', rootDir, 'merge-base', '--is-ancestor', ref, target];
  const res = await tryGit(args);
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
    opts.workspaceRoot ?? path.join(os.tmpdir(), 'opencode-swarm'),
  );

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
    if (providedPath !== undefined && providedPath !== null) {
      if (typeof providedPath !== 'string') {
        throw new BusError('INVALID_ACTION', { field: 'path' });
      }
      if (path.resolve(providedPath) !== expected) {
        throw new BusError('INVALID_ACTION', { field: 'path', path: providedPath });
      }
    }
    return expected;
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
    if (!(await isGitRepo(rootDir))) {
      return { mode: WORKSPACE_MODE.INHERIT, path: rootDir, branch: null, rootDir };
    }

    const branch = resolveBranch(spaceId, name, undefined);
    await ensureDirectory(path.dirname(workspacePath));

    const branchRef = `refs/heads/${branch}`;
    const rootRef = `refs/swarm/${spaceId}/${name}`;
    const pathPreExisted = await pathExists(workspacePath);
    const branchPreExisted = await refExists(rootDir, branchRef);
    const rootRefPreExisted = await refExists(rootDir, rootRef);

    async function rollbackPrepare() {
      try {
        if (mode === WORKSPACE_MODE.SHARE) {
          if (!pathPreExisted && await pathExists(workspacePath)) {
            try {
              await assertGit(['-C', rootDir, 'worktree', 'remove', '--force', workspacePath]);
            } catch {
              try {
                await removeDirectory(workspacePath);
              } catch {
                // best effort rollback
              }
            }
          }
          if (await isGitRepo(rootDir)) {
            try {
              await assertGit(['-C', rootDir, 'worktree', 'prune']);
            } catch {
              // best effort rollback
            }
            if (!branchPreExisted && await refExists(rootDir, branchRef)) {
              try {
                await assertGit(['-C', rootDir, 'update-ref', '-d', branchRef]);
              } catch {
                // best effort rollback
              }
            }
          }
          return;
        }
        if (!pathPreExisted && await pathExists(workspacePath)) {
          try {
            await removeDirectory(workspacePath);
          } catch {
            // best effort rollback
          }
        }
        if (!rootRefPreExisted
          && await isGitRepo(rootDir)
          && await refExists(rootDir, rootRef)) {
          try {
            await assertGit(['-C', rootDir, 'update-ref', '-d', rootRef]);
          } catch {
            // best effort rollback
          }
        }
      } catch {
        // Best effort rollback must never hide the original prepare failure.
      }
    }

    try {
      if (mode === WORKSPACE_MODE.SHARE) {
        await assertGit(
          ['-C', rootDir, 'worktree', 'add', '-b', branch, workspacePath, 'HEAD'],
        );
      } else {
        await assertGit(['clone', rootDir, workspacePath]);
        await assertGit(['-C', workspacePath, 'checkout', '-b', branch]);
      }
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
      const ref = mode === WORKSPACE_MODE.SHARE
        ? branch
        : `refs/swarm/${spaceId}/${name}`;
      if (await refExists(rootDir, ref)) {
        const merged = await isAncestor(rootDir, ref, 'HEAD');
        unmerged = !merged;
      }
      return { dirty: false, unmerged, head: null, missing: true };
    }

    const statusOut = await assertGit(['-C', workspacePath, 'status', '--porcelain']);
    const dirty = statusOut.trim().length > 0;
    const head = (await assertGit(['-C', workspacePath, 'rev-parse', 'HEAD'])).trim();

    const ref = mode === WORKSPACE_MODE.SHARE ? branch : head;
    const merged = await isAncestor(rootDir, ref, 'HEAD');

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
      if (mode === WORKSPACE_MODE.SHARE) {
        if (await isGitRepo(rootDir)) {
          await assertGit(['-C', rootDir, 'worktree', 'prune']);
          if (await refExists(rootDir, `refs/heads/${branch}`)) {
            await assertGit(['-C', rootDir, 'branch', '-D', branch]);
          }
        }
        return { removed: false };
      }
      if (await isGitRepo(rootDir)) {
        const ref = `refs/swarm/${spaceId}/${name}`;
        if (await refExists(rootDir, ref)) {
          await assertGit(['-C', rootDir, 'update-ref', '-d', ref]);
        }
      }
      return { removed: false };
    }

    if (mode === WORKSPACE_MODE.SHARE) {
      await assertGit(['-C', rootDir, 'worktree', 'remove', '--force', workspacePath]);
      await assertGit(['-C', rootDir, 'worktree', 'prune']);
      if (await refExists(rootDir, `refs/heads/${branch}`)) {
        await assertGit(['-C', rootDir, 'branch', '-D', branch]);
      }
      return { removed: true };
    }

    await removeDirectory(workspacePath);
    if (await isGitRepo(rootDir)) {
      const ref = `refs/swarm/${spaceId}/${name}`;
      if (await refExists(rootDir, ref)) {
        await assertGit(['-C', rootDir, 'update-ref', '-d', ref]);
      }
    }
    return { removed: true };
  }

  return { prepare, inspect, cleanup };
}
