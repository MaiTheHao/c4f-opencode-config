import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import _ from 'lodash';
import { readJsonFile, writeJsonAtomic } from '../../shared/index.js';

const run = promisify(execFile);

export const DEFAULT_FETCH_TIMEOUT_MS = 4_000;
export const DEFAULT_TTL_MS = 30 * 60 * 1000;
export const STATE_VERSION = 1;

const DEFAULT_BRANCH = 'master';

function expandHome(path) {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

export function defaultTargets() {
  return [
    {
      name: 'c4f-opencode-config',
      role: 'main',
      path: join(homedir(), '.config', 'opencode'),
      branch: DEFAULT_BRANCH,
    },
    {
      name: 'c4f-agent-skills',
      role: 'skills',
      path: join(homedir(), '.agents', 'skills'),
      branch: DEFAULT_BRANCH,
    },
  ];
}

export function defaultStateFile() {
  const base = process.env.XDG_CACHE_HOME || (process.platform === 'win32' ? process.env.LOCALAPPDATA : undefined) || join(homedir(), '.cache');
  return join(base, 'opencode', 'c4f-update-state.json');
}

export function labelFor(path) {
  const home = homedir();
  if (path === home) return '~';
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  const newline = text.indexOf('\n');
  return newline === -1 ? text : text.slice(0, newline);
}

function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes',
  };
}

