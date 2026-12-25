import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { readJsonResult, writeJsonAtomicResult } from '../../shared/index.js';

export const DEFAULT_FETCH_TIMEOUT_MS = 4_000;
export const DEFAULT_LOCAL_TIMEOUT_MS = 1_500;
export const DEFAULT_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_REUSE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const UPSTREAM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const STATE_VERSION = 1;
export const STATE_FILE = 'c4f-update-check-state.json';
export const LEGACY_STATE_FILE = 'c4f-update-state.json';

const DEFAULT_BRANCH = 'master';

function expandHome(path) {
  if (typeof path !== 'string' || path.length === 0) return path;
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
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
  const rawBase = process.env.XDG_CACHE_HOME
    || (process.platform === 'win32' ? process.env.LOCALAPPDATA : undefined)
    || join(homedir(), '.cache');
  const base = expandHome(rawBase);
  return join(base, 'opencode', STATE_FILE);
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

/**
 * Run one git command with an explicit timeout and process-group kill on
 * POSIX. Local commands use the shorter local timeout; fetch uses the fetch
 * timeout. Never throws.
 */
function git(repoPath, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    let timer;
    let stdout = '';
    let stderr = '';
    const maxBuffer = 1 << 20;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      resolve(result);
    };

    const killGroup = () => {
      if (!child) return;
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
          return;
        }
      } catch {
        // Fall through to the direct child kill.
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Best effort; the child may already be gone.
      }
    };

    try {
      child = spawn('git', ['-C', repoPath, ...args], {
        env: gitEnv(),
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ ok: false, error: firstLine(error) });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < maxBuffer) stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < maxBuffer) stderr += chunk.toString();
    });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        killGroup();
        finish({ ok: false, error: `git ${args[0] ?? ''} timed out after ${timeoutMs}ms`, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
    }

    child.on('error', (error) => finish({ ok: false, error: firstLine(error) }));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 0) {
        finish({ ok: true, stdout: stdout.trim() });
        return;
      }
      const detail = firstLine(stderr) || (signal ? `killed (${signal})` : `exit ${code}`);
      finish({ ok: false, error: detail });
    });
  });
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

function reuseState(previous, base, upstream, error, { now, reuseMaxAgeMs }) {
  const reference = Number.isFinite(previous?.offlineSince)
    ? previous.offlineSince
    : (Number.isFinite(previous?.checkedAt) ? previous.checkedAt : now);
  if (Number.isFinite(reuseMaxAgeMs) && reuseMaxAgeMs > 0 && now - reference > reuseMaxAgeMs) {
    return {
      ...base,
      upstream,
      state: 'unknown',
      offline: true,
      offlineExpired: true,
      error,
      newChanges: [],
    };
  }
  return {
    ...base,
    upstream,
    state: previous.state,
    ahead: previous.ahead,
    behind: previous.behind,
    head: previous.head,
    newChanges: Array.isArray(previous.newChanges) ? previous.newChanges : [],
    offline: true,
    offlineSince: reference,
    error,
  };
}

const AGENT_CHANGELOG = /^changes\/.+\.agent\.md$/;
const upstreamCache = new Map();

/** Clear the process-local upstream resolution cache (used by tests). */
export function clearUpstreamCache() {
  upstreamCache.clear();
}

function cachedUpstream(repoPath, now, ttlMs) {
  const cached = upstreamCache.get(repoPath);
  if (!cached) return undefined;
  if (Number.isFinite(ttlMs) && ttlMs > 0 && now - cached.at >= ttlMs) {
    upstreamCache.delete(repoPath);
    return undefined;
  }
  return cached;
}

/**
 * New agent changelog files are computed against git trees: one diff between
 * HEAD and the upstream ref, no per-file filesystem stats.
 */
async function listNewChanges(repoPath, upstream, timeoutMs) {
  const diff = await git(
    repoPath,
    ['diff', '--name-status', '--diff-filter=A', `HEAD..${upstream}`, '--', 'changes'],
    timeoutMs,
  );
  if (!diff.ok || !diff.stdout) return [];
  return diff.stdout
    .split(/\r?\n/)
    .map((line) => {
      const tab = line.indexOf('\t');
      return (tab === -1 ? line : line.slice(tab + 1)).trim();
    })
    .filter((path) => AGENT_CHANGELOG.test(path))
    .sort();
}

