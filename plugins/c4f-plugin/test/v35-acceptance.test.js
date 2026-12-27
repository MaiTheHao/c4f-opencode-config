import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync, StatementSync } from 'node:sqlite';

import { setup } from '../src/setup.js';
import { registry } from '../src/modules/registry.js';
import { LEAF_AGENT_IDS } from '../src/shared/agents.js';
import { createDiagnostics } from '../src/shared/diagnostics.js';
import { createContextPipeline } from '../src/shared/context-pipeline.js';
import { resolveInstallRoot } from '../src/shared/paths.js';
import { isEnabled } from '../src/shared/options.js';

import * as decisionModule from '../src/modules/decision/index.js';
import * as codeRetrievalModule from '../src/modules/code-retrieval/index.js';
import { normalizeOptions as normalizeCodeRetrievalOptions } from '../src/modules/code-retrieval/config.js';
import * as updateCheckModule from '../src/modules/update-check/index.js';
import { readState, writeState } from '../src/modules/update-check/probe.js';
import * as modelInsightsModule from '../src/modules/model-insights/index.js';
import { createContextStore } from '../src/modules/model-insights/context/store.js';
import {
  createModelContextContributor,
  MODEL_CONTEXT_SLOT,
} from '../src/modules/model-insights/context/contributor.js';
import { createSnapshotStore } from '../src/modules/model-insights/runtime/snapshot-store.js';
import { registerModelInsightsTool } from '../src/modules/model-insights/tools/model-insights/index.js';
import * as swarmModule from '../src/modules/swarm/index.js';

import { createSqliteBoardBackend } from '../src/modules/swarm/adapters/storage-sqlite/backend.js';
import { createWakeEngine } from '../src/modules/swarm/core/wake-engine.js';
import { createBoardService } from '../src/modules/swarm/core/board-service.js';

const execFileAsync = promisify(execFile);
const INDEXER = fileURLToPath(new URL('../src/modules/code-retrieval/scripts/index.py', import.meta.url));
const INSTALL_ROOT = resolveInstallRoot(import.meta.url);

