import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, chmod, access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { setup as pluginSetup } from '../../src/setup.js';
import { createDiagnostics } from '../../src/shared/diagnostics.js';
import { createSwarmPlugin } from '../../src/modules/swarm/bootstrap/plugin.js';
import { registerEventRecovery } from '../../src/modules/swarm/adapters/opencode-plugin/hooks.js';
import { registerTools } from '../../src/modules/swarm/adapters/opencode-plugin/tools.js';
import { SWARM_TOOL_NAMES } from '../../src/modules/swarm/adapters/opencode-plugin/tool-policy.js';
import { createSqliteBoardBackend } from '../../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../../src/modules/swarm/core/board-service.js';
import { canonicalBoardFile, legacyBoardFile } from '../../src/modules/swarm/adapters/storage-sqlite/database.js';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';
import * as swarmModule from '../../src/modules/swarm/index.js';
import {
  ACTOR_TYPE,
  CLEANUP_STATE,
  DELIVERY_STATE,
  MEMBER_STATE,
} from '../../src/modules/swarm/contract/constants.js';
import { BOARD_SCHEMA_VERSION, PROMPT_METADATA_VERSION } from '../../src/modules/swarm/contract/version.js';
import { LIMITS } from '../../src/modules/swarm/contract/board-schemas.js';
import { PLUGIN_ID } from '../../src/modules/swarm/bootstrap/plugin.js';

const execFileAsync = promisify(execFile);

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function initRepo(t) {
  const repo = await mkdtemp(join(tmpdir(), 'c4f-lazy-repo-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await execFileAsync('git', ['init'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  await writeFile(join(repo, 'README.md'), 'hello\n');
  await execFileAsync('git', ['add', '.'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });
  return repo;
}

function instrumentSqlite() {
  const counts = { prepare: 0, get: 0, all: 0, run: 0, exec: 0 };
  const originalPrepare = DatabaseSync.prototype.prepare;
  const originalExec = DatabaseSync.prototype.exec;
  const originalGet = StatementSync.prototype.get;
  const originalAll = StatementSync.prototype.all;
  const originalRun = StatementSync.prototype.run;
  DatabaseSync.prototype.prepare = function patchedPrepare(...args) {
    counts.prepare += 1;
    return originalPrepare.apply(this, args);
  };
  DatabaseSync.prototype.exec = function patchedExec(...args) {
    counts.exec += 1;
    return originalExec.apply(this, args);
  };
  StatementSync.prototype.get = function patchedGet(...args) {
    counts.get += 1;
    return originalGet.apply(this, args);
  };
  StatementSync.prototype.all = function patchedAll(...args) {
    counts.all += 1;
    return originalAll.apply(this, args);
  };
  StatementSync.prototype.run = function patchedRun(...args) {
    counts.run += 1;
    return originalRun.apply(this, args);
  };
  return {
    counts,
    reset() {
      for (const key of Object.keys(counts)) counts[key] = 0;
    },
    restore() {
      DatabaseSync.prototype.prepare = originalPrepare;
      DatabaseSync.prototype.exec = originalExec;
      StatementSync.prototype.get = originalGet;
      StatementSync.prototype.all = originalAll;
      StatementSync.prototype.run = originalRun;
    },
  };
}

function makePluginCtx(directory) {
  const hooks = {};
  const tools = [];
  const commands = [];
  const sent = [];
  let createdIndex = 0;
  const ctx = {
    location: { directory },
    options: {},
    permission: { assert: async () => {} },
    agent: { list: async () => ({ data: [] }) },
    model: { list: async () => ({ data: [] }) },
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose: async () => {} };
      },
      create: async () => {
        createdIndex += 1;
        return { id: `ses-peer-${createdIndex}` };
      },
      prompt: async (args) => { sent.push(args); },
      interrupt: async () => {},
    },
    tool: {
      transform: (callback) => {
        callback({ add(tool) { tools.push(tool); } });
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: (callback) => {
        callback({ add(command) { commands.push(command); } });
        return { dispose: async () => {} };
      },
    },
  };
  return { ctx, hooks, tools, commands, sent };
}

function allTools() {
  const map = {};
  for (const name of SWARM_TOOL_NAMES) map[name] = { description: 'x', input: {} };
  map.other_tool = { description: 'x', input: {} };
  map.model_insights = { description: 'x', input: {} };
  return map;
}