async function readCounts(repoPath, ref, timeoutMs) {
  const counts = await git(repoPath, ['rev-list', '--left-right', '--count', `HEAD...${ref}`], timeoutMs);
  if (!counts.ok) return undefined;

  const [ahead = 0, behind = 0] = counts.stdout.split(/\s+/).map((value) => Number.parseInt(value, 10) || 0);
  return { ahead, behind };
}

async function resolveUpstream(repoPath, branch, { localTimeoutMs, now, upstreamCacheTtlMs }) {
  const cached = cachedUpstream(repoPath, now, upstreamCacheTtlMs);
  if (cached) {
    return { ok: true, upstream: cached.upstream, inferred: cached.inferred, cached: true };
  }

  // Prefer the tracked upstream; fall back to origin/<branch> for repos that
  // were bootstrapped with init + pull (which leaves no @{u}).
  const tracked = await git(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], localTimeoutMs);
  if (tracked.ok && tracked.stdout) {
    upstreamCache.set(repoPath, { upstream: tracked.stdout, inferred: false, at: now });
    return { ok: true, upstream: tracked.stdout, inferred: false };
  }

  const fallback = `origin/${branch}`;
  const verified = await git(repoPath, ['rev-parse', '--verify', '--quiet', fallback], localTimeoutMs);
  if (!verified.ok) {
    upstreamCache.delete(repoPath);
    return { ok: false, error: 'no upstream tracking' };
  }
  upstreamCache.set(repoPath, { upstream: fallback, inferred: true, at: now });
  return { ok: true, upstream: fallback, inferred: true };
}

export async function probeRepo(target, {
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  localTimeoutMs = DEFAULT_LOCAL_TIMEOUT_MS,
  previous,
  reuseMaxAgeMs = DEFAULT_REUSE_MAX_AGE_MS,
  upstreamCacheTtlMs = UPSTREAM_CACHE_TTL_MS,
  now = Date.now(),
} = {}) {
  const base = baseFor(target);

  // A worktree/submodule stores .git as a file; a normal clone stores a directory.
  const dotGit = await stat(join(base.path, '.git')).catch(() => undefined);
  if (!dotGit || (!dotGit.isDirectory() && !dotGit.isFile())) {
    return { ...base, state: 'not-installed', newChanges: [] };
  }

  const resolved = await resolveUpstream(base.path, base.branch, { localTimeoutMs, now, upstreamCacheTtlMs });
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
  if (!fetched.ok) {
    upstreamCache.delete(base.path);
    if (hasReusableState(previous, upstream)) {
      return reuseState(previous, meta, upstream, fetched.error, { now, reuseMaxAgeMs });
    }
  }

  // Offline with no previous state: still try local refs for a best-effort answer.
  const offline = fetched.ok ? undefined : true;
  const counts = await readCounts(base.path, upstream, localTimeoutMs);
  if (!counts) {
    return { ...meta, state: 'unknown', offline, error: fetched.error ?? 'cannot compare with upstream', newChanges: [] };
  }

  const state = counts.behind > 0 ? 'behind' : 'up-to-date';
  let head;
  let newChanges = [];
  if (state === 'behind') {
    const headResult = await git(base.path, ['rev-parse', '--short', 'HEAD'], localTimeoutMs);
    head = headResult.ok ? headResult.stdout : undefined;
    newChanges = await listNewChanges(base.path, upstream, localTimeoutMs);
  }
  return {
    ...meta,
    state,
    ahead: counts.ahead,
    behind: counts.behind,
    head,
    newChanges,
    offline,
    error: fetched.error,
  };
}

function failedRepo(target, previous, reason, options) {
  const base = baseFor(target);
  const error = firstLine(reason);
  if (hasReusableState(previous, previous?.upstream)) {
    return reuseState(previous, base, previous.upstream, error, options);
  }
  return { ...base, state: 'unknown', offline: true, error, newChanges: [] };
}