const configFile = (recommendations = [
  { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
]) => ({ schemaVersion: 2, recommendations });

function behindState(now = Date.now()) {
  return {
    version: 1,
    checkedAt: now,
    repos: [
      { name: 'c4f-opencode-config', label: '~/.config/opencode', branch: 'master', state: 'behind', ahead: 0, behind: 3 },
      { name: 'c4f-agent-skills', label: '~/.agents/skills', branch: 'master', state: 'up-to-date', ahead: 0, behind: 0 },
    ],
  };
}

function instrumentSqlite() {
  const counts = { prepare: 0, exec: 0, get: 0, all: 0, run: 0 };
  const original = {
    prepare: DatabaseSync.prototype.prepare,
    exec: DatabaseSync.prototype.exec,
    get: StatementSync.prototype.get,
    all: StatementSync.prototype.all,
    run: StatementSync.prototype.run,
  };
  DatabaseSync.prototype.prepare = function patchedPrepare(...args) {
    counts.prepare += 1;
    return original.prepare.apply(this, args);
  };
  DatabaseSync.prototype.exec = function patchedExec(...args) {
    counts.exec += 1;
    return original.exec.apply(this, args);
  };
  StatementSync.prototype.get = function patchedGet(...args) {
    counts.get += 1;
    return original.get.apply(this, args);
  };
  StatementSync.prototype.all = function patchedAll(...args) {
    counts.all += 1;
    return original.all.apply(this, args);
  };
  StatementSync.prototype.run = function patchedRun(...args) {
    counts.run += 1;
    return original.run.apply(this, args);
  };
  return {
    counts,
    reset() {
      for (const key of Object.keys(counts)) counts[key] = 0;
    },
    restore() {
      DatabaseSync.prototype.prepare = original.prepare;
      DatabaseSync.prototype.exec = original.exec;
      StatementSync.prototype.get = original.get;
      StatementSync.prototype.all = original.all;
      StatementSync.prototype.run = original.run;
    },
  };
}

function makePluginCtx(directory) {
  const hooks = {};
  const tools = [];
  const commands = [];
  const ctx = {
    location: { directory },
    options: {},
    env: {},
    permission: { assert: async () => {} },
    model: { list: async () => ({ data: [] }) },
    session: {
      hook: async (name, callback) => {
        if (!hooks[name]) hooks[name] = [];
        hooks[name].push(callback);
        return { dispose: async () => {} };
      },
      prompt: async () => {},
      interrupt: async () => {},
      create: async () => ({ id: 'ses-peer' }),
    },
    tool: {
      transform: async (callback) => {
        callback({ add(tool) { tools.push(tool); } });
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async (callback) => {
        callback({ add(command) { commands.push(command); } });
        return { dispose: async () => {} };
      },
    },
  };
  return { ctx, hooks, tools, commands };
}

async function makeEntryApi() {
  const entries = new Map();
  const calls = { list: 0, put: 0, remove: 0 };
  const bucket = (sessionID) => {
    if (!entries.has(sessionID)) entries.set(sessionID, new Map());
    return entries.get(sessionID);
  };
  return {
    calls,
    entries,
    api: {
      async list({ sessionID }) {
        calls.list += 1;
        return [...bucket(sessionID).entries()].map(([key, value]) => ({ key, value }));
      },
      async put({ sessionID, key, value }) {
        calls.put += 1;
        bucket(sessionID).set(key, value);
      },
      async remove({ sessionID, key }) {
        calls.remove += 1;
        bucket(sessionID).delete(key);
      },
    },
  };
}

// AC1: zero non-swarm/startup tax on fresh non-git and git repositories.
test('AC1: fresh non-git and git setup spawns no git, opens no SQLite, creates no swarm state', async (t) => {
  const nonGit = await mkdtemp(join(tmpdir(), 'c4f-ac1-nongit-'));
  t.after(() => rm(nonGit, { recursive: true, force: true }));
  const gitRepo = await mkdtemp(join(tmpdir(), 'c4f-ac1-git-'));
  t.after(() => rm(gitRepo, { recursive: true, force: true }));
  await execFileAsync('git', ['init', '-q'], { cwd: gitRepo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo });
  await writeFile(join(gitRepo, 'README.md'), 'hello\n');
  await execFileAsync('git', ['add', '.'], { cwd: gitRepo });
  await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: gitRepo });

  const shimDir = await mkdtemp(join(tmpdir(), 'c4f-ac1-shim-'));
  t.after(() => rm(shimDir, { recursive: true, force: true }));
  const spawnLog = join(shimDir, 'spawns.log');
  const shim = join(shimDir, 'git');
  await writeFile(shim, `#!/bin/sh\necho "$@" >> "${spawnLog}"\nexit 1\n`);
  await chmod(shim, 0o755);
  const originalPath = process.env.PATH ?? '';
  process.env.PATH = `${shimDir}:${originalPath}`;
  t.after(() => { process.env.PATH = originalPath; });

  const sqlite = instrumentSqlite();
  t.after(() => sqlite.restore());

  for (const root of [nonGit, gitRepo]) {
    sqlite.reset();
    const { ctx } = makePluginCtx(resolve(root));
    const dispose = await setup(ctx, {
      options: {
        decision: { enabled: false },
        codeRetrieval: { enabled: false },
        updateCheck: { enabled: false },
        modelInsights: { enabled: false },
        swarm: {},
      },
    });
    try {
      assert.equal(sqlite.counts.prepare, 0, 'no SQLite prepare during setup');
      assert.equal(sqlite.counts.exec, 0, 'no SQLite exec during setup');
      assert.equal(sqlite.counts.get + sqlite.counts.all + sqlite.counts.run, 0);
      assert.equal(await fileExists(spawnLog), false, 'no git subprocess during setup');
      assert.equal(existsSync(join(root, 'local')), false, 'no local/ or swarm directories created');
    } finally {
      await dispose();
    }
  }
});

