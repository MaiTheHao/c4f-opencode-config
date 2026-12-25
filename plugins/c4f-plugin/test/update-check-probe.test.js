import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  clearUpstreamCache,
  defaultStateFile,
  isFresh,
  needsAction,
  probeAll,
  probeRepo,
  readState,
  writeState,
} from '../src/modules/update-check/probe.js';
import { run } from '../src/modules/update-check/index.js';

const runExec = promisify(execFile);
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

async function git(cwd, ...args) {
  const { stdout } = await runExec('git', ['-C', cwd, ...args], { env });
  return stdout.trim();
}

async function makePair(root) {
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  const clone = join(root, 'clone');
  await runExec('git', ['init', '--bare', '--quiet', origin], { env });
  await runExec('git', ['init', '--quiet', work], { env });
  await git(work, 'checkout', '-qb', 'master');
  await writeFile(join(work, 'a.txt'), 'a\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'base');
  await git(work, 'remote', 'add', 'origin', origin);
  await git(work, 'push', '-qu', 'origin', 'master');
  await runExec('git', ['clone', '--quiet', origin, clone], { env });
  return { origin, work, clone };
}

const SHIM_ENV_KEYS = [
  'PATH',
  'C4F_TEST_GIT_LOG',
  'C4F_TEST_GIT_PID_LOG',
  'C4F_TEST_GIT_REAL_GIT',
  'C4F_TEST_GIT_SLEEP_MATCH',
  'C4F_TEST_GIT_SLEEP_SECONDS',
];

async function makeGitShim(root, t) {
  const shimDir = join(root, 'fakebin');
  await mkdir(shimDir, { recursive: true });
  const real = await runExec('sh', ['-c', 'command -v git'], { env: process.env });
  const logFile = join(root, 'git.log');
  const pidFile = join(root, 'git.pid');
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> "$C4F_TEST_GIT_LOG"
if [ -n "$C4F_TEST_GIT_SLEEP_MATCH" ]; then
  case "$*" in
    *"$C4F_TEST_GIT_SLEEP_MATCH"*)
      printf '%s\\n' "$$" >> "$C4F_TEST_GIT_PID_LOG"
      sleep "$C4F_TEST_GIT_SLEEP_SECONDS"
      exit 0
      ;;
  esac
fi
exec "$C4F_TEST_GIT_REAL_GIT" "$@"
`;
  const shimPath = join(shimDir, 'git');
  await writeFile(shimPath, script);
  await chmod(shimPath, 0o755);

  const snapshot = {};
  for (const key of SHIM_ENV_KEYS) snapshot[key] = process.env[key];
  process.env.C4F_TEST_GIT_LOG = logFile;
  process.env.C4F_TEST_GIT_PID_LOG = pidFile;
  process.env.C4F_TEST_GIT_REAL_GIT = real.stdout.trim();
  process.env.C4F_TEST_GIT_SLEEP_MATCH = '';
  process.env.C4F_TEST_GIT_SLEEP_SECONDS = '10';
  process.env.PATH = `${shimDir}:${process.env.PATH ?? ''}`;
  t.after(() => {
    for (const key of SHIM_ENV_KEYS) {
      if (snapshot[key] === undefined) delete process.env[key];
      else process.env[key] = snapshot[key];
    }
  });

  return {
    logFile,
    pidFile,
    setSleepMatch(value) {
      process.env.C4F_TEST_GIT_SLEEP_MATCH = value;
    },
    async lines() {
      try {
        const text = await readFile(logFile, 'utf8');
        return text.split('\n').map((line) => line.trim()).filter(Boolean);
      } catch {
        return [];
      }
    },
    async reset() {
      await rm(logFile, { force: true });
      await rm(pidFile, { force: true });
    },
  };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

test('update-check sources have no lodash import', async () => {
  for (const file of ['index.js', 'probe.js', 'warn.js']) {
    const source = await readFile(new URL(`../src/modules/update-check/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /lodash/, `${file} must not import lodash`);
  }
});

