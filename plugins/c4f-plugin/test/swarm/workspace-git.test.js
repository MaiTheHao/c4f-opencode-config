import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, chmod, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWorkspaceManager, resolveSharedRoot } from '../../src/modules/swarm/adapters/workspace-git/workspace.js';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../../src/modules/swarm/core/board-service.js';
import { MEMBER_STATE } from '../../src/modules/swarm/contract/constants.js';

const execFileAsync = promisify(execFile);

async function git(args, cwd) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout;
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function branchExists(repoRoot, branch) {
  try {
    const out = await git(['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

async function refExists(repoRoot, ref) {
  try {
    const out = await git(['-C', repoRoot, 'rev-parse', '--verify', '--quiet', ref]);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

async function initRepo(t) {
  const repo = await mkdtemp(join(tmpdir(), 'c4f-ws-repo-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(['init'], repo);
  await git(['config', 'user.name', 'Test User'], repo);
  await git(['config', 'user.email', 'test@example.com'], repo);
  await writeFile(join(repo, 'README.md'), 'hello\n');
  await git(['add', '.'], repo);
  await git(['commit', '-m', 'init'], repo);
  return repo;
}

async function makeWorkspaceRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'c4f-ws-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('inspectMissingShareWorkspaceDoesNotThrow', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-test-1';
  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
  });
  assert.equal(prepared.mode, 'share');
  await writeFile(join(prepared.path, 'branch-change.txt'), 'ahead\n');
  await git(['add', '.'], prepared.path);
  await git(['commit', '-m', 'branch change'], prepared.path);
  await rm(prepared.path, { recursive: true, force: true });

  const info = await manager.inspect({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
    path: prepared.path,
  });
  assert.deepEqual(info, {
    dirty: false,
    unmerged: true,
    head: null,
    missing: true,
  });

  const cleaned = await manager.cleanup({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
    path: prepared.path,
  });
  assert.deepEqual(cleaned, { removed: false });
  assert.equal(await branchExists(repo, `swarm/${space}/peer1`), false);
  const afterCleanup = await manager.inspect({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
    path: prepared.path,
  });
  assert.deepEqual(afterCleanup, {
    dirty: false,
    unmerged: false,
    head: null,
    missing: true,
  });
});

test('cleanupMissingWorkspaceRemovesStaleBranch', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-test-2';

  const share = await manager.prepare({
    space,
    mode: 'share',
    name: 'sharepeer',
    rootDir: repo,
  });
  assert.equal(await branchExists(repo, `swarm/${space}/sharepeer`), true);
  await rm(share.path, { recursive: true, force: true });
  const shareCleanup = await manager.cleanup({
    space,
    mode: 'share',
    name: 'sharepeer',
    rootDir: repo,
    path: share.path,
  });
  assert.deepEqual(shareCleanup, { removed: false });
  assert.equal(await branchExists(repo, `swarm/${space}/sharepeer`), false);
});

test('prepareFailureRollsBackCreatedArtifactsOnly', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-test-3';

  // Pre-existing share path and branch must survive a failed prepare.
  const sharePath = join(workspaceRoot, space, 'keep');
  await mkdir(sharePath, { recursive: true });
  await writeFile(join(sharePath, 'marker.txt'), 'preserve\n');
  await git(['branch', `swarm/${space}/keep`, 'HEAD'], repo);
  await assert.rejects(
    () => manager.prepare({ space, mode: 'share', name: 'keep', rootDir: repo }),
    (err) => err.code === 'DELIVERY_FAILED',
  );
  assert.equal(await pathExists(join(sharePath, 'marker.txt')), true);
  assert.equal(await branchExists(repo, `swarm/${space}/keep`), true);
});

test('resolveSharedRootFindsMainCheckoutFromRepoSubdirWorktreeAndNonGit', async (t) => {
  const repo = await initRepo(t);
  assert.equal(await resolveSharedRoot(repo), resolve(repo));

  const subdir = join(repo, 'nested', 'deeper');
  await mkdir(subdir, { recursive: true });
  assert.equal(await resolveSharedRoot(subdir), resolve(repo));

  const worktree = join(await makeWorkspaceRoot(t), 'linked');
  await git(['worktree', 'add', '-b', 'linked-worktree', worktree, 'HEAD'], repo);
  assert.equal(await resolveSharedRoot(worktree), resolve(repo));

  const nonGit = await makeWorkspaceRoot(t);
  assert.equal(await resolveSharedRoot(nonGit), resolve(nonGit));
  assert.equal(await resolveSharedRoot(join(nonGit, 'missing')), resolve(join(nonGit, 'missing')));
});

test('defaultShareWorkspacePathLivesUnderRepoLocalAndRejectsBranchMode', async (t) => {
  const repo = await initRepo(t);
  const manager = createWorkspaceManager({ rootDir: repo });
  const space = 'sw-test-default';
  const name = 'sharepeer';
  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name,
    rootDir: repo,
  });
  assert.equal(prepared.mode, 'share');
  assert.equal(
    prepared.path,
    resolve(repo, 'local', 'agents', 'worktrees', space, name),
  );
  assert.equal(prepared.branch, `swarm/${space}/${name}`);
  assert.equal(await branchExists(repo, prepared.branch), true);

  await assert.rejects(
    () => manager.prepare({ space, mode: 'branch', name: 'branchpeer', rootDir: repo }),
    (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'mode',
  );
  await assert.rejects(
    () => manager.inspect({ space, mode: 'branch', name, path: prepared.path, rootDir: repo }),
    (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'mode',
  );
  await assert.rejects(
    () => manager.cleanup({ space, mode: 'branch', name, path: prepared.path, rootDir: repo }),
    (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'mode',
  );

  const cleaned = await manager.cleanup({
    space,
    mode: 'share',
    name,
    path: prepared.path,
    rootDir: repo,
  });
  assert.deepEqual(cleaned, { removed: true });
  assert.equal(await pathExists(prepared.path), false);
  assert.equal(await branchExists(repo, prepared.branch), false);
});

test('legacyTmpWorkspacePathIsAcceptedByInspectAndCleanup', async (t) => {
  const repo = await initRepo(t);
  const legacyRoot = join(tmpdir(), 'opencode-swarm');
  const space = `legacy-${process.pid}-${Date.now().toString(36)}`;
  const name = 'legacypeer';
  t.after(() => rm(join(legacyRoot, space), { recursive: true, force: true }));

  const oldManager = createWorkspaceManager({ rootDir: repo, workspaceRoot: legacyRoot });
  const prepared = await oldManager.prepare({
    space,
    mode: 'share',
    name,
    rootDir: repo,
  });
  assert.equal(prepared.path, resolve(legacyRoot, space, name));
  assert.equal(await branchExists(repo, `swarm/${space}/${name}`), true);

  const manager = createWorkspaceManager({ rootDir: repo });
  const inspected = await manager.inspect({
    space,
    mode: 'share',
    name,
    path: prepared.path,
    rootDir: repo,
  });
  assert.deepEqual(inspected, {
    dirty: false,
    unmerged: false,
    head: (await git(['-C', prepared.path, 'rev-parse', 'HEAD'])).trim(),
  });

  const cleaned = await manager.cleanup({
    space,
    mode: 'share',
    name,
    path: prepared.path,
    rootDir: repo,
  });
  assert.deepEqual(cleaned, { removed: true });
  assert.equal(await pathExists(prepared.path), false);
  assert.equal(await branchExists(repo, `swarm/${space}/${name}`), false);

  await assert.rejects(
    () => manager.cleanup({
      space,
      mode: 'share',
      name,
      path: join(legacyRoot, space, 'other'),
      rootDir: repo,
    }),
    (err) => err.code === 'INVALID_ACTION' && err.details?.field === 'path',
  );
});

test('killMissingWorkspacePeerUnblocksClose', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const backendRoot = await mkdtemp(join(tmpdir(), 'c4f-ws-backend-'));
  t.after(() => rm(backendRoot, { recursive: true, force: true }));
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const backend = createSqliteBoardBackend({ root: backendRoot });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend });
  const runtime = {
    async createPeerSession() {
      return { sessionID: 'ses-x', workspacePath: workspaceRoot };
    },
    async briefPeer() {},
    async wakeMember() {},
    async sendPrompt() {},
    async interruptTurn() {},
    async resolveModel() {
      return undefined;
    },
    async switchModel() {},
    async listModels() {
      return [];
    },
    async listPrimaryAgents() {
      return [];
    },
    peekPrimaryAgents() {
      return [];
    },
    async resolveAgentId(id) {
      return id;
    },
  };
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager: manager,
    rateLimiter: { check() { return true; } },
    rootDir: repo,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  const space = started.space.id;
  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
  });
  await rm(prepared.path, { recursive: true, force: true });
  backend.transaction(() => {
    backend.roster(space).put({
      name: 'peer1',
      sessionID: 'ses-peer1',
      model: null,
      wakeMode: 'mentions',
      state: MEMBER_STATE.WORKING,
      waitSince: null,
      lastReadSeq: 0,
      lastNudgedSeq: 0,
      killed: false,
      addedBy: 'coordinator',
      workspace: 'share',
      workspacePath: prepared.path,
    });
    backend.channels(space).subscribe('main', 'peer1', 0, { home: true });
  });

  await assert.rejects(
    () => service.closeSpace(space, 'coordinator'),
    (err) => err.code === 'FORBIDDEN',
  );
  const killed = await service.swarm(space, 'coordinator', {
    action: 'kill',
    name: 'peer1',
  });
  assert.deepEqual(killed.killed, ['peer1']);
  assert.equal(await branchExists(repo, `swarm/${space}/peer1`), false);
  const closed = await service.closeSpace(space, 'coordinator');
  assert.equal(closed.state, 'closed');
});