test('fresh non-git and git setup spawns no git, opens no SQLite, creates no swarm state', async (t) => {
  const nonGit = await mkdtemp(join(tmpdir(), 'c4f-lazy-nongit-'));
  t.after(() => rm(nonGit, { recursive: true, force: true }));
  const repo = await initRepo(t);

  const shimDir = await mkdtemp(join(tmpdir(), 'c4f-lazy-shim-'));
  t.after(() => rm(shimDir, { recursive: true, force: true }));
  const spawnLog = join(shimDir, 'spawns.log');
  const shim = join(shimDir, 'git');
  await writeFile(shim, `#!/bin/sh\necho "$@" >> "${spawnLog}"\nexit 1\n`, { mode: 0o755 });
  await chmod(shim, 0o755);
  const originalPath = process.env.PATH ?? '';
  process.env.PATH = `${shimDir}:${originalPath}`;
  t.after(() => { process.env.PATH = originalPath; });

  const sqlite = instrumentSqlite();
  t.after(() => sqlite.restore());

  for (const root of [nonGit, repo]) {
    sqlite.reset();
    const mocks = makePluginCtx(resolve(root));
    const dispose = await pluginSetup(mocks.ctx, { swarm: swarmModule });
    t.after(() => dispose());
    assert.equal(sqlite.counts.prepare, 0, 'no SQLite prepare during setup');
    assert.equal(sqlite.counts.exec, 0, 'no SQLite exec during setup');
    assert.equal(sqlite.counts.get + sqlite.counts.all + sqlite.counts.run, 0);
    assert.equal(await pathExists(join(root, 'local', 'agents', 'swarm')), false);
    assert.equal(await pathExists(join(root, 'local', 'agents', 'swarm_state')), false);
    assert.equal(await pathExists(join(root, 'local')), false);
    assert.equal(await pathExists(spawnLog), false, 'no git subprocess during setup');
  }
});

test('non-member hooks and failure events perform zero SQLite queries and no event subscription', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-lazy-hooks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mocks = makePluginCtx(root);
  let subscribeCalls = 0;
  mocks.ctx.event = {
    subscribe: async () => {
      subscribeCalls += 1;
      return null;
    },
  };
  const sqlite = instrumentSqlite();
  t.after(() => sqlite.restore());
  const dispose = await pluginSetup(mocks.ctx, { swarm: swarmModule });
  t.after(() => dispose());
  sqlite.reset();

  const events = [
    { sessionID: 'ses-ghost', system: [{ type: 'text', text: 'S' }], messages: [] },
    { sessionID: 'ses-ghost', system: [{ type: 'text', text: 'S' }], messages: [{ role: 'user', content: [] }] },
    null,
    {},
  ];
  for (const event of events) {
    await mocks.hooks.context?.(event);
    await mocks.hooks.compaction?.(event);
    await mocks.hooks['experimental.step']?.(event);
    await mocks.hooks['experimental.idle']?.(event);
  }
  assert.equal(subscribeCalls, 0, 'event recovery is not subscribed at setup');
  assert.equal(sqlite.counts.prepare, 0, 'no SQLite prepare on non-member hooks');
  assert.equal(sqlite.counts.get + sqlite.counts.all + sqlite.counts.run, 0);
  assert.equal(sqlite.counts.exec, 0);
  assert.equal(mocks.sent.length, 0);
});

test('/swarm-status never creates the database when no state exists', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-lazy-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mocks = makePluginCtx(root);
  const sqlite = instrumentSqlite();
  t.after(() => sqlite.restore());
  const dispose = await pluginSetup(mocks.ctx, { swarm: swarmModule });
  t.after(() => dispose());
  sqlite.reset();

  const status = mocks.commands.find((command) => command.name === 'swarm-status');
  const close = mocks.commands.find((command) => command.name === 'swarm-close');
  assert.ok(status && close);
  await status.execute({ sessionID: 'ses-ghost', prompt: { text: '' }, delivery: 'steer' });
  assert.equal(mocks.sent.at(-1).text, prompts.noSwarmText);
  await close.execute({ sessionID: 'ses-ghost', prompt: { text: '' }, delivery: 'steer' });
  assert.equal(mocks.sent.at(-1).text, prompts.noSwarmText);
  assert.equal(sqlite.counts.prepare + sqlite.counts.exec, 0);
  assert.equal(await pathExists(join(root, 'local', 'agents', 'swarm')), false);
  assert.equal(await pathExists(canonicalBoardFile(root)), false);
});