test('probeRepo resolves @{u} and reports behind on a custom remote', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work, clone } = await makePair(root);
  await git(work, 'remote', 'rename', 'origin', 'upstream');
  await git(clone, 'remote', 'rename', 'origin', 'upstream');

  await writeFile(join(work, 'b.txt'), 'b\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'next');
  await git(work, 'push', '-q', 'upstream', 'master');

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'behind');
  assert.equal(result.behind, 1);
  assert.equal(result.ahead, 0);
  assert.equal(result.branch, 'master');
  assert.equal(result.upstream, 'upstream/master');
  assert.deepEqual(result.newChanges, []);
  assert.ok(result.head);
});

test('probeRepo reports upstream agent changelog files added between HEAD and upstream', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work, clone } = await makePair(root);

  await mkdir(join(work, 'changes'), { recursive: true });
  await writeFile(join(work, 'changes', '3.4.1.md'), '# 3.4.1 human\n');
  await writeFile(join(work, 'changes', '3.4.1.agent.md'), '# 3.4.1 agent\n');
  await writeFile(join(work, 'changes', 'foo.md'), '# foo human\n');
  await writeFile(join(work, 'changes', 'foo.agent.md'), '# foo agent\n');
  await writeFile(join(work, 'changes', 'keep.agent.md'), '# keep agent\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'changelogs');
  await git(work, 'push', '-q', 'origin', 'master');

  // Untracked local copies do not hide upstream additions: git trees decide.
  await mkdir(join(clone, 'changes'), { recursive: true });
  await writeFile(join(clone, 'changes', 'keep.agent.md'), 'local copy\n');

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'behind');
  assert.deepEqual(result.newChanges, [
    'changes/3.4.1.agent.md',
    'changes/foo.agent.md',
    'changes/keep.agent.md',
  ]);
  assert.ok(!result.newChanges.includes('changes/3.4.1.md'), 'human changelog is not listed');
  assert.ok(!result.newChanges.includes('changes/foo.md'), 'human changelog is not listed');
});

test('probeRepo compares committed HEAD changelogs instead of filesystem presence', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work, clone } = await makePair(root);

  await mkdir(join(work, 'changes'), { recursive: true });
  await writeFile(join(work, 'changes', 'keep.agent.md'), '# keep agent\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'shared changelog');
  await git(work, 'push', '-q', 'origin', 'master');
  await git(clone, 'pull', '--quiet', '--ff-only');

  await writeFile(join(work, 'changes', 'new.agent.md'), '# new agent\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'new changelog');
  await git(work, 'push', '-q', 'origin', 'master');

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'behind');
  assert.deepEqual(result.newChanges, ['changes/new.agent.md']);
});

test('probeRepo lists no newChanges when upstream has only human changelogs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work, clone } = await makePair(root);

  await mkdir(join(work, 'changes'), { recursive: true });
  await writeFile(join(work, 'changes', '3.4.1.md'), '# 3.4.1 human\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'human changelog');
  await git(work, 'push', '-q', 'origin', 'master');

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'behind');
  assert.deepEqual(result.newChanges, []);
});

test('probeRepo reports no newChanges when upstream has no changes directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'up-to-date');
  assert.deepEqual(result.newChanges, []);
});

test('probeRepo sets newChanges to [] for non-action states', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const missing = await probeRepo({
    name: 'gone',
    role: 'skills',
    path: join(root, 'nope'),
    branch: 'master',
  });
  assert.equal(missing.state, 'not-installed');
  assert.deepEqual(missing.newChanges, []);

  const plain = join(root, 'plain');
  await runExec('git', ['init', '--quiet', plain], { env });
  const unknown = await probeRepo({ name: 'plain', role: 'main', path: plain, branch: 'master' });
  assert.equal(unknown.state, 'unknown');
  assert.deepEqual(unknown.newChanges, []);
});