async function fileExists(path) {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

// AC2: leaf agents receive no recommendations block, no model_insights schema,
// no swarm tools for non-members, no update-check advisory; orchestrator keeps
// model_insights and code_retrieval.
test('AC2: 9 leaf agents receive no recommendations, no model_insights schema, no update advisory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-ac2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseConfig = join(dir, 'model_insights.json');
  await writeFile(baseConfig, JSON.stringify(configFile()));
  const statePath = join(dir, 'c4f-update-check-state.json');
  await writeFile(statePath, JSON.stringify(behindState()));

  const { ctx, hooks, tools } = makePluginCtx(dir);
  const entries = await makeEntryApi();
  const sessions = new Map();
  ctx.session.get = async ({ sessionID }) => sessions.get(sessionID) ?? {};
  ctx.session.instructions = { entry: entries.api };
  ctx.model.list = async () => ({ data: [] });

  const diagnostics = createDiagnostics();
  const pipeline = createContextPipeline(ctx, { diagnostics });
  pipeline.register();
  const deps = {
    diagnostics,
    context: pipeline,
    installRoot: INSTALL_ROOT,
    onCleanup: (resource) => resource,
  };

  const handles = [];
  handles.push(await modelInsightsModule.run(ctx, { configFile: baseConfig }, deps));
  await handles[0].ready;
  handles.push(await updateCheckModule.run(ctx, {
    stateFile: statePath,
    ttlMs: 3_600_000,
    repos: [{ name: 'c4f-opencode-config', role: 'main', path: join(dir, 'missing'), branch: 'master' }],
  }, deps));
  await handles[1].ready;
  handles.push(await swarmModule.run(ctx, { rootDir: dir, sharedRoot: dir }, deps));

  try {
    const leafIds = [...LEAF_AGENT_IDS];
    assert.equal(leafIds.length, 9);
    const allToolNames = ['model_insights', 'code_retrieval', 'swarm', 'post_message', 'read_board', 'swarm_wait'];
    const makeTools = () => Object.fromEntries(allToolNames.map((name) => [name, { description: 'x', input: {} }]));

    for (const leaf of leafIds) {
      const sessionID = `leaf-${leaf.replaceAll('/', '-')}`;
      sessions.set(sessionID, { parentID: 'ses-parent', agent: leaf });

      const event = { sessionID, agent: leaf, system: [], tools: makeTools() };
      for (const callback of hooks.context ?? []) await callback(event);
      assert.deepEqual(event.system, [], `${leaf} must not receive a system block`);
      assert.deepEqual(Object.keys(event.tools), ['code_retrieval'], `${leaf} keeps only code_retrieval`);

      const promptEvent = { sessionID, prompt: { text: 'hello' } };
      for (const callback of hooks.prompt ?? []) await callback(promptEvent);
      assert.equal(promptEvent.prompt.text, 'hello', `${leaf} prompt must not be edited`);
      assert.doesNotMatch(promptEvent.prompt.text, /<c4f-update-check>/);

      const stepEvent = { sessionID, first: true, messages: [] };
      for (const callback of hooks['experimental.step'] ?? []) await callback(stepEvent);
      assert.equal(stepEvent.messages.length, 0, `${leaf} step must not receive an advisory`);
    }
    assert.deepEqual(entries.calls, { list: 0, put: 0, remove: 0 }, 'leaf sessions perform zero entry operations');

    // Orchestrator: recommendations + model_insights stay; swarm tools are gated (non-member).
    sessions.set('ses-orchestrator', { agent: 'slaves/builder' });
    const orchestratorEvent = { sessionID: 'ses-orchestrator', agent: 'slaves/builder', system: [], tools: makeTools() };
    for (const callback of hooks.context ?? []) await callback(orchestratorEvent);
    assert.equal(orchestratorEvent.system.length, 1);
    assert.match(orchestratorEvent.system[0].text, /<model_recommendations advisory, priority order>/);
    assert.deepEqual(Object.keys(orchestratorEvent.tools).sort(), ['code_retrieval', 'model_insights']);

    const registeredNames = tools.map((tool) => tool.name).sort();
    assert.deepEqual(
      registeredNames,
      ['model_insights', 'post_message', 'read_board', 'swarm', 'swarm_wait'].sort(),
      'model-insights + swarm register tools; code-retrieval is disabled in this harness',
    );
  } finally {
    for (const handle of handles.reverse()) await handle.dispose?.();
    await pipeline.dispose();
  }
});