test('sleeping fake git is killed on per-call timeout and fails fast', async (t) => {
  const repo = await initRepo(t);
  const shimDir = await makeWorkspaceRoot(t);
  const pidFile = join(shimDir, 'git.pid');
  const shim = join(shimDir, 'git');
  await writeFile(
    shim,
    `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 10\n`,
    { mode: 0o755 },
  );
  await chmod(shim, 0o755);
  const originalPath = process.env.PATH ?? '';
  const originalPidFile = process.env.FAKE_GIT_PID_FILE;
  process.env.PATH = `${shimDir}:${originalPath}`;
  process.env.FAKE_GIT_PID_FILE = pidFile;
  t.after(() => {
    process.env.PATH = originalPath;
    if (originalPidFile === undefined) delete process.env.FAKE_GIT_PID_FILE;
    else process.env.FAKE_GIT_PID_FILE = originalPidFile;
  });

  const startedResolve = Date.now();
  const resolved = await resolveSharedRoot(repo, { timeoutMs: 150 });
  const resolveElapsed = Date.now() - startedResolve;
  assert.equal(resolve(resolved), resolve(repo), 'timeout falls back to rootDir');
  assert.ok(resolveElapsed >= 100, `resolve timeout too early: ${resolveElapsed}ms`);
  assert.ok(resolveElapsed < 2000, `resolve timeout too slow: ${resolveElapsed}ms`);

  let pid;
  for (let i = 0; i < 20 && !pid; i += 1) {
    try {
      pid = Number((await readFile(pidFile, 'utf8')).trim());
    } catch {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  assert.ok(Number.isInteger(pid) && pid > 0, 'fake git pid recorded');
  // The process group was SIGKILLed; wait briefly for reaping.
  let alive = true;
  for (let i = 0; i < 30 && alive; i += 1) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 10));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, 'sleeping fake git process was killed');

  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot, timeoutMs: 120 });
  const startedPrepare = Date.now();
  await assert.rejects(
    () => manager.prepare({ space: 'sw-timeout', mode: 'share', name: 'peer', rootDir: repo }),
    (err) => err.code === 'DELIVERY_FAILED' && /timed out/i.test(err.message),
  );
  const prepareElapsed = Date.now() - startedPrepare;
  assert.ok(prepareElapsed < 2000, `prepare timeout too slow: ${prepareElapsed}ms`);
});