test('probeRepo preserves previous newChanges when fetch fails offline', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work, clone } = await makePair(root);

  await mkdir(join(work, 'changes'), { recursive: true });
  await writeFile(join(work, 'changes', '3.4.1.md'), '# 3.4.1 human\n');
  await writeFile(join(work, 'changes', '3.4.1.agent.md'), '# 3.4.1 agent\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'changelog');
  await git(work, 'push', '-q', 'origin', 'master');

  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  clearUpstreamCache();
  const previous = await probeRepo(target);
  assert.equal(previous.state, 'behind');
  assert.deepEqual(previous.newChanges, ['changes/3.4.1.agent.md']);

  await git(clone, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
  const result = await probeRepo(target, { previous });
  assert.equal(result.offline, true);
  assert.equal(result.state, 'behind');
  assert.deepEqual(result.newChanges, ['changes/3.4.1.agent.md']);
});

test('probeRepo caps offline state reuse at 24h', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  await git(clone, 'remote', 'set-url', 'origin', join(root, 'missing.git'));

  const old = {
    name: 'repo',
    state: 'behind',
    ahead: 0,
    behind: 2,
    newChanges: ['changes/old.agent.md'],
    checkedAt: Date.now() - (25 * 60 * 60 * 1000),
  };
  clearUpstreamCache();
  const expired = await probeRepo(target, { previous: old });
  assert.equal(expired.state, 'unknown');
  assert.equal(expired.offline, true);
  assert.equal(expired.offlineExpired, true);
  assert.deepEqual(expired.newChanges, []);

  const recent = { ...old, checkedAt: Date.now() - 60_000 };
  const reused = await probeRepo(target, { previous: recent });
  assert.equal(reused.state, 'behind');
  assert.equal(reused.offline, true);
  assert.equal(reused.behind, 2);
  assert.deepEqual(reused.newChanges, ['changes/old.agent.md']);
  assert.ok(Number.isFinite(reused.offlineSince));
});

test('probeRepo reports up-to-date for a clean repo without rev-parse --short HEAD', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'up-to-date');
  assert.equal(result.ahead, 0);
  assert.equal(result.behind, 0);
  assert.equal(result.upstream, 'origin/master');
  assert.equal(result.head, undefined);
});

test('probeRepo reports up-to-date when only local commits are ahead', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);
  await writeFile(join(clone, 'local.txt'), 'local\n');
  await git(clone, 'add', '-A');
  await git(clone, 'commit', '-qm', 'local');

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'up-to-date');
  assert.equal(result.ahead, 1);
  assert.equal(result.behind, 0);
});

test('probeRepo reports not-installed for a missing path', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await probeRepo({ name: 'gone', role: 'skills', path: join(root, 'nope'), branch: 'master' });
  assert.equal(result.state, 'not-installed');
  assert.equal(result.name, 'gone');
});

test('probeRepo accepts a .git file from a worktree', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work } = await makePair(root);
  const tree = join(root, 'tree');
  await git(work, 'worktree', 'add', '-q', '-b', 'wt', tree);
  await git(tree, 'branch', '--set-upstream-to=origin/master');

  clearUpstreamCache();
  const result = await probeRepo({ name: 'tree', role: 'main', path: tree, branch: 'master' });
  assert.equal(result.state, 'up-to-date');
  assert.equal(result.upstream, 'origin/master');
  assert.equal(result.path, tree);
});

test('probeRepo falls back to origin/<branch> when the branch has no upstream', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work, clone } = await makePair(root);
  await git(clone, 'branch', '--unset-upstream');

  await writeFile(join(work, 'b.txt'), 'b\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'next');
  await git(work, 'push', '-q', 'origin', 'master');

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'behind');
  assert.equal(result.behind, 1);
  assert.equal(result.upstream, 'origin/master');
  assert.equal(result.inferredUpstream, true);
});

test('probeRepo reports unknown when the branch has no upstream', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'plain');
  await runExec('git', ['init', '--quiet', repo], { env });

  clearUpstreamCache();
  const result = await probeRepo({ name: 'plain', role: 'main', path: repo, branch: 'master' });
  assert.equal(result.state, 'unknown');
  assert.match(result.error, /no upstream/);
});

