import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join, resolve, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import {
  deriveProjectSpaceId,
  deriveSpaceId,
  ensureProjectSpace,
  ensureCoordinatorSpace,
} from '../../src/modules/swarm/core/spaces.js';
import {
  createWorkspaceManager,
  validateVerifyCommand,
  ALLOWED_VERIFY_BINARIES,
} from '../../src/modules/swarm/adapters/workspace-git/workspace.js';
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

async function initRepo(t) {
  const repo = await mkdtemp(join(tmpdir(), 'c4f-land-repo-'));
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
  const root = await mkdtemp(join(tmpdir(), 'c4f-land-ws-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function createFakeRuntime() {
  return {
    async createPeerSession(input) {
      return {
        sessionID: `ses-${input.name}-peer`,
        workspacePath: input.workspacePath ?? `/tmp/ws/${input.name}`,
      };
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
}

function createFakeWorkspaceManager() {
  return {
    async prepare(input) {
      return {
        mode: input.mode,
        path: `/tmp/ws/${input.name}`,
        branch: input.mode === 'inherit' ? null : `swarm/${input.space}/${input.name}`,
        rootDir: input.rootDir,
      };
    },
    async inspect() {
      return { dirty: false, unmerged: false, head: null };
    },
    async inspectDetailed() {
      return {
        dirty: false,
        unmerged: false,
        head: null,
        aheadCount: 0,
        changedFiles: [],
        diffStat: '',
        mergeable: true,
        conflictFiles: [],
      };
    },
    async cleanup() {
      return { removed: true };
    },
    async land() {
      return {
        landed: true,
        commitSha: '0'.repeat(40),
        previousHead: '0'.repeat(40),
        branch: 'swarm/test/peer',
        changedFiles: [],
        diffStat: '',
        verified: null,
        verifyOutput: null,
      };
    },
  };
}

test('deriveProjectSpaceIdAndEnsureProjectSpacePersistAcrossSessionsAndListSpaces', async (t) => {
  const backendRoot = await mkdtemp(join(tmpdir(), 'c4f-prj-backend-'));
  t.after(() => rm(backendRoot, { recursive: true, force: true }));
  const projectRoot = await mkdtemp(join(tmpdir(), 'c4f-prj-root-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  let nowValue = 1000;
  const clock = () => {
    nowValue += 1;
    return nowValue;
  };
  const backend = createSqliteBoardBackend({ root: backendRoot, clock });
  t.after(() => backend.close());

  const expected = `prj-${createHash('sha256').update(resolve(projectRoot)).digest('hex').slice(0, 16)}`;
  const spaceId = deriveProjectSpaceId(projectRoot);
  assert.equal(spaceId, expected);
  assert.match(spaceId, /^prj-[a-f0-9]{16}$/);
  assert.equal(deriveProjectSpaceId(`${projectRoot}${path.sep}.`), expected);
  const otherRoot = await mkdtemp(join(tmpdir(), 'c4f-prj-other-'));
  t.after(() => rm(otherRoot, { recursive: true, force: true }));
  assert.notEqual(deriveProjectSpaceId(otherRoot), expected);

  const first = ensureProjectSpace(backend, { rootDir: projectRoot, sessionID: 'ses-a', clock });
  assert.equal(first.created, true);
  assert.equal(first.space.id, expected);
  assert.equal(first.space.title, basename(resolve(projectRoot)));
  assert.equal(first.member.name, 'coordinator');
  assert.equal(first.member.addedBy, null);
  assert.equal(first.member.workspace, 'inherit');
  assert.equal(first.member.workspacePath, resolve(projectRoot));
  assert.equal(first.member.sessionID, 'ses-a');
  assert.equal(backend.channels(expected).homeChannel('coordinator'), 'main');

  const second = ensureProjectSpace(backend, { rootDir: projectRoot, sessionID: 'ses-b', clock });
  assert.equal(second.created, false);
  assert.equal(second.space.id, expected);
  assert.equal(second.member.name, 'coordinator');
  assert.equal(second.member.sessionID, 'ses-b');
  assert.equal(backend.resolveSession('ses-b')?.space, expected);
  assert.equal(backend.resolveSession('ses-a'), null);
  assert.equal(backend.channels(expected).homeChannel('coordinator'), 'main');

  // Default session scope stays backward compatible.
  const sessionSpace = ensureCoordinatorSpace(backend, {
    sessionID: 'ses-plain',
    rootDir: projectRoot,
    clock,
  });
  assert.equal(sessionSpace.space.id, deriveSpaceId('ses-plain'));
  assert.equal(sessionSpace.space.id.startsWith('sw-'), true);

  // Explicit project scope delegates to the persistent project space.
  const projectScope = ensureCoordinatorSpace(backend, {
    scope: 'project',
    rootDir: projectRoot,
    sessionID: 'ses-c',
    clock,
  });
  assert.equal(projectScope.space.id, expected);
  assert.equal(projectScope.member.sessionID, 'ses-c');
  assert.equal(backend.resolveSession('ses-c')?.space, expected);

  const wakeEngine = createWakeEngine({ backend, clock });
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: createFakeRuntime(),
    workspaceManager: createFakeWorkspaceManager(),
    rateLimiter: { check() { return true; } },
    clock,
    rootDir: projectRoot,
  });
  const viaService = await service.ensureProjectSpace({
    rootDir: projectRoot,
    sessionID: 'ses-d',
  });
  assert.equal(viaService.space.id, expected);
  assert.equal(viaService.member.sessionID, 'ses-d');

  const owner = backend.roster(expected).get('coordinator');
  await service.swarm(expected, owner, {
    action: 'task',
    task_op: 'create',
    task: { title: 'persistent task' },
  });
  const spaces = await service.listSpaces();
  const entry = spaces.find((item) => item.id === expected);
  assert.ok(entry);
  assert.equal(entry.title, basename(resolve(projectRoot)));
  assert.equal(entry.state, 'open');
  assert.equal(typeof entry.createdAt, 'number');
  assert.equal(entry.closedAt, null);
  assert.equal(entry.livePeers, 0);
  assert.equal(entry.taskSummary.total, 1);
  assert.equal(entry.taskSummary.ready, 1);
  assert.ok(spaces.some((item) => item.id === deriveSpaceId('ses-plain')));

  const inspected = await service.inspectWorkspace(expected, 'coordinator', 'coordinator');
  assert.equal(inspected.space, expected);
  assert.equal(inspected.targets[0].name, 'coordinator');
  const snapshot = await service.getStatusSnapshot(expected);
  assert.equal(snapshot.space.id, expected);
  assert.equal(snapshot.space.title, basename(resolve(projectRoot)));
  assert.ok(Array.isArray(snapshot.members));

  // A closed persistent project space fails closed.
  backend.spaces.close(expected, { closedAt: clock() });
  assert.throws(
    () => ensureProjectSpace(backend, { rootDir: projectRoot, sessionID: 'ses-e', clock }),
    (err) => err.code === 'SPACE_CLOSED',
  );
});

test('workspaceLandMergesShareBranchIntoRootCleanly', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-land-happy';
  const prepared = await manager.prepare({
    space,
    mode: 'share',
    name: 'peer1',
    rootDir: repo,
  });
  const initialHead = (await git(['-C', repo, 'rev-parse', 'HEAD'])).trim();
  await writeFile(join(prepared.path, 'feature.txt'), 'hello land\n');
  await git(['add', '.'], prepared.path);
  await git(['commit', '-m', 'feature'], prepared.path);

  const result = await manager.land({
    space,
    name: 'peer1',
    branch: prepared.branch,
    rootDir: repo,
  });
  assert.equal(result.landed, true);
  assert.equal(result.branch, `swarm/${space}/peer1`);
  assert.equal(result.verified, null);
  assert.equal(result.verifyOutput, null);
  assert.equal(result.previousHead, initialHead);
  assert.deepEqual(result.changedFiles, ['feature.txt']);
  assert.match(result.diffStat, /feature\.txt/);
  assert.equal(result.commitSha, (await git(['-C', repo, 'rev-parse', 'HEAD'])).trim());
  assert.equal(await readFile(join(repo, 'feature.txt'), 'utf8'), 'hello land\n');
  assert.equal((await git(['-C', repo, 'status', '--porcelain'])).trim(), '');
});

test('workspaceLandFailsClosedOnStaleBaseDirtyRootAndMergeConflicts', async (t) => {
  const space = 'sw-land-fail';

  // Dirty root working tree is refused before any merge.
  {
    const repo = await initRepo(t);
    const workspaceRoot = await makeWorkspaceRoot(t);
    const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
    const prepared = await manager.prepare({
      space,
      mode: 'share',
      name: 'peer1',
      rootDir: repo,
    });
    const headBefore = (await git(['-C', repo, 'rev-parse', 'HEAD'])).trim();
    await writeFile(join(prepared.path, 'dirty-check.txt'), 'x\n');
    await git(['add', '.'], prepared.path);
    await git(['commit', '-m', 'peer'], prepared.path);
    await writeFile(join(repo, 'untracked.txt'), 'dirty\n');
    await assert.rejects(
      () => manager.land({ space, name: 'peer1', rootDir: repo }),
      (err) => err.code === 'WORKSPACE_DIRTY'
        && err.details?.reason === 'root_dirty'
        && /Root workspace has uncommitted changes/.test(err.details?.message ?? ''),
    );
    assert.equal((await git(['-C', repo, 'rev-parse', 'HEAD'])).trim(), headBefore);
    assert.equal(await pathExists(join(repo, 'dirty-check.txt')), false);
    await rm(join(repo, 'untracked.txt'), { force: true });
  }

  // CAS: stale baseHead fails closed without changing root.
  {
    const repo = await initRepo(t);
    const workspaceRoot = await makeWorkspaceRoot(t);
    const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
    const prepared = await manager.prepare({
      space,
      mode: 'share',
      name: 'peer1',
      rootDir: repo,
    });
    await writeFile(join(prepared.path, 'cas.txt'), 'x\n');
    await git(['add', '.'], prepared.path);
    await git(['commit', '-m', 'peer'], prepared.path);
    const headBefore = (await git(['-C', repo, 'rev-parse', 'HEAD'])).trim();
    const wrongHead = '0'.repeat(40);
    await assert.rejects(
      () => manager.land({ space, name: 'peer1', rootDir: repo, baseHead: wrongHead }),
      (err) => err.code === 'TASK_CONFLICT'
        && err.details?.reason === 'stale_base_head'
        && err.details?.expected === wrongHead
        && err.details?.actual === headBefore,
    );
    assert.equal((await git(['-C', repo, 'rev-parse', 'HEAD'])).trim(), headBefore);
    assert.equal(await pathExists(join(repo, 'cas.txt')), false);
    assert.equal((await git(['-C', repo, 'status', '--porcelain'])).trim(), '');
  }

  // Merge conflict is detected before merging and leaves root intact.
  {
    const repo = await initRepo(t);
    const workspaceRoot = await makeWorkspaceRoot(t);
    const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
    const prepared = await manager.prepare({
      space,
      mode: 'share',
      name: 'peer1',
      rootDir: repo,
    });
    await writeFile(join(prepared.path, 'README.md'), 'peer edit\n');
    await git(['add', '.'], prepared.path);
    await git(['commit', '-m', 'peer edit'], prepared.path);
    await writeFile(join(repo, 'README.md'), 'root edit\n');
    await git(['add', '.'], repo);
    await git(['commit', '-m', 'root edit'], repo);
    const headBefore = (await git(['-C', repo, 'rev-parse', 'HEAD'])).trim();
    await assert.rejects(
      () => manager.land({ space, name: 'peer1', rootDir: repo }),
      (err) => err.code === 'TASK_CONFLICT'
        && err.details?.reason === 'merge_conflict'
        && Array.isArray(err.details?.conflictFiles)
        && err.details.conflictFiles.includes('README.md'),
    );
    assert.equal((await git(['-C', repo, 'rev-parse', 'HEAD'])).trim(), headBefore);
    assert.equal((await git(['-C', repo, 'status', '--porcelain'])).trim(), '');
    assert.equal(await readFile(join(repo, 'README.md'), 'utf8'), 'root edit\n');
  }
});

test('workspaceLandVerifyGateAllowsSafeBinariesAndRollsBackOnFailure', async (t) => {
  const space = 'sw-land-verify';

  // Allowlisted passing verify command.
  {
    const repo = await initRepo(t);
    const workspaceRoot = await makeWorkspaceRoot(t);
    const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
    const prepared = await manager.prepare({
      space,
      mode: 'share',
      name: 'peer1',
      rootDir: repo,
    });
    await writeFile(join(prepared.path, 'verified.txt'), 'ok\n');
    await git(['add', '.'], prepared.path);
    await git(['commit', '-m', 'verified'], prepared.path);
    const passed = await manager.land({
      space,
      name: 'peer1',
      rootDir: repo,
      verifyCommand: ['node', '-e', 'process.exit(0)'],
    });
    assert.equal(passed.landed, true);
    assert.equal(passed.verified, true);
    assert.equal(typeof passed.verifyOutput, 'string');
    assert.equal(await pathExists(join(repo, 'verified.txt')), true);
  }

  // Failing verify command rolls the root back to previousHead.
  {
    const repo = await initRepo(t);
    const workspaceRoot = await makeWorkspaceRoot(t);
    const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
    const prepared = await manager.prepare({
      space,
      mode: 'share',
      name: 'peer2',
      rootDir: repo,
    });
    const previousHead = (await git(['-C', repo, 'rev-parse', 'HEAD'])).trim();
    await writeFile(join(prepared.path, 'rollback.txt'), 'bad\n');
    await git(['add', '.'], prepared.path);
    await git(['commit', '-m', 'rollback'], prepared.path);
    const failed = await manager.land({
      space,
      name: 'peer2',
      rootDir: repo,
      verifyCommand: ['node', '-e', 'process.exit(1)'],
    });
    assert.equal(failed.landed, false);
    assert.equal(failed.verified, false);
    assert.equal(failed.rolledBack, true);
    assert.equal(failed.previousHead, previousHead);
    assert.equal(failed.attemptedBranch, `swarm/${space}/peer2`);
    assert.equal(failed.verifyExitCode, 1);
    assert.equal(typeof failed.verifyOutput, 'string');
    assert.equal((await git(['-C', repo, 'rev-parse', 'HEAD'])).trim(), previousHead);
    assert.equal(await pathExists(join(repo, 'rollback.txt')), false);
    assert.equal((await git(['-C', repo, 'status', '--porcelain'])).trim(), '');
  }

  // Disallowed binaries, raw shell strings, traversal, and bad args are rejected.
  {
    const repo = await initRepo(t);
    const workspaceRoot = await makeWorkspaceRoot(t);
    const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
    await manager.prepare({ space, mode: 'share', name: 'peer3', rootDir: repo });
    const invalidCommands = [
      ['sh', '-c', 'echo pwn'],
      'node -e "process.exit(0)"',
      ['bash', '-lc', 'true'],
      ['../node', '-v'],
      [],
      ['node', 1],
      ['node', 'ok\0'],
    ];
    for (const verifyCommand of invalidCommands) {
      await assert.rejects(
        () => manager.land({ space, name: 'peer3', rootDir: repo, verifyCommand }),
        (err) => err.code === 'INVALID_ACTION'
          && err.details?.field === 'verifyCommand'
          && typeof err.details?.message === 'string'
          && err.details.message.length > 0,
      );
    }
    assert.equal(validateVerifyCommand(undefined), null);
    assert.equal(validateVerifyCommand(null), null);
    assert.deepEqual(validateVerifyCommand(['node', '-v']), ['node', '-v']);
    assert.equal(ALLOWED_VERIFY_BINARIES.has('node'), true);
    assert.equal(ALLOWED_VERIFY_BINARIES.has('sh'), false);
  }
});

test('workspaceLandSerializesConcurrentLandingsPerRootDir', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const manager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const space = 'sw-land-race';
  const p1 = await manager.prepare({ space, mode: 'share', name: 'peer1', rootDir: repo });
  const p2 = await manager.prepare({ space, mode: 'share', name: 'peer2', rootDir: repo });
  await writeFile(join(p1.path, 'one.txt'), 'one\n');
  await git(['add', '.'], p1.path);
  await git(['commit', '-m', 'one'], p1.path);
  await writeFile(join(p2.path, 'two.txt'), 'two\n');
  await git(['add', '.'], p2.path);
  await git(['commit', '-m', 'two'], p2.path);

  const [r1, r2] = await Promise.all([
    manager.land({ space, name: 'peer1', rootDir: repo }),
    manager.land({ space, name: 'peer2', rootDir: repo }),
  ]);
  assert.equal(r1.landed, true);
  assert.equal(r2.landed, true);
  assert.equal(await pathExists(join(repo, 'one.txt')), true);
  assert.equal(await pathExists(join(repo, 'two.txt')), true);
  assert.equal((await git(['-C', repo, 'status', '--porcelain'])).trim(), '');
  assert.equal(
    r1.previousHead === r2.commitSha || r2.previousHead === r1.commitSha,
    true,
    'one landing must start from the other landed head',
  );
});

test('boardServiceTaskLandOwnerCommitsToRootCompletesTaskAutoUnblocksAndDeniesPeers', async (t) => {
  const repo = await initRepo(t);
  const workspaceRoot = await makeWorkspaceRoot(t);
  const backendRoot = await mkdtemp(join(tmpdir(), 'c4f-land-backend-'));
  t.after(() => rm(backendRoot, { recursive: true, force: true }));
  let nowValue = 1000;
  const clock = () => {
    nowValue += 1;
    return nowValue;
  };
  const backend = createSqliteBoardBackend({ root: backendRoot, clock });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend, clock });
  const workspaceManager = createWorkspaceManager({ rootDir: repo, workspaceRoot });
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: createFakeRuntime(),
    workspaceManager,
    rateLimiter: { check() { return true; } },
    clock,
    rootDir: repo,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  const space = started.space.id;
  const prepared = await workspaceManager.prepare({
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
      state: MEMBER_STATE.WAITING,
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

  const created = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Implement feature' },
  });
  const taskId = created.task.id;
  const downstream = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'create',
    task: { title: 'Downstream', depends_on: [taskId] },
  });
  assert.equal(downstream.task.status, 'pending');
  const claimed = await service.swarm(space, 'peer1', {
    action: 'task',
    task_op: 'claim',
    task: { id: taskId },
  });
  assert.equal(claimed.task.owner, 'peer1');
  await writeFile(join(prepared.path, 'landed.txt'), 'landed via board\n');
  await git(['add', '.'], prepared.path);
  await git(['commit', '-m', 'peer work'], prepared.path);
  const review = await service.swarm(space, 'peer1', {
    action: 'task',
    task_op: 'complete',
    task: { id: taskId, status: 'review', branch: prepared.branch },
  });
  assert.equal(review.task.status, 'review');

  await assert.rejects(
    () => service.swarm(space, 'peer1', {
      action: 'task',
      task_op: 'land',
      task: { id: taskId },
    }),
    (err) => err.code === 'OWNERSHIP_DENIED' && err.details?.reason === 'owner_only',
  );

  // Untrusted LLM-supplied verify commands are ignored.
  const landed = await service.swarm(space, 'coordinator', {
    action: 'task',
    task_op: 'land',
    task: {
      id: taskId,
      verify_command: ['sh', '-c', 'echo pwn'],
      verifyCommand: ['sh', '-c', 'echo pwn'],
    },
  });
  assert.equal(landed.landed, true);
  assert.equal(landed.verified, null);
  assert.equal(typeof landed.commitSha, 'string');
  assert.match(landed.commitSha, /^[0-9a-f]{40}$/);
  assert.equal(landed.task.status, 'completed');
  assert.equal(landed.task.commitSha, landed.commitSha);
  assert.deepEqual(landed.changedFiles, ['landed.txt']);
  assert.equal(landed.task.result.landed, true);
  assert.equal(landed.task.result.commitSha, landed.commitSha);
  assert.equal(landed.unblocked.length, 1);
  assert.equal(landed.unblocked[0].id, downstream.task.id);
  assert.equal(landed.unblocked[0].status, 'ready');
  assert.equal(backend.tasks(space).get(downstream.task.id).status, 'ready');
  assert.equal(await pathExists(join(repo, 'landed.txt')), true);
  assert.equal((await git(['-C', repo, 'status', '--porcelain'])).trim(), '');
  const pendingRows = backend.deliveries(space).listByState('pending');
  assert.equal(
    pendingRows.some((row) => row.deliveryKey === `task:${downstream.task.id}:ready`),
    true,
  );
});