test('/swarm activation creates DB, adds owner to active map, and tools stay visible next context', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-lazy-activate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mocks = makePluginCtx(root);
  const dispose = await pluginSetup(mocks.ctx, { swarm: swarmModule });
  t.after(() => dispose());

  const start = mocks.commands.find((command) => command.name === 'swarm');
  await start.execute({ sessionID: 'ses-owner', prompt: { text: 'coordinate work' }, delivery: 'steer' });
  assert.equal(await pathExists(canonicalBoardFile(root)), true);
  assert.equal(mocks.sent.length, 1);
  assert.match(mocks.sent[0].text, /coordinate work/);

  const ownerEvent = { sessionID: 'ses-owner', agent: 'primary', system: [], tools: allTools(), messages: [] };
  await mocks.hooks.context(ownerEvent);
  for (const name of SWARM_TOOL_NAMES) {
    assert.equal(name in ownerEvent.tools, true, `active owner keeps ${name}`);
  }
  assert.equal('other_tool' in ownerEvent.tools, true);

  const ghostEvent = { sessionID: 'ses-ghost', agent: 'primary', system: [], tools: allTools(), messages: [] };
  await mocks.hooks.context(ghostEvent);
  for (const name of SWARM_TOOL_NAMES) {
    assert.equal(name in ghostEvent.tools, false, `non-member loses ${name}`);
  }
  assert.equal('other_tool' in ghostEvent.tools, true);
});

test('closed-space session is negative-cached and performs zero SQL after first check', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-lazy-closed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backend = createSqliteBoardBackend({ root });
  t.after(() => backend.close());
  const wakeEngine = createWakeEngine({ backend });
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime: {
      async createPeerSession() { return { sessionID: 'ses-x', workspacePath: root }; },
      async briefPeer() {},
      async wakeMember() {},
      async sendPrompt() {},
      async interruptTurn() {},
      async resolveModel() { return undefined; },
      async switchModel() {},
      async listModels() { return []; },
      async listPrimaryAgents() { return []; },
      peekPrimaryAgents() { return []; },
      async resolveAgentId(id) { return id; },
    },
    workspaceManager: {
      async prepare() { return { mode: 'inherit', path: root, branch: null, rootDir: root }; },
      async inspect() { return { dirty: false, unmerged: false, head: null }; },
      async cleanup() { return { removed: false }; },
    },
    rateLimiter: { check() { return true; } },
    rootDir: root,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  const space = started.space.id;
  // Populate the sessions cache, then close the space directly at storage level
  // (simulating another process closing it while this cache still holds it).
  assert.ok(wakeEngine.resolveSession('ses-owner'));
  backend.spaces.close(space, { closedAt: Date.now() });

  let resolveSessionReloads = 0;
  const originalResolveSession = backend.resolveSession.bind(backend);
  backend.resolveSession = (sessionID) => {
    resolveSessionReloads += 1;
    return originalResolveSession(sessionID);
  };
  const sqlite = instrumentSqlite();
  t.after(() => sqlite.restore());
  sqlite.reset();
  assert.equal(wakeEngine.resolveSession('ses-owner'), null);
  assert.equal(resolveSessionReloads, 0, 'closed cached entry must not reload session via SQL');
  sqlite.reset();
  for (let i = 0; i < 10; i += 1) {
    assert.equal(wakeEngine.resolveSession('ses-owner'), null);
  }
  assert.equal(sqlite.counts.prepare, 0, 'negative cache avoids SQL');
  assert.equal(sqlite.counts.get + sqlite.counts.all + sqlite.counts.run, 0);
  assert.equal(resolveSessionReloads, 0);
});