test('probeRepo keeps previous state when fetch fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work, clone } = await makePair(root);
  await writeFile(join(work, 'b.txt'), 'b\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'next');
  await git(work, 'push', '-q', 'origin', 'master');

  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  clearUpstreamCache();
  const previous = await probeRepo(target);
  assert.equal(previous.state, 'behind');
  assert.equal(previous.behind, 1);

  await git(clone, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
  const result = await probeRepo(target, { previous });

  assert.equal(result.state, 'behind');
  assert.equal(result.behind, previous.behind);
  assert.equal(result.offline, true);
});

test('probeRepo falls back to local refs when offline without previous state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);
  await git(clone, 'remote', 'set-url', 'origin', join(root, 'missing.git'));

  clearUpstreamCache();
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.offline, true);
  assert.equal(result.state, 'up-to-date');
  assert.equal(result.behind, 0);
  assert.deepEqual(result.newChanges, []);
});

test('isFresh and needsAction drive the cache decision', () => {
  const state = { version: 1, checkedAt: 1_000, repos: [{ state: 'behind', behind: 2 }] };
  assert.equal(isFresh(state, 500, 1_400), true);
  assert.equal(isFresh(state, 500, 1_600), false);
  assert.equal(isFresh(undefined), false);
  assert.equal(needsAction(state), true);
  assert.equal(needsAction({ repos: [{ state: 'up-to-date' }] }), false);
  assert.equal(needsAction({ repos: [{ state: 'not-installed' }] }), true);
  assert.equal(needsAction({ repos: [{ state: 'unknown' }] }), false);
  assert.equal(needsAction(undefined), false);
});

test('state cache round-trips and rejects foreign shapes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'nested', 'state.json');
  const state = { version: 1, checkedAt: 42, repos: [{ name: 'x', state: 'behind', behind: 1 }] };

  await writeState(file, state);
  assert.deepEqual(await readState(file), state);
  assert.deepEqual(await readdir(join(root, 'nested')), ['state.json']);

  await writeFile(file, JSON.stringify({ version: 99, repos: [] }));
  assert.equal(await readState(file), undefined);

  await writeFile(file, 'not json');
  assert.equal(await readState(file), undefined);
});

test('defaultStateFile uses the canonical name and expands ~ in XDG_CACHE_HOME', () => {
  const previous = process.env.XDG_CACHE_HOME;
  try {
    process.env.XDG_CACHE_HOME = '~/c4f-cache-test';
    assert.equal(
      defaultStateFile(),
      join(homedir(), 'c4f-cache-test', 'opencode', 'c4f-update-check-state.json'),
    );
    process.env.XDG_CACHE_HOME = '/tmp/custom-xdg';
    assert.equal(
      defaultStateFile(),
      join('/tmp/custom-xdg', 'opencode', 'c4f-update-check-state.json'),
    );
  } finally {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
  }
});

test('readState prefers canonical and falls back to legacy state filename with a diagnostic', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const canonicalPath = join(root, 'c4f-update-check-state.json');
  const legacyPath = join(root, 'c4f-update-state.json');
  const state = { version: 1, checkedAt: 42, repos: [{ name: 'x', state: 'behind', behind: 1 }] };

  await writeFile(legacyPath, JSON.stringify(state));
  const diagnostics = [];
  const legacyRead = await readState(canonicalPath, {
    onDiagnostic: (phase, code, message) => diagnostics.push({ phase, code, message }),
  });
  assert.deepEqual(legacyRead, state);
  assert.ok(diagnostics.some((entry) => entry.code === 'legacy-state-read'));

  const newer = { ...state, checkedAt: 43 };
  await writeState(canonicalPath, newer);
  const diagnosticsAfterWrite = [];
  const canonicalRead = await readState(canonicalPath, {
    onDiagnostic: (phase, code, message) => diagnosticsAfterWrite.push({ phase, code, message }),
  });
  assert.deepEqual(canonicalRead, newer);
  assert.deepEqual(diagnosticsAfterWrite, []);

  await writeFile(canonicalPath, 'not json');
  const invalidDiagnostics = [];
  assert.equal(await readState(canonicalPath, {
    onDiagnostic: (phase, code) => invalidDiagnostics.push(code),
  }), undefined);
  assert.ok(invalidDiagnostics.includes('state-invalid'));
});