test('prepareReplacesStaleMergedBranchAndPreservesUnmergedBranch', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-test-stale';

  // Simulate a crash that left a merged branch behind with no worktree.
  await git(['branch', `swarm/${space}/stalepeer`, 'HEAD'], repo);
  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name: 'stalepeer',
    rootDir: repo,
  });
  assert.equal(prepared.mode, 'share');
  assert.equal(await pathExists(prepared.path), true);
  assert.equal(await branchExists(repo, `swarm/${space}/stalepeer`), true);

  // An unmerged branch without a worktree must never be deleted.
  const baseBranch = (await git(['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  await git(['-C', repo, 'checkout', '-b', `swarm/${space}/unmerged`], repo);
  await writeFile(join(repo, 'unmerged.txt'), 'work\n');
  await git(['-C', repo, 'add', '.'], repo);
  await git(['-C', repo, 'commit', '-m', 'unmerged work'], repo);
  const unmergedSha = (await git(['-C', repo, 'rev-parse', 'HEAD'])).trim();
  await git(['-C', repo, 'checkout', baseBranch], repo);

  await assert.rejects(
    () => manager.prepare({ space, mode: 'share', name: 'unmerged', rootDir: repo }),
    (err) => err.code === 'DELIVERY_FAILED',
  );
  assert.equal(await branchExists(repo, `swarm/${space}/unmerged`), true);
  assert.equal(
    (await git(['-C', repo, 'rev-parse', `swarm/${space}/unmerged`])).trim(),
    unmergedSha,
  );
});

test('inspectDetailedReportsDiffStatsAndCleanMergeability', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-test-detail';
  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
  });
  await writeFile(join(prepared.path, 'feature.txt'), 'feature\n');
  await git(['add', '.'], prepared.path);
  await git(['commit', '-m', 'feature'], prepared.path);

  const info = await manager.inspectDetailed({
    space,
    mode: 'share',
    name: 'peer1',
    path: prepared.path,
    rootDir: repo,
  });
  assert.equal(info.dirty, false);
  assert.equal(info.unmerged, true);
  assert.equal(typeof info.head, 'string');
  assert.equal(info.aheadCount, 1);
  assert.deepEqual(info.changedFiles, ['feature.txt']);
  assert.match(info.diffStat, /feature\.txt/);
  assert.equal(info.mergeable, true);
  assert.deepEqual(info.conflictFiles, []);
});