test('event recovery wait timer is unref-ed and cleared on dispose', async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let captured = null;
  let timerCreatedResolve;
  const timerCreated = new Promise((resolveTimer) => { timerCreatedResolve = resolveTimer; });
  globalThis.setTimeout = (fn, ms) => {
    const fakeTimer = {
      fn,
      ms,
      cleared: false,
      unrefed: false,
      unref() { this.unrefed = true; },
    };
    captured = fakeTimer;
    timerCreatedResolve(fakeTimer);
    return fakeTimer;
  };
  globalThis.clearTimeout = (timer) => {
    if (timer && typeof timer === 'object' && 'cleared' in timer) {
      timer.cleared = true;
      return;
    }
    originalClearTimeout(timer);
  };
  try {
    const ctx = {
      event: {
        subscribe: async () => { throw new Error('subscribe failed'); },
      },
    };
    const cleanup = registerEventRecovery(ctx, {
      boardService: { async markSessionStopped() {} },
    });
    const timer = await timerCreated;
    assert.equal(timer.ms, 50);
    assert.equal(timer.unrefed, true, 'recovery wait timer must be unref-ed');
    await cleanup();
    assert.equal(timer.cleared, true, 'dispose clears pending recovery timer');
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test('existing board database is rehydrated on activation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-lazy-rehydrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Seed an existing v4 database in the canonical location.
  const seededBackend = createSqliteBoardBackend({ root });
  seededBackend.spaces.create('sw-existing');
  seededBackend.channels('sw-existing').ensureMain();
  seededBackend.roster('sw-existing').put({
    name: 'coordinator',
    sessionID: 'ses-old',
    state: MEMBER_STATE.WORKING,
    addedBy: null,
    wakeMode: 'mentions',
  });
  seededBackend.channels('sw-existing').subscribe('main', 'coordinator', 0, { home: true });
  seededBackend.close();
  assert.equal(await pathExists(canonicalBoardFile(root)), true);
  assert.equal(await pathExists(legacyBoardFile(root)), false);

  const mocks = makePluginCtx(root);
  const dispose = await pluginSetup(mocks.ctx, { swarm: swarmModule });
  t.after(() => dispose());

  const status = mocks.commands.find((command) => command.name === 'swarm-status');
  await status.execute({ sessionID: 'ses-old', prompt: { text: '' }, delivery: 'steer' });
  assert.ok(mocks.sent.length >= 1);
  assert.match(mocks.sent.at(-1).text, /Swarm status/);
  assert.match(mocks.sent.at(-1).text, /sw-existing/);

  // The rehydrated owner session is active for the next context request.
  const event = { sessionID: 'ses-old', agent: 'primary', system: [], tools: allTools(), messages: [] };
  await mocks.hooks.context(event);
  for (const name of SWARM_TOOL_NAMES) {
    assert.equal(name in event.tools, true, `rehydrated owner keeps ${name}`);
  }
});

test('existing board database auto-rehydrates on setup without /swarm-status', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-lazy-auto-rehydrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const seededBackend = createSqliteBoardBackend({ root });
  seededBackend.spaces.create('sw-auto');
  seededBackend.channels('sw-auto').ensureMain();
  seededBackend.roster('sw-auto').put({
    name: 'coordinator',
    sessionID: 'ses-auto-old',
    state: MEMBER_STATE.WORKING,
    addedBy: null,
    wakeMode: 'mentions',
  });
  seededBackend.channels('sw-auto').subscribe('main', 'coordinator', 0, { home: true });
  seededBackend.close();

  const mocks = makePluginCtx(root);
  const cleanup = await pluginSetup(mocks.ctx, { swarm: swarmModule });
  t.after(() => cleanup());

  // No /swarm-status call: the first context request waits for background
  // hydration, then keeps the four tools visible for the existing member.
  const event = { sessionID: 'ses-auto-old', agent: 'primary', system: [], tools: allTools(), messages: [] };
  await mocks.hooks.context(event);
  for (const name of SWARM_TOOL_NAMES) {
    assert.equal(name in event.tools, true, `auto-rehydrated member keeps ${name}`);
  }
  assert.equal(mocks.sent.length, 0, 'rehydration does not send prompts');
});