test('concurrent writes leave valid JSON', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const states = Array.from({ length: 8 }, (_, index) => ({
    version: 1,
    checkedAt: index,
    repos: [{ name: `repo-${index}`, state: 'up-to-date' }],
  }));

  await Promise.all(states.map((state) => writeState(file, state)));
  const result = await readState(file);

  assert.ok(result);
  assert.ok(states.some((state) => state.checkedAt === result.checkedAt));
  const files = await readdir(root);
  assert.ok(files.every((name) => !name.endsWith('.tmp')));
});

// --- git spawn count, diff-based changelog detection, timeout, cache --------

test('up-to-date cycle spawns fewer git processes, caches upstream, and skips ls-tree/head', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { origin, clone } = await makePair(root);
  const clone2 = join(root, 'clone2');
  await runExec('git', ['clone', '--quiet', origin, clone2], { env });
  const targets = [
    { name: 'one', role: 'main', path: clone, branch: 'master' },
    { name: 'two', role: 'main', path: clone2, branch: 'master' },
  ];

  clearUpstreamCache();
  const shim = await makeGitShim(root, t);

  const first = await probeAll(targets, { previous: [] });
  assert.ok(first.repos.every((repo) => repo.state === 'up-to-date'));
  const firstLines = await shim.lines();
  assert.ok(firstLines.length <= 6, `first cycle should be <= 6 spawns, got ${firstLines.length}`);
  assert.ok(firstLines.length < 8, 'reduced vs baseline 8 spawns for two up-to-date repos');
  assert.ok(!firstLines.some((line) => line.includes('ls-tree')));
  assert.ok(!firstLines.some((line) => line.includes('--short')));

  await shim.reset();
  const second = await probeAll(targets, { previous: first.repos });
  assert.ok(second.repos.every((repo) => repo.state === 'up-to-date'));
  const secondLines = await shim.lines();
  assert.ok(secondLines.length <= 4, `steady cycle should be <= 4 spawns, got ${secondLines.length}`);
  assert.ok(!secondLines.some((line) => line.includes('--abbrev-ref')), 'upstream resolution is cached');
  assert.ok(!secondLines.some((line) => line.includes('--verify')));
  assert.ok(!secondLines.some((line) => line.includes('ls-tree')));
  assert.ok(!secondLines.some((line) => line.includes('--short')), 'no rev-parse HEAD when up-to-date');
});

test('behind detection uses one git diff instead of ls-tree and per-file stat', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { work, clone } = await makePair(root);

  await mkdir(join(work, 'changes'), { recursive: true });
  for (let index = 0; index < 5; index += 1) {
    await writeFile(join(work, 'changes', `old-${index}.agent.md`), `old ${index}\n`);
  }
  await writeFile(join(work, 'changes', 'new.agent.md'), 'new\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'changelogs');
  await git(work, 'push', '-q', 'origin', 'master');

  clearUpstreamCache();
  const shim = await makeGitShim(root, t);
  const result = await probeRepo({ name: 'repo', role: 'main', path: clone, branch: 'master' });
  assert.equal(result.state, 'behind');
  assert.deepEqual(result.newChanges, [
    'changes/new.agent.md',
    'changes/old-0.agent.md',
    'changes/old-1.agent.md',
    'changes/old-2.agent.md',
    'changes/old-3.agent.md',
    'changes/old-4.agent.md',
  ]);
  const lines = await shim.lines();
  assert.ok(lines.some((line) => line.includes('diff --name-status --diff-filter=A') && line.includes('HEAD..origin/master')));
  assert.ok(!lines.some((line) => line.includes('ls-tree')), 'no ls-tree enumeration');
  assert.ok(!lines.some((line) => line.split(/\s+/).includes('stat')), 'no per-file stat command');
});