test('inspectDetailedDetectsMergeConflicts', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-test-conflict';
  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
  });
  await writeFile(join(prepared.path, 'README.md'), 'peer change\n');
  await git(['add', '.'], prepared.path);
  await git(['commit', '-m', 'peer edit'], prepared.path);

  await writeFile(join(repo, 'README.md'), 'main change\n');
  await git(['add', '.'], repo);
  await git(['commit', '-m', 'main edit'], repo);

  const info = await manager.inspectDetailed({
    space,
    mode: 'share',
    name: 'peer1',
    path: prepared.path,
    rootDir: repo,
  });
  assert.equal(info.aheadCount, 1);
  assert.deepEqual(info.changedFiles, ['README.md']);
  assert.match(info.diffStat, /README\.md/);
  assert.equal(info.mergeable, false);
  assert.deepEqual(info.conflictFiles, ['README.md']);
  assert.equal(info.dirty, false);
  assert.equal(info.unmerged, true);
});

test('crashSafeKillReleasesOwnedTasksAndSurvivesCleanupErrors', async (t) => {
  const repo = await initRepo(t);
  const backendRoot = await mkdtemp(join(tmpdir(), 'c4f-ws-kill-'));
  t.after(() => rm(backendRoot, { recursive: true, force: true }));
  const backend = createSqliteBoardBackend({ root: backendRoot });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend });
  const runtime = {
    async createPeerSession() {
      return { sessionID: 'ses-x', workspacePath: repo };
    },
    async briefPeer() {},
    async wakeMember() {},
    async sendPrompt() {},
    async interruptTurn() {},
    async resolveModel() {
      return undefined;
    },
    async switchModel() {},
    async listModels() {
      return [];
    },
    async listPrimaryAgents() {
      return [];
    },
    peekPrimaryAgents() {
      return [];
    },
    async resolveAgentId(id) {
      return id;
    },
  };
  const workspaceManager = {
    async prepare(input) {
      return {
        mode: 'share',
        path: join(backendRoot, 'ws', input.name),
        branch: `swarm/${input.space}/${input.name}`,
        rootDir: repo,
      };
    },
    async inspect() {
      return { dirty: false, unmerged: false, head: null };
    },
    async cleanup() {
      throw new Error('cleanup boom');
    },
  };
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager,
    rateLimiter: { check() { return true; } },
    rootDir: repo,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  const space = started.space.id;
  backend.transaction(() => {
    backend.roster(space).put({
      name: 'peer1',
      sessionID: 'ses-peer1',
      model: null,
      wakeMode: 'mentions',
      state: MEMBER_STATE.WORKING,
      waitSince: null,
      lastReadSeq: 0,
      lastNudgedSeq: 0,
      killed: false,
      addedBy: 'coordinator',
      workspace: 'share',
      workspacePath: join(backendRoot, 'ws', 'peer1'),
    });
    backend.channels(space).subscribe('main', 'peer1', 0, { home: true });
  });
  const taskStore = backend.tasks(space);
  const task = taskStore.create({ title: 'owned work' });
  taskStore.claim(task.id, { member: 'peer1' });
  const deliveryStore = backend.deliveries(space);
  const delivery = deliveryStore.enqueue({ seq: 1, memberId: 'peer1' });

  const result = await service.swarm(space, 'coordinator', {
    action: 'kill',
    name: 'peer1',
  });
  assert.deepEqual(result.killed, ['peer1']);
  assert.deepEqual(result.releasedTasks, [task.id]);
  assert.equal(Array.isArray(result.cleanupWarnings), true);
  assert.equal(result.cleanupWarnings.length, 1);
  assert.match(result.cleanupWarnings[0].message, /cleanup boom/);
  assert.equal(backend.roster(space).get('peer1').killed, true);
  assert.equal(backend.roster(space).get('peer1').state, MEMBER_STATE.KILLED);
  const killedMember = backend.roster(space).get('peer1');
  assert.equal(killedMember.cleanupState, 'failed');
  assert.match(killedMember.cleanupError, /cleanup boom/);
  const cleanupPending = backend.roster(space).listCleanupPending();
  assert.deepEqual(cleanupPending.map((member) => member.name), ['peer1']);
  const released = taskStore.get(task.id);
  assert.equal(released.status, 'ready');
  assert.equal(released.owner, null);
  assert.equal(deliveryStore.get(delivery.id).state, 'dead');
});