export async function probeAll(targets, {
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  localTimeoutMs = DEFAULT_LOCAL_TIMEOUT_MS,
  previous = [],
  reuseMaxAgeMs = DEFAULT_REUSE_MAX_AGE_MS,
  upstreamCacheTtlMs = UPSTREAM_CACHE_TTL_MS,
  now = Date.now(),
  onDiagnostic,
} = {}) {
  const previousByName = new Map(previous.map((repo) => [repo?.name, repo]));
  const settled = await Promise.allSettled(
    targets.map((target) => probeRepo(target, {
      fetchTimeoutMs,
      localTimeoutMs,
      reuseMaxAgeMs,
      upstreamCacheTtlMs,
      now,
      previous: previousByName.get(target.name),
    })),
  );

  const repos = settled.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    if (typeof onDiagnostic === 'function') {
      onDiagnostic('probe', 'probe-failed', firstLine(result.reason));
    }
    const target = targets[index];
    return failedRepo(target, previousByName.get(target.name), result.reason, { now, reuseMaxAgeMs });
  });

  return { version: STATE_VERSION, checkedAt: now, repos };
}

export function isFresh(state, ttlMs = DEFAULT_TTL_MS, now = Date.now()) {
  return Boolean(state && Number.isFinite(state.checkedAt) && now - state.checkedAt < ttlMs);
}

export function needsAction(state) {
  const repos = state?.repos ?? [];
  return repos.some((repo) => repo.state === 'behind' || repo.state === 'not-installed');
}

function validState(parsed) {
  return parsed?.version === STATE_VERSION && Array.isArray(parsed.repos);
}

/**
 * Read the state cache. The canonical file is tried first; when it is missing
 * the legacy filename in the same directory is read instead (diagnostic
 * recorded). Writes always target the canonical path supplied by the caller.
 */
export async function readState(file, { onDiagnostic } = {}) {
  const notify = typeof onDiagnostic === 'function' ? onDiagnostic : () => {};
  const canonical = await readJsonResult(file);
  if (canonical.status === 'ok') {
    if (validState(canonical.value)) return canonical.value;
    notify('state', 'state-invalid', 'state file has an unexpected version or shape');
    return undefined;
  }
  if (canonical.status === 'missing') {
    const legacyPath = join(dirname(file), LEGACY_STATE_FILE);
    if (legacyPath === file) return undefined;
    const legacy = await readJsonResult(legacyPath);
    if (legacy.status === 'ok' && validState(legacy.value)) {
      notify('state', 'legacy-state-read', `using legacy state file ${legacyPath}`);
      return legacy.value;
    }
    if (legacy.status === 'invalid') {
      notify('state', 'legacy-state-invalid', 'legacy state file is not valid JSON');
    } else if (legacy.status === 'error') {
      notify('state', 'legacy-state-error', firstLine(legacy.error));
    }
    return undefined;
  }
  if (canonical.status === 'invalid') {
    notify('state', 'state-invalid', 'state file is not valid JSON');
  } else {
    notify('state', 'state-read-failed', firstLine(canonical.error));
  }
  return undefined;
}

export async function writeState(file, state, { onDiagnostic } = {}) {
  const result = await writeJsonAtomicResult(file, state);
  if (!result.ok && typeof onDiagnostic === 'function') {
    onDiagnostic('state', 'state-write-failed', firstLine(result.error));
  }
  return result.ok;
}

export function createProbe({
  targets = defaultTargets(),
  stateFile = defaultStateFile(),
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  localTimeoutMs = DEFAULT_LOCAL_TIMEOUT_MS,
  reuseMaxAgeMs = DEFAULT_REUSE_MAX_AGE_MS,
  upstreamCacheTtlMs = UPSTREAM_CACHE_TTL_MS,
  now = Date.now,
  onDiagnostic,
} = {}) {
  let current;
  let refreshing;
  const notify = typeof onDiagnostic === 'function' ? onDiagnostic : undefined;

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const next = await probeAll(targets, {
          fetchTimeoutMs,
          localTimeoutMs,
          reuseMaxAgeMs,
          upstreamCacheTtlMs,
          now: now(),
          previous: current?.repos,
          onDiagnostic: notify,
        });
        current = next;
        await writeState(stateFile, current, { onDiagnostic: notify });
      } finally {
        refreshing = undefined;
      }
      return current;
    })();
    return refreshing;
  }

  async function load() {
    current = await readState(stateFile, { onDiagnostic: notify });
    return current;
  }

  return { get: () => current, load, refresh };
}