test('/swarm-status finds board state from a linked worktree outside the main repo', async (t) => {
  const repo = await initRepo(t);
  const wtRoot = await mkdtemp(join(tmpdir(), 'c4f-lazy-worktree-parent-'));
  t.after(() => rm(wtRoot, { recursive: true, force: true }));
  const worktree = join(wtRoot, 'linked');
  await execFileAsync('git', ['worktree', 'add', '-b', 'wt-link', worktree], { cwd: repo });

  const seededBackend = createSqliteBoardBackend({ root: repo });
  seededBackend.spaces.create('sw-linked');
  seededBackend.channels('sw-linked').ensureMain();
  seededBackend.roster('sw-linked').put({
    name: 'coordinator',
    sessionID: 'ses-linked',
    state: MEMBER_STATE.WORKING,
    addedBy: null,
    wakeMode: 'mentions',
  });
  seededBackend.channels('sw-linked').subscribe('main', 'coordinator', 0, { home: true });
  seededBackend.close();

  const mocks = makePluginCtx(worktree);
  const cleanup = await pluginSetup(mocks.ctx, { swarm: swarmModule });
  t.after(() => cleanup());
  const status = mocks.commands.find((command) => command.name === 'swarm-status');
  await status.execute({ sessionID: 'ses-linked', prompt: { text: '' }, delivery: 'steer' });
  assert.ok(mocks.sent.length >= 1);
  assert.match(mocks.sent.at(-1).text, /Swarm status/);
  assert.match(mocks.sent.at(-1).text, /sw-linked/);
});

test('plugin setup diagnostics are recorded structurally and dispose is idempotent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-lazy-diag-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mocks = makePluginCtx(root);
  const diagnostics = createDiagnostics();
  const plugin = createSwarmPlugin({ rootDir: root, definitions: [] }, { diagnostics });
  const cleanup = await plugin.setup(mocks.ctx);
  await cleanup();
  await cleanup();
  assert.equal(cleanup.activeSessions.size, 0);
  assert.equal(diagnostics.snapshot().count, 0);
});

test('naming and contract constants are canonical', () => {
  assert.equal(PLUGIN_ID, 'swarm');
  assert.equal(BOARD_SCHEMA_VERSION, 4);
  assert.equal(PROMPT_METADATA_VERSION, 1);
  assert.equal(LIMITS.readBoardMaxBytes, 65536);
  assert.equal(LIMITS.readBoardMessageTextChars, 2000);
  assert.equal(LIMITS.sqliteBusyTimeoutMs, 1000);
  assert.deepEqual(DELIVERY_STATE, {
    PENDING: 'pending',
    IN_FLIGHT: 'in_flight',
    DELIVERED: 'delivered',
    DEAD: 'dead',
  });
  assert.equal('FAILED' in DELIVERY_STATE, false);
  assert.deepEqual(CLEANUP_STATE, {
    NONE: 'none',
    PENDING: 'pending',
    DONE: 'done',
    FAILED: 'failed',
  });
  assert.deepEqual(Object.values(ACTOR_TYPE).sort(), [
    'ci', 'owner', 'peer', 'system', 'ui', 'user',
  ]);
});

test('closing a space clears active membership and hooks stay zero-SQL for it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-lazy-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mocks = makePluginCtx(root);
  const dispose = await pluginSetup(mocks.ctx, { swarm: swarmModule });
  t.after(() => dispose());
  const start = mocks.commands.find((command) => command.name === 'swarm');
  const close = mocks.commands.find((command) => command.name === 'swarm-close');
  await start.execute({ sessionID: 'ses-owner', prompt: { text: 'go' }, delivery: 'steer' });
  await close.execute({ sessionID: 'ses-owner', prompt: { text: '' }, delivery: 'steer' });
  assert.equal(mocks.sent.at(-1).text, prompts.closeText);

  const sqlite = instrumentSqlite();
  t.after(() => sqlite.restore());
  sqlite.reset();
  for (let i = 0; i < 10; i += 1) {
    const event = {
      sessionID: 'ses-owner',
      agent: 'primary',
      system: [],
      tools: allTools(),
      messages: [{ role: 'user', content: [] }],
    };
    await mocks.hooks.context(event);
    for (const name of SWARM_TOOL_NAMES) {
      assert.equal(name in event.tools, false, `closed space member loses ${name}`);
    }
    await mocks.hooks.compaction({ sessionID: 'ses-owner', system: [] });
    await mocks.hooks['experimental.step']({ sessionID: 'ses-owner', messages: [] });
    await mocks.hooks['experimental.idle']({ sessionID: 'ses-owner' });
  }
  assert.equal(sqlite.counts.prepare, 0);
  assert.equal(sqlite.counts.exec, 0);
  assert.equal(sqlite.counts.get + sqlite.counts.all + sqlite.counts.run, 0);
});