async function git(repoPath, args, timeout) {
  try {
    const { stdout } = await run('git', ['-C', repoPath, ...args], {
      timeout,
      windowsHide: true,
      maxBuffer: 1 << 20,
      env: gitEnv(),
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (error) {
    return { ok: false, error: firstLine(error) };
  }
}

function baseFor(target) {
  const path = expandHome(target.path);
  return {
    name: target.name,
    role: target.role,
    path,
    label: labelFor(path),
    branch: target.branch || DEFAULT_BRANCH,
  };
}

function hasReusableState(previous, upstream) {
  if (previous?.state !== 'behind' && previous?.state !== 'up-to-date') return false;
  // Counts from a different upstream are not comparable after a remote change.
  return !previous.upstream || !upstream || previous.upstream === upstream;
}

function reuseState(previous, base, upstream, error) {
  return {
    ...base,
    upstream,
    state: previous.state,
    ahead: previous.ahead,
    behind: previous.behind,
    head: previous.head,
    newChanges: Array.isArray(previous.newChanges) ? previous.newChanges : [],
    offline: true,
    error,
  };
}

const AGENT_CHANGELOG = /^changes\/.+\.agent\.md$/;

async function listNewChanges(repoPath, upstream, timeout) {
  const listed = await git(repoPath, ['ls-tree', '-r', '--name-only', upstream, '--', 'changes'], timeout);
  if (!listed.ok || !listed.stdout) return [];
  const paths = listed.stdout
    .split(/\r?\n/)
    .map((path) => path.trim())
    .filter((path) => AGENT_CHANGELOG.test(path));
  const missing = await Promise.all(paths.map(async (relative) => {
    // Presence on disk is all that matters; git owns the ref comparison.
    const present = await stat(join(repoPath, relative)).then(() => true, () => false);
    return present ? undefined : relative;
  }));
  return missing.filter(Boolean).sort();
}

async function readCounts(repoPath, ref, timeout) {
  const counts = await git(repoPath, ['rev-list', '--left-right', '--count', `HEAD...${ref}`], timeout);
  if (!counts.ok) return undefined;

  const [ahead = 0, behind = 0] = counts.stdout.split(/\s+/).map((value) => Number.parseInt(value, 10) || 0);
  return { ahead, behind };
}

async function resolveUpstream(repoPath, branch, timeout) {
  // Prefer the tracked upstream; fall back to origin/<branch> for repos that
  // were bootstrapped with init + pull (which leaves no @{u}).
  const tracked = await git(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], timeout);
  if (tracked.ok) return { ok: true, upstream: tracked.stdout, inferred: false };

  const fallback = `origin/${branch}`;
  const verified = await git(repoPath, ['rev-parse', '--verify', '--quiet', fallback], timeout);
  if (!verified.ok) return { ok: false, error: 'no upstream tracking' };
  return { ok: true, upstream: fallback, inferred: true };
}

export async function probeRepo(target, { fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS, previous } = {}) {
  const base = baseFor(target);

  // A worktree/submodule stores .git as a file; a normal clone stores a directory.
  const dotGit = await stat(join(base.path, '.git')).catch(() => undefined);
  if (!dotGit || (!dotGit.isDirectory() && !dotGit.isFile())) {
    return { ...base, state: 'not-installed', newChanges: [] };
  }

  const resolved = await resolveUpstream(base.path, base.branch, fetchTimeoutMs);
  if (!resolved.ok) {
    return { ...base, state: 'unknown', error: resolved.error, newChanges: [] };
  }

  const { upstream } = resolved;
  const slash = upstream.indexOf('/');
  if (slash <= 0 || slash === upstream.length - 1) {
    return { ...base, state: 'unknown', upstream, error: 'invalid upstream', newChanges: [] };
  }

  const remote = upstream.slice(0, slash);
  const meta = resolved.inferred ? { ...base, upstream, inferredUpstream: true } : { ...base, upstream };

  const fetched = await git(base.path, ['fetch', '--quiet', '--no-tags', remote], fetchTimeoutMs);
  if (!fetched.ok && hasReusableState(previous, upstream)) {
    return reuseState(previous, meta, upstream, fetched.error);
  }

  // Offline with no previous state: still try local refs for a best-effort answer.
  const offline = fetched.ok ? undefined : true;
  const counts = await readCounts(base.path, upstream, fetchTimeoutMs);
  if (!counts) {
    return { ...meta, state: 'unknown', offline, error: fetched.error ?? 'cannot compare with upstream', newChanges: [] };
  }

  const head = await git(base.path, ['rev-parse', '--short', 'HEAD'], fetchTimeoutMs);
  const state = counts.behind > 0 ? 'behind' : 'up-to-date';
  const newChanges = state === 'behind'
    ? await listNewChanges(base.path, upstream, fetchTimeoutMs)
    : [];
  return {
    ...meta,
    state,
    ahead: counts.ahead,
    behind: counts.behind,
    head: head.ok ? head.stdout : undefined,
    newChanges,
    offline,
    error: fetched.error,
  };
}

function failedRepo(target, previous, reason) {
  const base = baseFor(target);
  const error = firstLine(reason);
  if (hasReusableState(previous, previous?.upstream)) {
    return reuseState(previous, base, previous.upstream, error);
  }
  return { ...base, state: 'unknown', offline: true, error, newChanges: [] };
}

export async function probeAll(targets, { fetchTimeoutMs, previous = [] } = {}) {
  const previousByName = _.keyBy(previous, 'name');
  const settled = await Promise.allSettled(
    targets.map((target) => probeRepo(target, { fetchTimeoutMs, previous: previousByName[target.name] })),
  );

  const repos = settled.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    const target = targets[index];
    return failedRepo(target, previousByName[target.name], result.reason);
  });

  return { version: STATE_VERSION, checkedAt: Date.now(), repos };
}

export function isFresh(state, ttlMs = DEFAULT_TTL_MS, now = Date.now()) {
  return Boolean(state && Number.isFinite(state.checkedAt) && now - state.checkedAt < ttlMs);
}

export function needsAction(state) {
  const repos = state?.repos ?? [];
  return repos.some((repo) => repo.state === 'behind' || repo.state === 'not-installed');
}

export async function readState(file) {
  const parsed = await readJsonFile(file);
  return parsed?.version === STATE_VERSION && Array.isArray(parsed.repos) ? parsed : undefined;
}

export { writeJsonAtomic as writeState };

export function createProbe({ targets = defaultTargets(), stateFile = defaultStateFile(), fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
  let current;
  let refreshing;

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        current = await probeAll(targets, { fetchTimeoutMs, previous: current?.repos });
        await writeJsonAtomic(stateFile, current);
      } finally {
        refreshing = undefined;
      }
      return current;
    })();
    return refreshing;
  }

  async function load() {
    current = await readState(stateFile);
    return current;
  }

  return { get: () => current, load, refresh };
}