test('upstream resolution cache is skipped on repeat probes and expires after 24h', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  const start = 1_000_000;

  clearUpstreamCache();
  const shim = await makeGitShim(root, t);
  await probeRepo(target, { now: start });
  const firstLines = await shim.lines();
  assert.ok(firstLines.some((line) => line.includes('--abbrev-ref')));

  await shim.reset();
  await probeRepo(target, { now: start + 1_000 });
  const cachedLines = await shim.lines();
  assert.ok(!cachedLines.some((line) => line.includes('--abbrev-ref')), 'upstream resolution reused');
  assert.ok(cachedLines.every((line) => !line.includes('--verify')));

  await shim.reset();
  await probeRepo(target, { now: start + (25 * 60 * 60 * 1000) });
  const expiredLines = await shim.lines();
  assert.ok(expiredLines.some((line) => line.includes('--abbrev-ref')), 'expired cache re-resolves');
});

test('upstream cache is invalidated when fetch fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };

  clearUpstreamCache();
  const shim = await makeGitShim(root, t);
  await probeRepo(target);

  const missing = join(root, 'missing.git');
  const original = (await git(clone, 'remote', 'get-url', 'origin'));
  await git(clone, 'remote', 'set-url', 'origin', missing);
  await probeRepo(target);

  await git(clone, 'remote', 'set-url', 'origin', original);
  await shim.reset();
  await probeRepo(target);
  const lines = await shim.lines();
  assert.ok(lines.some((line) => line.includes('--abbrev-ref')), 'failed fetch invalidates the cached upstream');
});

test('timed-out git command kills the process group quickly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };

  clearUpstreamCache();
  const shim = await makeGitShim(root, t);
  shim.setSleepMatch('fetch');

  const started = Date.now();
  const result = await probeRepo(target, { fetchTimeoutMs: 200, localTimeoutMs: 1000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `timeout should kill quickly, elapsed ${elapsed}ms`);
  assert.equal(result.offline, true);
  assert.match(result.error, /timed out|offline|exit|killed/i);

  const pidText = await readFile(shim.pidFile, 'utf8').catch(() => '');
  const pid = Number.parseInt(pidText.trim().split(/\s+/)[0], 10);
  if (Number.isFinite(pid) && pid > 0) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, 'sleeping git process group is gone');
  }
});

test('activity gate: idle scheduler spawns zero git processes; eligible hook activity triggers refresh', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clone } = await makePair(root);
  const stateFile = join(root, 'state.json');
  const staleCheckedAt = Date.now() - 120_000;
  await writeFile(stateFile, JSON.stringify({
    version: 1,
    checkedAt: staleCheckedAt,
    repos: [{ name: 'repo', state: 'up-to-date' }],
  }));

  clearUpstreamCache();
  const shim = await makeGitShim(root, t);

  const hooks = {};
  const ctx = {
    env: {},
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return {
          dispose: async () => {
            delete hooks[name];
          },
        };
      },
    },
  };
  const check = await run(ctx, {
    stateFile,
    ttlMs: 40,
    repos: [{ name: 'repo', role: 'main', path: clone, branch: 'master' }],
    fetchTimeoutMs: 1000,
    localTimeoutMs: 1000,
  });
  t.after(() => check.dispose());
  await check.ready;

  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.deepEqual(await shim.lines(), [], 'idle timer cycles spawn no git/fetch processes');

  const promptEvent = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(promptEvent);
  await waitFor(async () => (
    check.state()?.checkedAt > staleCheckedAt
    && (await shim.lines()).some((line) => line.includes('fetch'))
  ), 3000);
  const lines = await shim.lines();
  assert.ok(lines.some((line) => line.includes('fetch')), 'eligible activity triggers a refresh cycle');
  await check.dispose();
});