// AC3: consecutive turns are byte-identical with swarm + model-insights; fresh
// prompt->step handoff delivers once with no duplicate.
test('AC3: byte-identical event.system across turns and prompt->step no double advisory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-ac3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseConfig = join(dir, 'model_insights.json');
  await writeFile(baseConfig, JSON.stringify(configFile([
    { providerID: 'provider-a', id: 'model-a', triggers: ['tests'] },
    { providerID: 'provider-b', id: 'model-b', variant: 'high', triggers: ['architecture'] },
  ])));

  const hooks = {};
  const ctx = {
    session: {
      hook: async (name, callback) => {
        if (!hooks[name]) hooks[name] = [];
        hooks[name].push(callback);
        return { dispose: async () => {} };
      },
    },
  };
  const pipeline = createContextPipeline(ctx, { diagnostics: createDiagnostics() });
  pipeline.register();
  const store = createContextStore({ file: baseConfig, overrideFile: join(dir, 'missing.json') });
  await store.refreshIfChanged();
  pipeline.addContributor({
    id: 'swarm',
    slot: 20,
    onContext: (event, helpers) => {
      helpers.appendSystemPartOnce(event, { marker: '<swarm>', part: { type: 'text', text: '<swarm>stable' } });
    },
  });
  pipeline.addContributor({
    id: 'model-insights',
    slot: MODEL_CONTEXT_SLOT,
    onContext: createModelContextContributor({ contextStore: store }),
  });

  const turn1 = { sessionID: 'ses-stable', agent: 'slaves/builder', system: [] };
  const turn2 = { sessionID: 'ses-stable', agent: 'slaves/builder', system: [] };
  for (const callback of hooks.context ?? []) await callback(turn1);
  for (const callback of hooks.context ?? []) await callback(turn2);
  assert.equal(turn1.system.length, 2);
  assert.equal(turn1.system[0].text, '<swarm>stable');
  assert.match(turn1.system[1].text, /<model_recommendations advisory, priority order>/);
  assert.equal(JSON.stringify(turn1.system), JSON.stringify(turn2.system), 'consecutive turns must be byte-identical');
  await pipeline.dispose();

  // Prompt -> step fresh session handoff.
  const statePath = join(dir, 'c4f-update-check-state.json');
  await writeFile(statePath, JSON.stringify(behindState()));
  const ucHooks = {};
  const entries = await makeEntryApi();
  const ucCtx = {
    env: {},
    session: {
      hook: async (name, callback) => {
        if (!ucHooks[name]) ucHooks[name] = [];
        ucHooks[name].push(callback);
        return { dispose: async () => {} };
      },
      get: async () => ({}),
      instructions: { entry: entries.api },
    },
  };
  const handle = await updateCheckModule.run(ucCtx, {
    stateFile: statePath,
    ttlMs: 3_600_000,
    repos: [{ name: 'c4f-opencode-config', role: 'main', path: join(dir, 'missing'), branch: 'master' }],
  }, {});
  await handle.ready;
  try {
    const prompt = { sessionID: 'ses-main', prompt: { text: 'hello' } };
    for (const callback of ucHooks.prompt ?? []) await callback(prompt);
    assert.equal(entries.calls.put, 1, 'prompt writes one instruction entry');
    assert.equal(prompt.prompt.text, 'hello', 'prompt text unchanged when entry API handles delivery');

    const step1 = { sessionID: 'ses-main', first: true, messages: [] };
    for (const callback of ucHooks['experimental.step'] ?? []) await callback(step1);
    assert.equal(step1.messages.length, 0, 'step handoff consumes fallback without a second notice');
    assert.equal(entries.calls.remove, 1, 'fallback entry removed once at step handoff');
    assert.equal(entries.entries.get('ses-main').size, 0);

    const step2 = { sessionID: 'ses-main', first: true, messages: [] };
    for (const callback of ucHooks['experimental.step'] ?? []) await callback(step2);
    assert.equal(step2.messages.length, 1, 'next turn step delivers exactly one hidden advisory');
    assert.match(step2.messages[0].text, /<c4f-update-check>/);
  } finally {
    await handle.dispose();
  }
});

