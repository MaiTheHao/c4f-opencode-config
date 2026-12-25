#!/usr/bin/env node
/**
 * c4f-plugin v3.5 before/after benchmark harness (WP E, plan §5).
 *
 * Usage:
 *   node plugins/c4f-plugin/test/bench/v35-bench.mjs --root <repo> --mode baseline|after --out <json>
 *
 * Deterministic fixtures are created under /tmp/opencode/bench-v35 and removed
 * afterwards. The script never writes into `--root`.
 */

import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { DatabaseSync, StatementSync } from 'node:sqlite';

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = resolve(SCRIPT_DIR, '..', '..', '..', '..');
const WORK_BASE = '/tmp/opencode/bench-v35';

function parseArgs(argv) {
  const args = { root: WORKSPACE_ROOT, mode: 'after', out: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === '--root') { args.root = resolve(argv[++i]); }
    else if (value === '--mode') { args.mode = argv[++i]; }
    else if (value === '--out') { args.out = resolve(argv[++i]); }
    else if (value === '--help' || value === '-h') {
      console.log('usage: v35-bench.mjs --root <repo> --mode baseline|after [--out <json>]');
      process.exit(0);
    }
  }
  if (!['baseline', 'after'].includes(args.mode)) {
    throw new Error(`--mode must be baseline or after, got ${args.mode}`);
  }
  return args;
}

const ARGS = parseArgs(process.argv.slice(2));
const ROOT = ARGS.root;
const MODE = ARGS.mode;

function modePath(baselineRel, afterRel) {
  return join(ROOT, MODE === 'baseline' ? baselineRel : afterRel);
}

async function imp(path) {
  return import(pathToFileURL(path).href);
}

function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
  const round = (value) => Number(value.toFixed(3));
  return { n: sorted.length, median: round(median), p95: round(p95), min: round(sorted[0] ?? 0), max: round(sorted[sorted.length - 1] ?? 0) };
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
    reset() { for (const key of Object.keys(counts)) counts[key] = 0; },
    snapshot() { return { ...counts }; },
    total() { return Object.values(counts).reduce((sum, n) => sum + n, 0); },
    restore() {
      DatabaseSync.prototype.prepare = original.prepare;
      DatabaseSync.prototype.exec = original.exec;
      StatementSync.prototype.get = original.get;
      StatementSync.prototype.all = original.all;
      StatementSync.prototype.run = original.run;
    },
  };
}

async function walkFiles(dir, base = dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, base, out);
    } else if (entry.isFile()) {
      out.push(full.slice(base.length + 1));
    }
  }
  return out;
}

async function gitSpawnCount(logPath) {
  try {
    const content = await readFile(logPath, 'utf8');
    return content.trim() ? content.trim().split('\n').length : 0;
  } catch {
    return 0;
  }
}

async function resetLog(logPath) {
  await writeFile(logPath, '');
}

function makeRealGitShim(shimDir, logPath, realGit) {
  const script = `#!/bin/sh\necho "$@" >> "${logPath}"\nexec "${realGit}" "$@"\n`;
  return { script, path: join(shimDir, 'git') };
}

function makeFakeGitShim(shimDir, logPath) {
  const script = `#!/bin/sh
echo "$@" >> "${logPath}"
cmd=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-C" ]; then prev=""; continue; fi
  if [ "$a" = "-C" ]; then prev="-C"; continue; fi
  cmd="$a"
  break
done
case "$cmd" in
  fetch)
    if [ "$FAKE_GIT_SLEEP" = "fetch" ]; then sleep 5; fi
    exit 0
    ;;
  rev-parse)
    case "$*" in
      *--short*) echo "abc1234" ;;
      *) echo "origin/master" ;;
    esac
    exit 0
    ;;
  rev-list)
    if [ "$FAKE_GIT_BEHIND" = "1" ]; then printf "0\\t3\\n"; else printf "0\\t0\\n"; fi
    exit 0
    ;;
  ls-tree)
    if [ "$FAKE_GIT_BEHIND" = "1" ]; then echo "changes/3.5.0.agent.md"; fi
    exit 0
    ;;
  diff)
    if [ "$FAKE_GIT_BEHIND" = "1" ]; then printf "A\\tchanges/3.5.0.agent.md\\n"; fi
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`;
  return { script, path: join(shimDir, 'git') };
}

