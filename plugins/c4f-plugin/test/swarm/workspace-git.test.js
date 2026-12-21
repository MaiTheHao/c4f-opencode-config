import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWorkspaceManager } from '../../src/modules/swarm/adapters/workspace-git/workspace.js';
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

test('cleanupMissingWorkspaceRemovesStaleBranchAndRef', async (t) => {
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

  const branch = await manager.prepare({
    space,
    mode: 'branch',
    name: 'branchpeer',
    rootDir: repo,
  });
  const rootRef = `refs/swarm/${space}/branchpeer`;
  await git(['update-ref', rootRef, 'HEAD'], repo);
  assert.equal(await refExists(repo, rootRef), true);
  await rm(branch.path, { recursive: true, force: true });
  const branchCleanup = await manager.cleanup({
    space,
    mode: 'branch',
    name: 'branchpeer',
    rootDir: repo,
    path: branch.path,
  });
  assert.deepEqual(branchCleanup, { removed: false });
  assert.equal(await refExists(repo, rootRef), false);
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

  // Branch mode: clone succeeds then checkout -b fails because root's default
  // branch already has the target name. The new clone must be removed while
  // pre-existing branch and root ref remain.
  const name = 'partial';
  const branchName = `swarm/${space}/${name}`;
  await git(['branch', branchName, 'HEAD'], repo);
  await git(['checkout', branchName], repo);
  const rootRef = `refs/swarm/${space}/${name}`;
  await git(['update-ref', rootRef, 'HEAD'], repo);
  const clonePath = join(workspaceRoot, space, name);
  await assert.rejects(
    () => manager.prepare({ space, mode: 'branch', name, rootDir: repo }),
    (err) => err.code === 'DELIVERY_FAILED',
  );
  assert.equal(await pathExists(clonePath), false);
  assert.equal(await branchExists(repo, branchName), true);
  assert.equal(await refExists(repo, rootRef), true);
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