function runtimePayload(count) {
  const freeCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
  const data = [];
  for (let index = 0; index < count; index += 1) {
    data.push({
      id: `model-${String(index).padStart(3, '0')}`,
      providerID: `provider-${String(index % 5).padStart(2, '0')}`,
      enabled: true,
      cost: freeCost,
      variants: index % 3 === 0 ? ['high'] : [],
    });
  }
  return { data };
}

async function makeModelToolHarness(listImpl, { ttlMs = 30_000, timeoutMs = 3_000 } = {}) {
  const added = [];
  const ctx = {
    model: { list: listImpl },
    tool: {
      transform: async (callback) => {
        callback({ add(tool) { added.push(tool); } });
        return { dispose: async () => {} };
      },
    },
  };
  const snapshotStore = createSnapshotStore(ctx, { ttlMs, timeoutMs });
  const registration = await registerModelInsightsTool({
    ctx,
    snapshot: snapshotStore.get,
    refresh: snapshotStore.refresh,
  });
  return { tool: added[0], snapshotStore, registration };
}

async function makeBoard(root, limits) {
  let tick = 1000;
  const clock = () => { tick += 1; return tick; };
  const backend = createSqliteBoardBackend({ root, limits, clock });
  const wakeEngine = createWakeEngine({ backend, clock });
  const peerRuntime = {
    async createPeerSession() { return { sessionID: 'ses-peer' }; },
    async briefPeer() {},
    async wakeMember() {},
    async sendPrompt() {},
    async interruptTurn() {},
    async resolveModel() { return undefined; },
    async switchModel() {},
    async listModels() { return []; },
    async listPrimaryAgents() { return []; },
    peekPrimaryAgents() { return []; },
    async resolveAgentId(requested) { return requested; },
  };
  const workspaceManager = {
    async prepare(input) {
      return { mode: input.mode, path: `/tmp/c4f-ac4/${input.name}`, branch: null, rootDir: input.rootDir };
    },
    async inspect() { return { dirty: false, unmerged: false, head: null }; },
    async cleanup() { return { removed: true }; },
  };
  const service = createBoardService({
    backend,
    wakeEngine,
    peerRuntime,
    workspaceManager,
    rateLimiter: { check() { return true; } },
    clock,
    rootDir: root,
    limits,
  });
  const started = await service.ensureCoordinator({ sessionID: 'ses-owner' });
  return { backend, service, space: started.space.id };
}