function makeCtx(root, { entriesApi, sessions, freshState } = {}) {
  const hooks = {};
  const tools = [];
  const commands = [];
  let subscribeCalls = 0;
  const ctx = {
    location: { directory: root },
    options: {},
    env: { XDG_CACHE_HOME: join(root, '.cache') },
    permission: { assert: async () => {} },
    agent: { list: async () => ({ data: [] }) },
    model: {
      list: async () => ({
        data: Array.from({ length: 10 }, (_, index) => ({
          id: `m-${index}`,
          providerID: 'provider-a',
          enabled: true,
          cost: [{ input: index % 2, output: index % 2, cache: { read: 0, write: 0 } }],
          variants: [],
        })),
      }),
    },
    event: {
      subscribe: async () => {
        subscribeCalls += 1;
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async (name, callback) => {
        if (!hooks[name]) hooks[name] = [];
        hooks[name].push(callback);
        return { dispose: async () => {} };
      },
      get: async ({ sessionID } = {}) => (sessions?.get(sessionID) ?? {}),
      create: async () => ({ id: 'ses-peer' }),
      prompt: async () => {},
      interrupt: async () => {},
      ...(entriesApi ? { instructions: { entry: entriesApi } } : {}),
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
  return {
    ctx, hooks, tools, commands,
    get subscribeCalls() { return subscribeCalls; },
    freshState,
  };
}

function stateFresh(root, now = Date.now()) {
  return {
    version: 1,
    checkedAt: now,
    repos: [
      { name: 'c4f-opencode-config', label: '~/.config/opencode', branch: 'master', state: 'up-to-date', ahead: 0, behind: 0 },
      { name: 'c4f-agent-skills', label: '~/.agents/skills', branch: 'master', state: 'up-to-date', ahead: 0, behind: 0 },
    ],
  };
}

function stateBehind(root, now = Date.now()) {
  return {
    version: 1,
    checkedAt: now,
    repos: [
      { name: 'c4f-opencode-config', label: '~/.config/opencode', branch: 'master', state: 'behind', ahead: 0, behind: 3 },
      { name: 'c4f-agent-skills', label: '~/.agents/skills', branch: 'master', state: 'up-to-date', ahead: 0, behind: 0 },
    ],
  };
}

function tableDataRows(content) {
  return String(content ?? '').split('\n').filter((line) => line.startsWith('|')).slice(2);
}

function toolBytes(tool) {
  if (!tool) return 0;
  return Buffer.byteLength(String(tool.description ?? ''), 'utf8')
    + Buffer.byteLength(JSON.stringify(tool.input ?? tool.inputSchema ?? {}), 'utf8');
}

// ---------------------------------------------------------------------------
// 1. Fresh setup: swarm-only and full c4f-plugin setup on non-git/git roots.
// ---------------------------------------------------------------------------
async function benchSetup(workDir, realGit, sqlite) {
  const { setup } = await imp(join(ROOT, 'plugins/c4f-plugin/src/setup.js'));
  const swarm = await imp(join(ROOT, 'plugins/c4f-plugin/src/modules/swarm/index.js'));
  const shimDir = join(workDir, 'setup-shim');
  await mkdir(shimDir, { recursive: true });
  const spawnLog = join(workDir, 'setup-git.log');
  const shim = makeRealGitShim(shimDir, spawnLog, realGit);
  await writeFile(shim.path, shim.script);
  await chmod(shim.path, 0o755);
  const originalPath = process.env.PATH ?? '';
  process.env.PATH = `${shimDir}:${originalPath}`;

  const gitRepo = await mkdtemp(join(workDir, 'git-repo-'));
  await execFileAsync('git', ['init', '-q'], { cwd: gitRepo });
  await execFileAsync('git', ['config', 'user.name', 'Bench'], { cwd: gitRepo });
  await execFileAsync('git', ['config', 'user.email', 'bench@example.com'], { cwd: gitRepo });
  await writeFile(join(gitRepo, 'README.md'), 'bench\n');
  await execFileAsync('git', ['add', '.'], { cwd: gitRepo });
  await execFileAsync('git', ['commit', '-qm', 'init'], { cwd: gitRepo });

  const freshStateFile = join(workDir, 'setup-state.json');
  await writeFile(freshStateFile, JSON.stringify(stateFresh(workDir)));

  async function oneRun(kind, modeName) {
    const ownedDir = kind === 'git' ? null : await mkdtemp(join(workDir, 'run-nongit-'));
    const dir = ownedDir ?? gitRepo;
    const beforeFiles = new Set(await walkFiles(dir));
    await resetLog(spawnLog);
    sqlite.reset();
    const mocks = makeCtx(dir);
    const t0 = performance.now();
    let dispose;
    if (modeName === 'swarm') {
      mocks.ctx.options = { swarm: { rootDir: dir } };
      dispose = await setup(mocks.ctx, { swarm });
    } else {
      mocks.ctx.options = {
        updateCheck: { stateFile: freshStateFile, ttlMs: 3_600_000, repos: [{ name: 'x', role: 'main', path: join(dir, 'missing'), branch: 'master' }] },
      };
      dispose = await setup(mocks.ctx);
    }
    const ms = performance.now() - t0;
    const afterFiles = await walkFiles(dir);
    const created = afterFiles.filter((file) => !beforeFiles.has(file));
    const spawns = await gitSpawnCount(spawnLog);
    const sql = sqlite.snapshot();
    const subscribeCalls = mocks.subscribeCalls;
    if (typeof dispose === 'function') await dispose();
    else if (typeof dispose?.dispose === 'function') await dispose.dispose();
    await rm(join(dir, 'local'), { recursive: true, force: true });
    if (ownedDir) await rm(ownedDir, { recursive: true, force: true });
    return {
      ms,
      gitSpawns: spawns,
      sqlitePrepares: sql.prepare,
      sqliteExecs: sql.exec,
      sqliteQueries: sql.get + sql.all + sql.run,
      createdFiles: created.length,
      createdSample: created.slice(0, 5),
      eventSubscribes: subscribeCalls,
    };
  }

  const result = {
    swarmOnly: {},
    fullPlugin: {},
  };
  try {
    for (const kind of ['nonGit', 'gitRepo']) {
      const kindArg = kind === 'gitRepo' ? 'git' : 'nongit';
      const swarmRuns = [];
      for (let i = 0; i < 5; i += 1) swarmRuns.push(await oneRun(kindArg, 'swarm'));
      const fullRuns = [];
      for (let i = 0; i < 5; i += 1) fullRuns.push(await oneRun(kindArg, 'full'));
      const summarize = (runs) => {
        const ms = stats(runs.map((r) => r.ms));
        return {
          timeMs: ms,
          gitSpawns: runs.map((r) => r.gitSpawns),
          sqlitePrepares: runs.map((r) => r.sqlitePrepares),
          sqliteExecs: runs.map((r) => r.sqliteExecs),
          sqliteQueries: runs.map((r) => r.sqliteQueries),
          createdFiles: runs.map((r) => r.createdFiles),
          createdSample: runs[0]?.createdSample ?? [],
          eventSubscribes: runs.map((r) => r.eventSubscribes),
        };
      };
      result.swarmOnly[kind] = summarize(swarmRuns);
      result.fullPlugin[kind] = summarize(fullRuns);
    }
  } finally {
    process.env.PATH = originalPath;
  }
  return result;
}

// ---------------------------------------------------------------------------
// 2. Non-swarm hook SQL tax: 100 calls per hook + failure events.
// ---------------------------------------------------------------------------
async function benchHookSql(workDir, sqlite) {
  const { setup } = await imp(join(ROOT, 'plugins/c4f-plugin/src/setup.js'));
  const swarm = await imp(join(ROOT, 'plugins/c4f-plugin/src/modules/swarm/index.js'));
  const dir = await mkdtemp(join(workDir, 'hooks-repo-'));
  const mocks = makeCtx(dir);
  mocks.ctx.options = { swarm: { rootDir: dir, sharedRoot: dir } };
  const dispose = await setup(mocks.ctx, { swarm });
  const hooks = mocks.hooks;
  sqlite.reset();
  const t0 = performance.now();
  const N = 100;
  for (let i = 0; i < N; i += 1) {
    await hooks.context?.[0]?.({ sessionID: `ghost-ctx-${i}`, system: [{ type: 'text', text: 'S' }], messages: [] });
    await hooks.compaction?.[0]?.({ sessionID: `ghost-compact-${i}`, system: [{ type: 'text', text: 'S' }] });
    await hooks['experimental.step']?.[0]?.({ sessionID: `ghost-step-${i}`, first: true, messages: [] });
    await hooks['experimental.idle']?.[0]?.({ sessionID: `ghost-idle-${i}` });
  }
  const ms = performance.now() - t0;
  const sql = sqlite.snapshot();
  if (typeof dispose === 'function') await dispose();
  else await dispose?.dispose?.();
  return {
    callsPerHook: N,
    hooks: ['context', 'compaction', 'experimental.step', 'experimental.idle'],
    sqlitePrepares: sql.prepare,
    sqliteQueries: sql.get + sql.all + sql.run,
    sqliteExecs: sql.exec,
    timeMs: Number(ms.toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// 3. Leaf payload + orchestrator tool schema bytes.
// ---------------------------------------------------------------------------
async function benchLeafPayload(workDir, configPath) {
  const { setup } = await imp(join(ROOT, 'plugins/c4f-plugin/src/setup.js'));
  const dir = await mkdtemp(join(workDir, 'payload-repo-'));
  const mocks = makeCtx(dir);
  mocks.ctx.options = {
    configFile: configPath,
    updateCheck: { enabled: false },
    swarm: { rootDir: dir, sharedRoot: dir },
  };
  const disposers = [];
  const setupDispose = await setup(mocks.ctx);
  disposers.push(setupDispose);
  if (MODE === 'baseline') {
    const miSetup = (await imp(join(ROOT, 'plugins/model-insights/src/setup.js'))).setup;
    const miDispose = await miSetup(mocks.ctx);
    disposers.push(miDispose);
  }
  try {
    const toolByName = new Map(mocks.tools.map((tool) => [tool.name, tool]));
    const allNames = ['model_insights', 'code_retrieval', 'swarm', 'post_message', 'read_board', 'swarm_wait'];
    const makeTools = () => Object.fromEntries(allNames.map((name) => [name, { description: 'x', input: {} }]));
    const leafEvent = { sessionID: 'leaf-bench', agent: 'slaves/builder/worker', system: [], tools: makeTools() };
    for (const callback of mocks.hooks.context ?? []) await callback(leafEvent);
    const orchestratorEvent = { sessionID: 'orch-bench', agent: 'slaves/builder', system: [], tools: makeTools() };
    for (const callback of mocks.hooks.context ?? []) await callback(orchestratorEvent);

    const schemaOf = (name) => toolBytes(toolByName.get(name));
    const swarmSchemaBytes = ['swarm', 'post_message', 'read_board', 'swarm_wait']
      .reduce((sum, name) => sum + schemaOf(name), 0);
    const systemBytes = (event) => event.system.reduce((sum, part) => sum + Buffer.byteLength(String(part?.text ?? part), 'utf8'), 0);
    const remainingToolBytes = (event) => Object.keys(event.tools)
      .filter((name) => allNames.includes(name))
      .reduce((sum, name) => sum + schemaOf(name), 0);

    return {
      leaf: {
        recommendationBlockBytes: systemBytes(leafEvent),
        remainingTools: Object.keys(leafEvent.tools).filter((name) => allNames.includes(name)),
        remainingToolSchemaBytes: remainingToolBytes(leafEvent),
        hasModelInsightsTool: Object.hasOwn(leafEvent.tools, 'model_insights'),
        hasSwarmTools: ['swarm', 'post_message', 'read_board', 'swarm_wait'].some((name) => Object.hasOwn(leafEvent.tools, name)),
      },
      orchestrator: {
        recommendationBlockBytes: systemBytes(orchestratorEvent),
        remainingTools: Object.keys(orchestratorEvent.tools).filter((name) => allNames.includes(name)),
        remainingToolSchemaBytes: remainingToolBytes(orchestratorEvent),
        hasModelInsightsTool: Object.hasOwn(orchestratorEvent.tools, 'model_insights'),
        hasSwarmTools: ['swarm', 'post_message', 'read_board', 'swarm_wait'].some((name) => Object.hasOwn(orchestratorEvent.tools, name)),
      },
      schemas: {
        modelInsightsSchemaBytes: schemaOf('model_insights'),
        codeRetrievalSchemaBytes: schemaOf('code_retrieval'),
        swarmToolsSchemaBytes: swarmSchemaBytes,
        totalOrchestratorToolSchemaBytes: Object.keys(orchestratorEvent.tools)
          .filter((name) => allNames.includes(name))
          .reduce((sum, name) => sum + schemaOf(name), 0),
      },
    };
  } finally {
    for (const dispose of disposers.reverse()) {
      if (typeof dispose === 'function') await dispose();
      else await dispose?.dispose?.();
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Update-check: entry ops, git spawns, timeout, idle gate.
// ---------------------------------------------------------------------------
async function makeEntryApi() {
  const entries = new Map();
  const calls = { list: 0, put: 0, remove: 0 };
  const bucket = (sessionID) => {
    if (!entries.has(sessionID)) entries.set(sessionID, new Map());
    return entries.get(sessionID);
  };
  return {
    calls,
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

async function benchUpdateCheck(workDir) {
  const modPath = MODE === 'baseline'
    ? join(ROOT, 'plugins/c4f-plugin/src/modules/check-for-update/index.js')
    : join(ROOT, 'plugins/c4f-plugin/src/modules/update-check/index.js');
  const probePath = MODE === 'baseline'
    ? join(ROOT, 'plugins/c4f-plugin/src/modules/check-for-update/probe.js')
    : join(ROOT, 'plugins/c4f-plugin/src/modules/update-check/probe.js');
  const uc = await imp(modPath);
  const probe = await imp(probePath);

  async function runScenario(state, steps) {
    const statePath = join(workDir, `uc-state-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(statePath, JSON.stringify(state));
    const entries = await makeEntryApi();
    const hooks = {};
    const ctx = {
      env: {},
      session: {
        hook: async (name, callback) => {
          if (!hooks[name]) hooks[name] = [];
          hooks[name].push(callback);
          return { dispose: async () => {} };
        },
        get: async () => ({}),
        instructions: { entry: entries.api },
      },
    };
    const handle = await uc.run(ctx, {
      stateFile: statePath,
      ttlMs: 3_600_000,
      fetchTimeoutMs: 2000,
      localTimeoutMs: 2000,
      repos: [{ name: 'c4f-opencode-config', role: 'main', path: join(workDir, 'missing-repo'), branch: 'master' }],
    }, {});
    await handle.ready;
    try {
      return await steps({ hooks, entries, statePath });
    } finally {
      await handle.dispose();
      await rm(statePath, { force: true });
    }
  }

  const fresh = await runScenario(stateBehind(workDir), async ({ hooks, entries }) => {
    const promptEvent = { sessionID: 'ses-main', prompt: { text: 'hello' } };
    for (const cb of hooks.prompt ?? []) await cb(promptEvent);
    const afterPrompt = { ...entries.calls };
    const step1 = { sessionID: 'ses-main', first: true, messages: [] };
    for (const cb of hooks['experimental.step'] ?? []) await cb(step1);
    const afterStep1 = { ...entries.calls };
    const step2 = { sessionID: 'ses-main', first: true, messages: [] };
    for (const cb of hooks['experimental.step'] ?? []) await cb(step2);
    return {
      afterPrompt,
      afterStep1,
      final: entries.calls,
      step1Messages: step1.messages.length,
      step2Messages: step2.messages.length,
      promptTextChanged: promptEvent.prompt.text !== 'hello',
    };
  });

  const current = await runScenario(stateFresh(workDir), async ({ hooks, entries }) => {
    for (let i = 0; i < 5; i += 1) {
      const event = { sessionID: 'ses-main', prompt: { text: `p${i}` } };
      for (const cb of hooks.prompt ?? []) await cb(event);
    }
    return { calls: { ...entries.calls } };
  });

  // Probe git spawns with a fake git shim.
  const shimDir = join(workDir, 'uc-shim');
  await mkdir(shimDir, { recursive: true });
  const spawnLog = join(workDir, 'uc-git.log');
  const shim = makeFakeGitShim(shimDir, spawnLog);
  await writeFile(shim.path, shim.script);
  await chmod(shim.path, 0o755);
  const fakeRepo1 = join(workDir, 'fake-repo-1');
  const fakeRepo2 = join(workDir, 'fake-repo-2');
  await mkdir(join(fakeRepo1, '.git'), { recursive: true });
  await mkdir(join(fakeRepo2, '.git'), { recursive: true });
  const targets = [
    { name: 'repo-1', role: 'main', path: fakeRepo1, branch: 'master' },
    { name: 'repo-2', role: 'skills', path: fakeRepo2, branch: 'master' },
  ];
  const originalPath = process.env.PATH ?? '';
  const originalLog = process.env.FAKE_GIT_LOG;
  const originalBehind = process.env.FAKE_GIT_BEHIND;
  const originalSleep = process.env.FAKE_GIT_SLEEP;
  process.env.PATH = `${shimDir}:${originalPath}`;
  process.env.FAKE_GIT_LOG = spawnLog;
  const gitCounts = {};
  try {
    const callProbe = async (previous = []) => {
      await resetLog(spawnLog);
      const t0 = performance.now();
      const result = await probe.probeAll(targets, {
        fetchTimeoutMs: 2000,
        localTimeoutMs: 2000,
        previous,
        now: Date.now(),
      });
      return { spawns: await gitSpawnCount(spawnLog), ms: Number((performance.now() - t0).toFixed(3)), result };
    };
    process.env.FAKE_GIT_BEHIND = '0';
    const up1 = await callProbe([]);
    const up2 = await callProbe(up1.result.repos);
    process.env.FAKE_GIT_BEHIND = '1';
    const behind = await callProbe(up2.result.repos);
    gitCounts.upToDateCycle1Spawns = up1.spawns;
    gitCounts.upToDateCycle2Spawns = up2.spawns;
    gitCounts.behindCycleSpawns = behind.spawns;
    gitCounts.upToDateCycleMs = up1.ms;

    // Sleeping fetch timeout bound.
    process.env.FAKE_GIT_SLEEP = 'fetch';
    await resetLog(spawnLog);
    const timeoutStart = performance.now();
    const timed = await probe.probeRepo(targets[0], {
      fetchTimeoutMs: 300,
      localTimeoutMs: 300,
      previous: [],
      now: Date.now(),
    });
    gitCounts.timeoutMs = Number((performance.now() - timeoutStart).toFixed(3));
    gitCounts.timeoutBounded = gitCounts.timeoutMs < 2000;
    gitCounts.timeoutSpawns = await gitSpawnCount(spawnLog);
    gitCounts.timeoutState = timed.state;
    process.env.FAKE_GIT_SLEEP = '';

    // Idle gate: stale/missing state + repo target, wait 180ms without hook activity.
    process.env.FAKE_GIT_BEHIND = '0';
    const idleStatePath = join(workDir, 'uc-idle-state.json');
    await rm(idleStatePath, { force: true });
    await resetLog(spawnLog);
    const idleEntries = await makeEntryApi();
    const idleHooks = {};
    const idleCtx = {
      env: {},
      session: {
        hook: async (name, callback) => {
          if (!idleHooks[name]) idleHooks[name] = [];
          idleHooks[name].push(callback);
          return { dispose: async () => {} };
        },
        get: async () => ({}),
        instructions: { entry: idleEntries.api },
      },
    };
    const idleHandle = await uc.run(idleCtx, {
      stateFile: idleStatePath,
      ttlMs: 3_600_000,
      fetchTimeoutMs: 2000,
      localTimeoutMs: 2000,
      repos: targets,
    }, {});
    await idleHandle.ready;
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 180));
    gitCounts.idleWindowMs = 180;
    gitCounts.idleGitSpawns = await gitSpawnCount(spawnLog);
    await idleHandle.dispose();
  } finally {
    process.env.PATH = originalPath;
    if (originalLog === undefined) delete process.env.FAKE_GIT_LOG; else process.env.FAKE_GIT_LOG = originalLog;
    if (originalBehind === undefined) delete process.env.FAKE_GIT_BEHIND; else process.env.FAKE_GIT_BEHIND = originalBehind;
    if (originalSleep === undefined) delete process.env.FAKE_GIT_SLEEP; else process.env.FAKE_GIT_SLEEP = originalSleep;
  }

  return { freshPromptStep: fresh, currentFivePrompts: current, git: gitCounts };
}

// ---------------------------------------------------------------------------
// 5. model_insights tool: TTL, timeout, stale rows, output bytes.
// ---------------------------------------------------------------------------
function runtimePayload(count) {
  const data = [];
  for (let index = 0; index < count; index += 1) {
    const paid = index % 2 === 1;
    data.push({
      id: `model-${String(index).padStart(3, '0')}`,
      providerID: `provider-${String(index % 5).padStart(2, '0')}`,
      enabled: true,
      cost: [{ input: paid ? 1 : 0, output: paid ? 1 : 0, cache: { read: 0, write: 0 } }],
      variants: index % 5 === 0 ? ['high', 'medium'] : [],
    });
  }
  return { data };
}

async function benchModelInsights(workDir) {
  const snapshotRel = MODE === 'baseline'
    ? 'plugins/model-insights/src/runtime/snapshot-store.js'
    : 'plugins/c4f-plugin/src/modules/model-insights/runtime/snapshot-store.js';
  const toolRel = MODE === 'baseline'
    ? 'plugins/model-insights/src/tools/model-insights/index.js'
    : 'plugins/c4f-plugin/src/modules/model-insights/tools/model-insights/index.js';
  const schemaRel = MODE === 'baseline'
    ? 'plugins/model-insights/src/tools/model-insights/schema.js'
    : 'plugins/c4f-plugin/src/modules/model-insights/tools/model-insights/schema.js';
  const { createSnapshotStore } = await imp(join(ROOT, snapshotRel));
  const { registerModelInsightsTool } = await imp(join(ROOT, toolRel));
  const schema = await imp(join(ROOT, schemaRel));

  async function makeTool(listImpl, options = {}) {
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
    const store = MODE === 'baseline'
      ? createSnapshotStore(ctx)
      : createSnapshotStore(ctx, options);
    const registration = await registerModelInsightsTool({
      ctx,
      snapshot: store.get,
      refresh: store.refresh,
    });
    return { tool: added[0], store, registration };
  }

  // TTL reuse + force refresh.
  let listCalls = 0;
  const ttl = await makeTool(async () => { listCalls += 1; return runtimePayload(500); });
  const first = await ttl.tool.execute({});
  const callsAfterFirst = listCalls;
  const second = await ttl.tool.execute({});
  const callsAfterSecond = listCalls;
  let forceError = null;
  try {
    await ttl.tool.execute({ refresh: true });
  } catch (error) {
    forceError = String(error?.message ?? error);
  }
  const callsAfterForce = listCalls;
  const refreshSupported = forceError === null && callsAfterForce > callsAfterSecond;
  const ttlOut = {
    callsAfterFirst,
    callsAfterSecond,
    callsAfterForce,
    refreshSupported,
    refreshForcedNewList: callsAfterForce > callsAfterSecond,
    refreshError: refreshSupported ? null : forceError,
    defaultOutputBytes: Buffer.byteLength(first.content, 'utf8'),
    defaultOutputTokensApprox: Math.round(Buffer.byteLength(first.content, 'utf8') / 4),
    defaultRows: tableDataRows(first.content).length,
    defaultTruncationNote: /showing \d+ of \d+ model\(s\)/.test(first.content),
    baselineRows: 500,
  };
  const full = await ttl.tool.execute({ limit: 500 });
  ttlOut.maxLimitOutputBytes = Buffer.byteLength(full.content, 'utf8');
  ttlOut.maxLimitOutputTokensApprox = Math.round(Buffer.byteLength(full.content, 'utf8') / 4);
  ttlOut.schemaBytes = Buffer.byteLength(schema.DESCRIPTION, 'utf8') + Buffer.byteLength(JSON.stringify(schema.INPUT_SCHEMA), 'utf8');
  ttlOut.schemaDefaultLimit = schema.INPUT_SCHEMA.properties.limit.default;
  await ttl.registration.dispose();

  // Timeout behavior.
  const timeoutHarness = await makeTool(() => new Promise(() => {}), { ttlMs: 30_000, timeoutMs: 60 });
  const keepAlive = setInterval(() => {}, 1000);
  const timeoutStart = performance.now();
  let timeoutElapsed = null;
  let timeoutResolved = false;
  let timeoutContent = '';
  try {
    if (MODE === 'baseline') {
      const raced = await Promise.race([
        timeoutHarness.tool.execute({}).then((res) => ({ timedOut: false, res })),
        new Promise((resolveTimer) => setTimeout(() => resolveTimer({ timedOut: true }), 400)),
      ]);
      timeoutElapsed = Number((performance.now() - timeoutStart).toFixed(3));
      timeoutResolved = !raced.timedOut;
      timeoutContent = raced.timedOut ? '' : raced.res.content;
    } else {
      const res = await timeoutHarness.tool.execute({});
      timeoutElapsed = Number((performance.now() - timeoutStart).toFixed(3));
      timeoutResolved = true;
      timeoutContent = res.content;
    }
  } finally {
    clearInterval(keepAlive);
  }
  const timeoutOut = {
    timeoutMs: MODE === 'baseline' ? null : 60,
    elapsedMs: timeoutElapsed,
    bounded: MODE === 'baseline' ? timeoutResolved : timeoutResolved && timeoutElapsed < 1000,
    status: /\|UNAVAILABLE\|/.test(timeoutContent) ? 'UNAVAILABLE' : (timeoutResolved ? 'OTHER' : 'HUNG'),
  };
  await timeoutHarness.registration.dispose();

  // Stale retention.
  let staleCalls = 0;
  const staleHarness = await makeTool(async () => {
    staleCalls += 1;
    if (staleCalls === 1) return runtimePayload(3);
    throw new Error('registry offline');
  }, { ttlMs: 30_000, timeoutMs: 200 });
  const loaded = await staleHarness.tool.execute({});
  const stale = MODE === 'baseline'
    ? await staleHarness.tool.execute({})
    : await staleHarness.tool.execute({ refresh: true });
  const staleOut = {
    loadedRows: tableDataRows(loaded.content).length,
    staleRetainsRows: /model-000/.test(stale.content),
    staleBanner: /showing last-known model data/.test(stale.content),
    staleStatusOnly: /\|\s*STALE\s*\|/.test(stale.content),
  };
  await staleHarness.registration.dispose();

  return { ...ttlOut, timeout: timeoutOut, stale: staleOut };
}

// ---------------------------------------------------------------------------
// 6. read_board: default 20x1000 and large board 3500x1200 limit 500.
// ---------------------------------------------------------------------------
async function benchReadBoard(workDir, sqlite) {
  async function makeBoard(root, limits) {
    const { createSqliteBoardBackend } = await imp(join(ROOT, 'plugins/c4f-plugin/src/modules/swarm/adapters/storage-sqlite/backend.js'));
    const { createWakeEngine } = await imp(join(ROOT, 'plugins/c4f-plugin/src/modules/swarm/core/wake-engine.js'));
    const { createBoardService } = await imp(join(ROOT, 'plugins/c4f-plugin/src/modules/swarm/core/board-service.js'));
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
        return { mode: input.mode, path: `/tmp/c4f-bench/${input.name}`, branch: null, rootDir: input.rootDir };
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
    return { backend, service, space: started.space.id, clock };
  }

  async function seed(board, count, textLen) {
    board.backend.transaction(() => {
      const log = board.backend.log(board.space);
      for (let i = 0; i < count; i += 1) {
        log.append({ from: 'coordinator', text: 'x'.repeat(textLen), kind: 'POST', channel: 'main' });
      }
    });
  }

  // Default 20 x 1000
  const defaultRuns = [];
  for (let i = 0; i < 5; i += 1) {
    const root = await mkdtemp(join(workDir, 'board-default-'));
    const board = await makeBoard(root);
    await seed(board, 20, 1000);
    sqlite.reset();
    const t0 = performance.now();
    const result = await board.service.readBoard(board.space, 'coordinator', {});
    const ms = performance.now() - t0;
    const sql = sqlite.snapshot();
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    defaultRuns.push({ ms, bytes, sqlQueries: sql.get + sql.all + sql.run });
    board.backend.close();
    await rm(root, { recursive: true, force: true });
  }

  // Large 3500 x 1200, limit 500
  const largeRoot = await mkdtemp(join(workDir, 'board-large-'));
  const largeBoard = await makeBoard(largeRoot);
  const seedStart = performance.now();
  await seed(largeBoard, 3500, 1200);
  const seedMs = performance.now() - seedStart;
  sqlite.reset();
  const t0 = performance.now();
  const large = await largeBoard.service.readBoard(largeBoard.space, 'coordinator', { limit: 500 });
  const largeMs = performance.now() - t0;
  const largeSql = sqlite.snapshot();
  const largeBytes = Buffer.byteLength(JSON.stringify(large), 'utf8');
  const largeOut = {
    seedMessages: 3500,
    seedTextChars: 1200,
    seedMs: Number(seedMs.toFixed(3)),
    limit: 500,
    returnedMessages: large.messages.length,
    truncated: large.truncated === true,
    bytes: largeBytes,
    tokensApprox: Math.round(largeBytes / 4),
    sqlQueries: largeSql.get + largeSql.all + largeSql.run,
    timeMs: Number(largeMs.toFixed(3)),
  };
  largeBoard.backend.close();
  await rm(largeRoot, { recursive: true, force: true });

  return {
    default20x1000: {
      bytes: stats(defaultRuns.map((r) => r.bytes)),
      timeMs: stats(defaultRuns.map((r) => r.ms)),
      sqlQueries: defaultRuns.map((r) => r.sqlQueries),
    },
    large500: largeOut,
  };
}

// ---------------------------------------------------------------------------
// 7. SQLite writer lock contention.
// ---------------------------------------------------------------------------
async function benchSqliteLock(workDir) {
  const { createSqliteBoardBackend } = await imp(join(ROOT, 'plugins/c4f-plugin/src/modules/swarm/adapters/storage-sqlite/backend.js'));
  const root = await mkdtemp(join(workDir, 'sqlite-lock-'));
  const backend = createSqliteBoardBackend({ root });
  backend.spaces.create('sw-seed');
  const dbFile = backend.file ?? (MODE === 'baseline'
    ? join(root, 'local', 'agents', 'swarm_state', 'bus.db')
    : join(root, 'local', 'agents', 'swarm', 'board.db'));
  const locker = new DatabaseSync(dbFile);
  locker.exec('BEGIN IMMEDIATE');
  locker.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lock', 'held');
  const started = performance.now();
  let errorCode = null;
  try {
    await Promise.resolve().then(() => backend.transaction(() => {
      backend.spaces.create('sw-blocked');
    }));
  } catch (error) {
    errorCode = error?.code ?? 'ERROR';
  }
  const elapsed = performance.now() - started;
  try { locker.exec('ROLLBACK'); } catch { /* ignore */ }
  locker.close();
  backend.close();
  await rm(root, { recursive: true, force: true });
  return {
    elapsedMs: Number(elapsed.toFixed(3)),
    errorCode,
    busyTimeoutDefaultMs: MODE === 'baseline' ? 5000 : 1000,
  };
}

// ---------------------------------------------------------------------------
// 8. Swarm prompt bytes.
// ---------------------------------------------------------------------------
async function benchPrompts(workDir) {
  const prompts = await imp(join(ROOT, 'plugins/c4f-plugin/src/modules/swarm/adapters/opencode-plugin/prompts.js'));
  const owner = prompts.swarmSystemPrompt({ role: 'owner' });
  const peer = prompts.swarmSystemPrompt({ role: 'peer' });
  const task = prompts.swarmTaskPrompt({ task: 'Implement X in the module.' });
  const reference = prompts.SWARM_TOOL_REFERENCE;
  return {
    toolReferenceBytes: Buffer.byteLength(reference, 'utf8'),
    ownerPromptBytes: Buffer.byteLength(owner, 'utf8'),
    peerPromptBytes: Buffer.byteLength(peer, 'utf8'),
    taskPromptBytes: Buffer.byteLength(task, 'utf8'),
    taskContainsReference: task.includes(reference),
    ownerTurn1PromptBytes: Buffer.byteLength(owner, 'utf8') + Buffer.byteLength(task, 'utf8'),
  };
}

// ---------------------------------------------------------------------------
// 9. lodash import footprint + liveness tracker memory.
// ---------------------------------------------------------------------------
async function benchDeps(workDir) {
  const pluginsDir = join(ROOT, 'plugins');
  const files = await walkFiles(pluginsDir);
  let lodashImports = 0;
  const lodashImporters = [];
  for (const file of files) {
    if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue;
    const content = await readFile(join(pluginsDir, file), 'utf8');
    if (/from ['"]lodash['"]/.test(content)) {
      lodashImports += 1;
      lodashImporters.push(`plugins/${file}`);
    }
  }
  let pkg = {};
  try {
    pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  } catch {
    pkg = {};
  }
  const deps = pkg.dependencies ?? {};

  const { createLivenessTracker } = await imp(join(ROOT, 'plugins/c4f-plugin/src/shared/experimental-capability.js'));
  const tracker = createLivenessTracker({ maxSessions: 2000 });
  const rssBefore = process.memoryUsage().rss;
  const t0 = performance.now();
  const N = 500_000;
  for (let i = 0; i < N; i += 1) tracker.observe(`sess-${i}`);
  const elapsedMs = performance.now() - t0;
  const rssAfter = process.memoryUsage().rss;
  if (typeof tracker.clear === 'function') tracker.clear();
  return {
    lodashImports,
    lodashImporters,
    rootDependencyLodash: Object.hasOwn(deps, 'lodash'),
    rootDependencyEffect: Object.hasOwn(deps, 'effect'),
    liveness: {
      observedSessions: N,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      rssDeltaBytes: rssAfter - rssBefore,
      rssDeltaMB: Number(((rssAfter - rssBefore) / (1024 * 1024)).toFixed(3)),
    },
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  await mkdir(WORK_BASE, { recursive: true });
  const workDir = await mkdtemp(join(WORK_BASE, `work-${MODE}-`));
  const sqlite = instrumentSqlite();
  const results = { meta: {}, metrics: {}, gaps: [] };
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    results.meta = {
      mode: MODE,
      root: ROOT,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      osRelease: execFileSync('uname', ['-sr'], { encoding: 'utf8' }).trim(),
      generatedAt: new Date().toISOString(),
      tokenHeuristic: 'bytes/4',
    };

    const configPath = MODE === 'baseline'
      ? join(ROOT, 'plugins/model-insights/model_insights.json')
      : join(ROOT, 'plugins/c4f-plugin/src/modules/model-insights/model_insights.json');
    const configFallback = join(workDir, 'fixture-config.json');
    if (!existsSync(configPath)) {
      await writeFile(configFallback, JSON.stringify({
        schemaVersion: 2,
        recommendations: [{ providerID: 'provider-a', id: 'model-a', triggers: ['tests'] }],
      }));
    }
    const effectiveConfig = existsSync(configPath) ? configPath : configFallback;

    const mark = (label) => process.stderr.write(`[bench ${MODE}] ${label}\n`);
    mark('freshSetup');
    results.metrics.freshSetup = await benchSetup(workDir, realGit, sqlite);
    mark('hookSql');
    results.metrics.hookSql = await benchHookSql(workDir, sqlite);
    mark('leafPayload');
    results.metrics.leafPayload = await benchLeafPayload(workDir, effectiveConfig);
    mark('updateCheck');
    results.metrics.updateCheck = await benchUpdateCheck(workDir);
    mark('modelInsights');
    results.metrics.modelInsights = await benchModelInsights(workDir);
    mark('readBoard');
    results.metrics.readBoard = await benchReadBoard(workDir, sqlite);
    mark('sqliteLock');
    results.metrics.sqliteLock = await benchSqliteLock(workDir);
    mark('prompts');
    results.metrics.prompts = await benchPrompts(workDir);
    mark('dependencies');
    results.metrics.dependencies = await benchDeps(workDir);

    results.gaps = [
      'closed-space swarm context 10-call SQL count is asserted by test/swarm/v35-lazy.test.js, not measured here',
      'swarm shared-worktree git timeout is asserted by test/swarm/workspace-git.test.js, not measured here',
      'update-check offline reuse age cap is asserted by test/update-check-probe.test.js, not measured here',
      'update-check event recovery timer unref/cleanup is asserted by test/swarm/v35-lazy.test.js, not measured here',
    ];
  } finally {
    sqlite.restore();
    await rm(workDir, { recursive: true, force: true });
  }

  const json = JSON.stringify(results, null, 2);
  if (ARGS.out) {
    await mkdir(dirname(ARGS.out), { recursive: true });
    await writeFile(ARGS.out, `${json}\n`);
  }
  process.stdout.write(`${json}\n`);
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exitCode = 1;
});
