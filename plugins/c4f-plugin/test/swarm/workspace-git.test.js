import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, access } from 'node:fs/promises';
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