// AC4: model_insights TTL/timeout/compact/default bytes + stale banner, and
// read_board byte caps.
test('AC4: model_insights TTL, timeout, stale rows, compact output; read_board caps', async (t) => {
  // TTL reuse (1 list for 2 calls), force refresh, compact default 20 rows.
  let listCalls = 0;
  const ttlHarness = await makeModelToolHarness(async () => {
    listCalls += 1;
    return runtimePayload(500);
  });
  const first = await ttlHarness.tool.execute({});
  assert.equal(listCalls, 1);
  const again = await ttlHarness.tool.execute({});
  assert.equal(listCalls, 1, 'second call within TTL must reuse snapshot');
  assert.equal(again.content, first.content);
  assert.ok(first.content.length > 0);
  const firstBytes = Buffer.byteLength(first.content, 'utf8');
  assert.ok(firstBytes <= 1800, `500-model default inventory should stay small, got ${firstBytes} bytes`);
  assert.match(first.content, /showing 20 of 500 model\(s\)/);
  assert.equal(first.content.split('\n').filter((line) => line.startsWith('|provider-')).length, 20);
  const forced = await ttlHarness.tool.execute({ refresh: true });
  assert.equal(listCalls, 2, 'refresh:true forces one live refresh');
  assert.ok(forced.content.includes('|provider-00/model-000|'));
  await ttlHarness.registration.dispose();

  // Compact bytes/row vs baseline padded 6-column table.
  const full = await makeModelToolHarness(async () => runtimePayload(500));
  const all = await full.tool.execute({ limit: 500 });
  const models = full.snapshotStore.get().models;
  assert.equal(models.length, 500);
  const baselineRows = models.map((model) => (
    `| ${model.id} | ${model.provider} | ${model.classification} | ${model.input} | ${model.output} | ${model.variants.length ? model.variants.join(', ') : '-'} |`
  ));
  const baselineBytes = Buffer.byteLength(['| Model | Provider | Class | Input | Output | Variants |', ...baselineRows].join('\n'), 'utf8');
  const compactBytes = Buffer.byteLength(all.content, 'utf8');
  assert.ok(
    compactBytes / 500 <= (baselineBytes / 500) * 0.75,
    `compact bytes/row ${(compactBytes / 500).toFixed(1)} must be >=25% smaller than baseline ${(baselineBytes / 500).toFixed(1)}`,
  );
  await full.registration.dispose();

  // Timeout returns bounded instead of hanging.
  const timeoutHarness = await makeModelToolHarness(
    () => new Promise(() => {}),
    { ttlMs: 30_000, timeoutMs: 40 },
  );
  const started = Date.now();
  const timedOut = await timeoutHarness.tool.execute({});
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `timeout should resolve quickly, took ${elapsed}ms`);
  assert.match(timedOut.content, /\|UNAVAILABLE\|/);
  await timeoutHarness.registration.dispose();

  // Stale failure retains last-known rows + banner.
  let modelCalls = 0;
  const staleHarness = await makeModelToolHarness(async () => {
    modelCalls += 1;
    if (modelCalls === 1) return runtimePayload(3);
    throw new Error('registry offline');
  }, { ttlMs: 30_000, timeoutMs: 200 });
  const loaded = await staleHarness.tool.execute({});
  assert.ok(loaded.content.includes('|provider-00/model-000|'));
  const stale = await staleHarness.tool.execute({ refresh: true });
  assert.ok(stale.content.includes('|provider-00/model-000|'), 'stale rows are retained');
  assert.match(stale.content, /showing last-known model data from /);
  assert.match(stale.content, /live registry refresh failed/);
  await staleHarness.registration.dispose();

  // read_board default 20x1000 and large-board cap.
  const defaultRoot = await mkdtemp(join(tmpdir(), 'c4f-ac4-board-default-'));
  t.after(() => rm(defaultRoot, { recursive: true, force: true }));
  const defaultBoard = await makeBoard(defaultRoot);
  t.after(() => defaultBoard.backend.close());
  defaultBoard.backend.transaction(() => {
    for (let i = 0; i < 20; i += 1) {
      defaultBoard.backend.log(defaultBoard.space).append({
        from: 'coordinator', text: 'x'.repeat(1000), kind: 'POST', channel: 'main',
      });
    }
  });
  const defaultRead = await defaultBoard.service.readBoard(defaultBoard.space, 'coordinator', {});
  assert.ok(defaultRead.messages.length <= 20);
  const defaultBytes = Buffer.byteLength(JSON.stringify(defaultRead), 'utf8');
  assert.ok(defaultBytes <= 24 * 1024, `default read_board should stay ~22KB, got ${defaultBytes}`);

  const largeRoot = await mkdtemp(join(tmpdir(), 'c4f-ac4-board-large-'));
  t.after(() => rm(largeRoot, { recursive: true, force: true }));
  const largeBoard = await makeBoard(largeRoot);
  t.after(() => largeBoard.backend.close());
  largeBoard.backend.transaction(() => {
    for (let i = 0; i < 200; i += 1) {
      largeBoard.backend.log(largeBoard.space).append({
        from: 'coordinator', text: 'y'.repeat(1200), kind: 'POST', channel: 'main',
      });
    }
  });
  const largeRead = await largeBoard.service.readBoard(largeBoard.space, 'coordinator', { limit: 500 });
  assert.equal(largeRead.truncated, true);
  const largeBytes = Buffer.byteLength(JSON.stringify(largeRead), 'utf8');
  assert.ok(largeBytes <= 70 * 1024, `large read_board must be capped near 64KiB, got ${largeBytes}`);
});