test('prepareRemovesOrphanEmptyWorkspaceDirBeforeWorktreeAdd', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-test-orphan';
  const orphan = join(workspaceRoot, space, 'peer1');
  await mkdir(orphan, { recursive: true });

  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
  });
  assert.equal(prepared.mode, 'share');
  assert.equal(prepared.path, orphan);
  assert.equal(await pathExists(prepared.path), true);
  assert.equal(await branchExists(repo, `swarm/${space}/peer1`), true);

  const cleaned = await manager.cleanup({
    space,
    mode: 'share',
    name: 'peer1',
    path: prepared.path,
    rootDir: repo,
  });
  assert.deepEqual(cleaned, { removed: true });
});

test('handleKillRecordsCleanupDoneOnSuccessfulCleanup', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const backendRoot = await mkdtemp(join(tmpdir(), 'c4f-ws-kill-done-'));
  t.after(() => rm(backendRoot, { recursive: true, force: true }));
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const backend = createSqliteBoardBackend({ root: backendRoot });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend });
  const runtime = {
    async createPeerSession() {
      return { sessionID: 'ses-x', workspacePath: workspaceRoot };
    },
    async briefPeer() {},
    async wakeMember() {},
    async sendPrompt() {},
    async interruptTurn() {},
    async resolveModel() {
      return undefined;
    },
    async switchModel() {},
    async listModels() {
      return [];
    },
    async listPrimaryAgents() {
      return [];
    },
    peekPrimaryAgents() {
      return [];
    },
    async resolveAgentId(id) {
      return id;
    },
  };
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: runtime,
    workspaceManager: manager,
    rateLimiter: { check() { return true; } },
    rootDir: repo,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  const space = started.space.id;
  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
  });
  backend.transaction(() => {
    backend.roster(space).put({
      name: 'peer1',
      sessionID: 'ses-peer1',
      model: null,
      wakeMode: 'mentions',
      state: MEMBER_STATE.WORKING,
      waitSince: null,
      lastReadSeq: 0,
      lastNudgedSeq: 0,
      killed: false,
      addedBy: 'coordinator',
      workspace: 'share',
      workspacePath: prepared.path,
    });
    const channels = backend.channels(space);
    channels.subscribe('main', 'peer1', 0, { home: true });
    channels.advanceRead('peer1', 'main', 1, 1000);
  });

  const killed = await service.swarm(space, 'coordinator', {
    action: 'kill',
    name: 'peer1',
  });
  assert.deepEqual(killed.killed, ['peer1']);
  const member = backend.roster(space).get('peer1');
  assert.equal(member.cleanupState, 'done');
  assert.equal(member.cleanupError, null);
  assert.deepEqual(backend.roster(space).listCleanupPending(), []);
  assert.deepEqual(backend.channels(space).getReads('peer1'), {});
});