// AC5: registry/ids, aliases/env, LIFO idempotent dispose, timer unref/cleanup.
test('AC5: canonical registry/ids, aliases/env, LIFO idempotent dispose, timer unref cleanup', async (t) => {
  assert.deepEqual(Object.keys(registry), ['decision', 'codeRetrieval', 'updateCheck', 'modelInsights', 'contextMetrics', 'swarm']);
  assert.deepEqual(
    Object.fromEntries(Object.entries(registry).map(([key, mod]) => [key, mod.id])),
    {
      decision: 'decision',
      codeRetrieval: 'code-retrieval',
      updateCheck: 'update-check',
      modelInsights: 'model-insights',
      contextMetrics: 'context-metrics',
      swarm: 'swarm',
    },
  );

  // Legacy option aliases + LIFO dispose + idempotent cleanup.
  const seen = {};
  const disposed = [];
  const mod = (id) => ({
    id,
    run: async (_ctx, options) => {
      seen[id] = options;
      return { id, dispose: async () => disposed.push(id) };
    },
  });
  const cleanup = await setup({ options: {
    configFile: '/tmp/base.json',
    overrideFile: '/tmp/override.json',
    'update-check': { ttlMs: 123 },
    retrieval: { root: '/repo' },
  } }, {
    modelInsights: mod('model-insights'),
    updateCheck: mod('update-check'),
    codeRetrieval: mod('code-retrieval'),
  });
  assert.deepEqual(seen['model-insights'], { configFile: '/tmp/base.json', overrideFile: '/tmp/override.json' });
  assert.deepEqual(seen['update-check'], { ttlMs: 123 });
  assert.deepEqual(seen['code-retrieval'], { root: '/repo' });
  await cleanup();
  await cleanup();
  assert.deepEqual(disposed, ['code-retrieval', 'update-check', 'model-insights']);

  // Env aliases: canonical C4F_CODE_RETRIEVAL_* wins, legacy accepted, disabled values.
  assert.equal(normalizeCodeRetrievalOptions({}, {
    C4F_CODE_RETRIEVAL_TOOL: '0',
    C4F_RETRIEVAL_TOOL: '1',
  }).enabled, false);
  assert.equal(normalizeCodeRetrievalOptions({}, { C4F_RETRIEVAL_TOOL: 'off' }).enabled, false);
  assert.equal(normalizeCodeRetrievalOptions({}, { C4F_CODE_RETRIEVAL_DB: '/canonical.db', C4F_RETRIEVAL_DB: '/legacy.db' }).db, '/canonical.db');
  assert.equal(normalizeCodeRetrievalOptions({}, { C4F_RETRIEVAL_DB: '/legacy.db' }).db, '/legacy.db');
  for (const value of ['0', 'false', 'OFF', 'no']) {
    assert.equal(isEnabled({}, 'C4F_MODEL_INSIGHTS', { C4F_MODEL_INSIGHTS: value }), false);
  }
  assert.equal(isEnabled({ enabled: 'false' }, 'X', {}), false);
  assert.equal(isEnabled({ enabled: true }, 'X', { X: '1' }), true);

  // State path canonical write, legacy read fallback.
  const stateDir = await mkdtemp(join(tmpdir(), 'c4f-ac5-state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const canonicalPath = join(stateDir, 'c4f-update-check-state.json');
  const legacyPath = join(stateDir, 'c4f-update-state.json');
  const state = behindState(42);
  await writeFile(legacyPath, JSON.stringify(state));
  const diagnostics = [];
  assert.deepEqual(await readState(canonicalPath, {
    onDiagnostic: (_phase, code) => diagnostics.push(code),
  }), state);
  assert.ok(diagnostics.includes('legacy-state-read'));
  await writeState(canonicalPath, state);
  assert.equal(JSON.parse(await readFile(canonicalPath, 'utf8')).checkedAt, 42);

  // Timer unref + cleanup: update-check fresh state schedules an unref'd timer.
  const originalSetTimeout = globalThis.setTimeout;
  const capturedTimeouts = [];
  globalThis.setTimeout = function patchedSetTimeout(...args) {
    const timer = originalSetTimeout(...args);
    capturedTimeouts.push(timer);
    return timer;
  };
  let ucHandle;
  try {
    const hooks = {};
    const ctx = {
      env: {},
      session: {
        hook: async (name, callback) => {
          hooks[name] = callback;
          return { dispose: async () => {} };
        },
      },
    };
    ucHandle = await updateCheckModule.run(ctx, {
      stateFile: canonicalPath,
      ttlMs: 3_600_000,
      repos: [{ name: 'c4f-opencode-config', role: 'main', path: join(stateDir, 'missing'), branch: 'master' }],
    }, {});
    await ucHandle.ready;
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  const unrefd = capturedTimeouts.filter((timer) => typeof timer?.hasRef === 'function' && timer.hasRef() === false);
  assert.ok(unrefd.length >= 1, 'update-check refresh timer must be unref()d');
  await ucHandle.dispose();

  // Model-insights config store: no default timer; explicit refreshMs timer is unref'd and stopped.
  const baseConfig = join(stateDir, 'model.json');
  await writeFile(baseConfig, JSON.stringify(configFile()));
  const noTimer = createContextStore({ file: baseConfig, overrideFile: join(stateDir, 'missing.json') });
  assert.equal(noTimer.timerActive, false);
  await noTimer.refreshIfChanged();
  noTimer.stop();

  const originalSetInterval = globalThis.setInterval;
  const capturedIntervals = [];
  globalThis.setInterval = function patchedSetInterval(...args) {
    const timer = originalSetInterval(...args);
    capturedIntervals.push(timer);
    return timer;
  };
  let timedStore;
  try {
    timedStore = createContextStore({
      file: baseConfig,
      overrideFile: join(stateDir, 'missing.json'),
      refreshMs: 100_000,
    });
  } finally {
    globalThis.setInterval = originalSetInterval;
  }
  assert.equal(timedStore.timerActive, true);
  assert.equal(capturedIntervals.length, 1);
  assert.equal(capturedIntervals[0].hasRef(), false, 'explicit config refresh timer must be unref()d');
  timedStore.stop();
  assert.equal(timedStore.timerActive, false);
});

// AC6: smoke imports of merged modules + Python indexer command.
test('AC6: merged module smoke imports and python indexer CLI', async () => {
  const modules = [decisionModule, codeRetrievalModule, updateCheckModule, modelInsightsModule, swarmModule];
  const expectedIds = ['decision', 'code-retrieval', 'update-check', 'model-insights', 'swarm'];
  for (let i = 0; i < modules.length; i += 1) {
    assert.equal(modules[i].id, expectedIds[i]);
    assert.equal(typeof modules[i].run, 'function');
  }
  const { stdout } = await execFileAsync('python3', [INDEXER, '--help'], { encoding: 'utf8' });
  assert.match(stdout, /--root/);
  assert.match(stdout, /--rebuild/);
});
