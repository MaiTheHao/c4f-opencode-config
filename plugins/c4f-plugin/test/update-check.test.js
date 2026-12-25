import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { id as moduleId, MAX_TRACKED_SESSIONS, run } from '../src/modules/update-check/index.js';
import { ADVISORY_KEY } from '../src/modules/update-check/warn.js';
import { createDiagnostics, LEAF_AGENT_IDS } from '../src/shared/index.js';

function stateFileFor(repos, checkedAt = Date.now()) {
  return { version: 1, checkedAt, repos };
}

const behind = stateFileFor([
  { name: 'c4f-opencode-config', label: '~/.config/opencode', branch: 'master', state: 'behind', ahead: 0, behind: 3 },
  { name: 'c4f-agent-skills', label: '~/.agents/skills', branch: 'master', state: 'up-to-date', ahead: 0, behind: 0 },
]);

const current = stateFileFor([
  { name: 'a', label: '~/a', branch: 'master', state: 'up-to-date', ahead: 0, behind: 0 },
]);

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const execGit = promisify(execFile);

async function git(cwd, ...args) {
  const { stdout } = await execGit('git', ['-C', cwd, ...args], { env: gitEnv });
  return stdout.trim();
}

async function makeRepoPair(t) {
  const root = await mkdtemp(join(tmpdir(), 'c4f-update-check-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  const clone = join(root, 'clone');
  await execGit('git', ['init', '--bare', '--quiet', origin], { env: gitEnv });
  await execGit('git', ['init', '--quiet', work], { env: gitEnv });
  await git(work, 'checkout', '-qb', 'master');
  await writeFile(join(work, 'a.txt'), 'a\n');
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', 'base');
  await git(work, 'remote', 'add', 'origin', origin);
  await git(work, 'push', '-qu', 'origin', 'master');
  await execGit('git', ['clone', '--quiet', origin, clone], { env: gitEnv });
  return { root, origin, work, clone };
}

async function commitAndPush(work, filename) {
  await writeFile(join(work, filename), `${filename}\n`);
  await git(work, 'add', '-A');
  await git(work, 'commit', '-qm', filename);
  await git(work, 'push', '-qu', 'origin', 'master');
}

function mockCtx(env = {}) {
  const hooks = {};
  const disposed = [];
  return {
    ctx: {
      env,
      session: {
        hook: async (name, callback) => {
          hooks[name] = callback;
          return {
            dispose: async () => {
              delete hooks[name];
              disposed.push(name);
            },
          };
        },
      },
    },
    hooks,
    disposed,
  };
}

function mockNativeCtx(options = {}) {
  const {
    env = {},
    rejectStep = false,
    hookError = false,
    entries = {},
    fail = {},
    failSync = {},
    listResult,
    putResult,
    removeResult,
    sessions,
    noList = false,
    delayMs = 0,
  } = options;
  const hasListResult = Object.prototype.hasOwnProperty.call(options, 'listResult');
  const hasPutResult = Object.prototype.hasOwnProperty.call(options, 'putResult');
  const hasRemoveResult = Object.prototype.hasOwnProperty.call(options, 'removeResult');
  const hooks = {};
  const disposed = [];
  const entryStore = new Map();
  for (const [sessionID, list] of Object.entries(entries)) {
    entryStore.set(sessionID, new Map(list.map((entry) => [entry.key, entry.value])));
  }
  const entryCalls = [];

  const entriesFor = (sessionID) => {
    let store = entryStore.get(sessionID);
    if (!store) {
      store = new Map();
      entryStore.set(sessionID, store);
    }
    return store;
  };
  const asError = (name, failure, sync) => (
    failure instanceof Error ? failure : new Error(`${name} failed${sync ? ' synchronously' : ''}`)
  );
  const failureFor = (name) => {
    const syncFailure = failSync[name];
    if (syncFailure) throw asError(name, syncFailure, true);
    const failure = fail[name];
    if (failure) return Promise.reject(asError(name, failure, false));
    return undefined;
  };
  const delayed = (produce) => {
    if (!delayMs) return Promise.resolve(produce());
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          resolve(produce());
        } catch (error) {
          reject(error);
        }
      }, delayMs);
    });
  };

  const entry = {
    put: ({ sessionID, key, value }) => {
      entryCalls.push(['put', sessionID, key, value]);
      const failure = failureFor('put');
      if (failure) return failure;
      return delayed(() => {
        entriesFor(sessionID).set(key, value);
        if (hasPutResult) return putResult;
        return undefined;
      });
    },
    remove: ({ sessionID, key }) => {
      entryCalls.push(['remove', sessionID, key]);
      const failure = failureFor('remove');
      if (failure) return failure;
      return delayed(() => {
        entriesFor(sessionID).delete(key);
        if (hasRemoveResult) return removeResult;
        return undefined;
      });
    },
  };
  if (!noList) {
    entry.list = ({ sessionID }) => {
      entryCalls.push(['list', sessionID]);
      const failure = failureFor('list');
      if (failure) return failure;
      return delayed(() => {
        if (hasListResult) return listResult;
        return [...entriesFor(sessionID)].map(([key, value]) => ({ key, value }));
      });
    };
  }

  const session = {
    hook: async (name, callback) => {
      if (hookError || (rejectStep && name === 'experimental.step')) {
        throw new Error(`unsupported hook: ${name}`);
      }
      hooks[name] = callback;
      return {
        dispose: async () => {
          delete hooks[name];
          disposed.push(name);
        },
      };
    },
    instructions: { entry },
  };
  if (sessions !== undefined) {
    session.get = async ({ sessionID }) => (
      typeof sessions === 'function' ? sessions(sessionID) : sessions[sessionID]
    );
  }

  return {
    ctx: { env, session },
    hooks,
    disposed,
    entries: entryStore,
    entryCalls,
  };
}

async function stateFileWith(t, repos = behind.repos) {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-update-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify(stateFileFor(repos)));
  return stateFile;
}

async function setup(t, { repos = behind.repos, options = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-update-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify(stateFileFor(repos)));
  const { ctx, hooks, disposed } = mockCtx();
  const check = await run(ctx, { stateFile, ttlMs: 60_000, ...options });
  await check.ready;
  t.after(() => check.dispose());
  return { ctx, hooks, disposed, check, stateFile };
}

async function setupNative(t, { repos = behind.repos, options = {}, ctxOptions = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-update-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify(stateFileFor(repos)));
  const mock = mockNativeCtx(ctxOptions);
  const check = await run(mock.ctx, { stateFile, ttlMs: 60_000, ...options });
  await check.ready;
  t.after(() => check.dispose());
  return { ...mock, check, stateFile };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

function countOps(entryCalls, op, sessionID) {
  return entryCalls.filter((call) => call[0] === op && (sessionID === undefined || call[1] === sessionID)).length;
}

// --- module contract and legacy prompt-hook fallback ------------------------

test('module exports id and handle contract; exposes non-enumerable ready/capabilities/diagnostics', async (t) => {
  const { check, hooks } = await setup(t);
  assert.equal(moduleId, 'update-check');
  assert.equal(check.id, 'update-check');
  const state = check.state();
  assert.equal(state.repos[0].name, 'c4f-opencode-config');
  assert.equal(state.repos[0].state, 'behind');
  assert.deepEqual(Object.keys(check).sort(), ['dispose', 'id', 'options', 'refresh', 'state']);
  assert.equal(typeof hooks.prompt, 'function');
  assert.equal(hooks.context, undefined, 'the system prompt is never rewritten');
  assert.equal(check.ready instanceof Promise, true);
  assert.equal(Object.prototype.propertyIsEnumerable.call(check, 'ready'), false);
  assert.equal(Object.prototype.propertyIsEnumerable.call(check, 'capabilities'), false);
  assert.equal(Object.prototype.propertyIsEnumerable.call(check, 'diagnostics'), false);
  assert.equal(typeof check.diagnostics, 'function');
  assert.ok(Array.isArray(check.diagnostics()));
});

test('records shared diagnostics instead of silent catches', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-update-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  await writeFile(stateFile, '{not json');
  const diagnostics = createDiagnostics();
  const { ctx } = mockCtx();
  const check = await run(ctx, { stateFile, ttlMs: 60_000 }, { diagnostics });
  await check.ready;
  t.after(() => check.dispose());
  const recorded = diagnostics.list({ module: 'update-check' });
  assert.ok(recorded.some((entry) => entry.code === 'state-invalid'));
  assert.ok(check.diagnostics().some((entry) => entry.code === 'state-invalid'));
});

test('appends the advisory to the first prompt of a session only', async (t) => {
  const { hooks } = await setup(t);

  const first = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(first);
  assert.match(first.prompt.text, /^hello\n\n<c4f-update-check>/);
  assert.match(first.prompt.text, /~\/\.config\/opencode: 3 commit\(s\) behind origin\/master/);
  assert.doesNotMatch(first.prompt.text, /~\/\.agents\/skills/, 'current repos are not listed');

  const second = { sessionID: 's1', prompt: { text: 'again' } };
  await hooks.prompt(second);
  assert.equal(second.prompt.text, 'again', 'one advisory per session');

  const other = { sessionID: 's2', prompt: { text: 'hi' } };
  await hooks.prompt(other);
  assert.match(other.prompt.text, /<c4f-update-check>/);
});

test('stays silent when the cached state is current', async (t) => {
  const { hooks } = await setup(t, {
    repos: [{ name: 'a', label: '~/a', branch: 'master', state: 'up-to-date', ahead: 0, behind: 0 }],
  });
  const event = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(event);
  assert.equal(event.prompt.text, 'hello');
});

test('never duplicates the advisory when the prompt already carries it', async (t) => {
  const { hooks } = await setup(t);
  const event = { sessionID: 's1', prompt: { text: 'hello\n\n<c4f-update-check>old</c4f-update-check>' } };
  await hooks.prompt(event);
  assert.equal(event.prompt.text, 'hello\n\n<c4f-update-check>old</c4f-update-check>');
});

test('dispose releases the prompt hook', async (t) => {
  const { check, hooks, disposed } = await setup(t);
  assert.equal(typeof hooks.prompt, 'function');
  await check.dispose();
  assert.deepEqual(disposed, ['prompt', 'experimental.step']);
  assert.equal(hooks.prompt, undefined);
  assert.equal(hooks['experimental.step'], undefined);
  await check.dispose();
  assert.deepEqual(disposed, ['prompt', 'experimental.step'], 'dispose is idempotent');
});

// --- native hidden step reminder -------------------------------------------

test('native 2.6.6 path registers the hidden step hook and injects one metadata-tagged reminder', async (t) => {
  const { hooks, entryCalls } = await setupNative(t);
  assert.equal(typeof hooks['experimental.step'], 'function');
  assert.equal(typeof hooks.prompt, 'function', 'fallback stays registered until step proves alive per session');
  assert.equal(countOps(entryCalls, 'put'), 0, 'instructions are not mutated when step reminders work');

  const first = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](first);
  assert.equal(first.messages.length, 1);
  assert.match(first.messages[0].text, /^<c4f-update-check>/);
  assert.match(first.messages[0].text, /~\/\.config\/opencode: 3 commit\(s\) behind origin\/master/);
  assert.doesNotMatch(first.messages[0].text, /~\/\.agents\/skills/);
  assert.deepEqual(first.messages[0].metadata, {
    [ADVISORY_KEY]: 'c4f-opencode-config:behind:3',
  });
  assert.equal(first.messages[0].description, undefined, 'reminder stays hidden from transcripts');

  const second = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](second);
  assert.equal(second.messages.length, 0, 'one reminder per session per signature');

  const other = { sessionID: 's2', first: true, messages: [] };
  await hooks['experimental.step'](other);
  assert.equal(other.messages.length, 1, 'each session gets its own reminder');

  const nonFirst = { sessionID: 's3', first: false, messages: [] };
  await hooks['experimental.step'](nonFirst);
  assert.equal(nonFirst.messages.length, 0, 'only the first step of a turn reminds');
});

test('delivered advisories name new agent changelog files and their signature tracks them', async (t) => {
  const repos = [
    {
      name: 'c4f-opencode-config',
      label: '~/.config/opencode',
      branch: 'master',
      state: 'behind',
      ahead: 0,
      behind: 1,
      newChanges: ['changes/3.4.1.agent.md'],
    },
  ];

  const native = await setupNative(t, { repos });
  const stepEvent = { sessionID: 's1', first: true, messages: [] };
  await native.hooks['experimental.step'](stepEvent);
  assert.equal(stepEvent.messages.length, 1);
  assert.match(stepEvent.messages[0].text, /New agent changelog files: changes\/3\.4\.1\.agent\.md/);
  assert.match(stepEvent.messages[0].text, /step-by-step tasks/);
  assert.match(stepEvent.messages[0].text, /breaking or multi-step/);
  assert.deepEqual(stepEvent.messages[0].metadata, {
    [ADVISORY_KEY]: 'c4f-opencode-config:behind:1:changes/3.4.1.agent.md',
  });

  const legacy = await setup(t, { repos });
  const promptEvent = { sessionID: 's1', prompt: { text: 'hello' } };
  await legacy.hooks.prompt(promptEvent);
  assert.match(promptEvent.prompt.text, /New agent changelog files: changes\/3\.4\.1\.agent\.md/);
  assert.match(promptEvent.prompt.text, /read the listed agent changelog files/);
});

test('native step reminders clear when up-to-date and re-arm on regression', async (t) => {
  const { work, clone } = await makeRepoPair(t);
  await commitAndPush(work, 'b.txt');
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  const stale = stateFileFor([
    { name: 'repo', label: '~/repo', branch: 'master', state: 'behind', ahead: 0, behind: 1 },
  ]);
  const { hooks, check } = await setupNative(t, { repos: stale.repos, options: { repos: [target] } });

  const first = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](first);
  assert.equal(first.messages.length, 1);
  assert.deepEqual(first.messages[0].metadata, { [ADVISORY_KEY]: 'repo:behind:1' });

  await check.refresh();
  assert.equal(check.state().repos[0].state, 'behind');

  const duplicate = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](duplicate);
  assert.equal(duplicate.messages.length, 0);

  await git(clone, 'pull', '--quiet', '--ff-only');
  await check.refresh();
  assert.equal(check.state().repos[0].state, 'up-to-date');

  const clean = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](clean);
  assert.equal(clean.messages.length, 0);

  await commitAndPush(work, 'c.txt');
  await check.refresh();
  assert.equal(check.state().repos[0].state, 'behind');
  assert.equal(check.state().repos[0].behind, 1);

  const again = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](again);
  assert.equal(again.messages.length, 1, 'same signature notifies again after returning to current');
  assert.deepEqual(again.messages[0].metadata, { [ADVISORY_KEY]: 'repo:behind:1' });

  const once = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](once);
  assert.equal(once.messages.length, 0, 'epoch re-notifies once only');
});

test('session LRU touches keep the active main session while cold sessions are evicted', async (t) => {
  const { hooks } = await setupNative(t);
  const bean = { sessionID: 's0', first: true, messages: [] };
  await hooks['experimental.step'](bean);
  assert.equal(bean.messages.length, 1);

  for (let index = 1; index < MAX_TRACKED_SESSIONS; index += 1) {
    const event = { sessionID: `s${index}`, first: true, messages: [] };
    await hooks['experimental.step'](event);
    assert.equal(event.messages.length, 1);
  }

  // Touch s0 with the same signature: no duplicate advisory, recency updated.
  const stillTracked = { sessionID: 's0', first: true, messages: [] };
  await hooks['experimental.step'](stillTracked);
  assert.equal(stillTracked.messages.length, 0);

  const overflow = { sessionID: 'overflow', first: true, messages: [] };
  await hooks['experimental.step'](overflow);
  assert.equal(overflow.messages.length, 1);

  const kept = { sessionID: 's0', first: true, messages: [] };
  await hooks['experimental.step'](kept);
  assert.equal(kept.messages.length, 0, 'recently touched active session is not evicted');

  const cold = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](cold);
  assert.equal(cold.messages.length, 1, 'least-recently-used session is evicted');
});

test('native step hook swallows malformed events and never blocks a step', async (t) => {
  const { hooks } = await setupNative(t);
  await assert.doesNotReject(async () => {
    await hooks['experimental.step'](null);
    await hooks['experimental.step']({ sessionID: 's1', first: true });
    await hooks['experimental.step']({
      sessionID: 's1',
      first: true,
      messages: Object.freeze([]),
    });
  });

  const valid = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](valid);
  assert.equal(valid.messages.length, 1, 'a failed push is not recorded as advised');
});

test('malformed step events return false, do not mark liveness, and keep the fallback active', async (t) => {
  const { hooks, entryCalls, check } = await setupNative(t);

  const results = [];
  results.push(await hooks['experimental.step'](null));
  results.push(await hooks['experimental.step']({ sessionID: 's1', first: true }));
  results.push(await hooks['experimental.step']({ sessionID: 's1', first: 'yes', messages: [] }));
  results.push(await hooks['experimental.step']({ sessionID: 's1', first: true, messages: 'nope' }));
  results.push(await hooks['experimental.step']({ first: true, messages: [] }));
  assert.deepEqual(results, [false, false, false, false, false]);
  assert.equal(check.capabilities.step.state(), 'unknown', 'malformed callbacks must not mark the step hook available');

  const promptEvent = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(promptEvent);
  assert.equal(countOps(entryCalls, 'put', 's1'), 1, 'fallback remains active for the session');
  assert.equal(promptEvent.prompt.text, 'hello');
});

test('native step dispose releases the step hook', async (t) => {
  const { check, hooks, disposed } = await setupNative(t);
  assert.equal(typeof hooks['experimental.step'], 'function');
  await check.dispose();
  assert.deepEqual(disposed, ['prompt', 'experimental.step']);
  assert.equal(hooks['experimental.step'], undefined);
  assert.equal(hooks.prompt, undefined);
  await check.dispose();
  assert.deepEqual(disposed, ['prompt', 'experimental.step'], 'dispose is idempotent');
});

// --- turn-1 channel ownership (UC-1) ---------------------------------------

test('fresh prompt then step uses one channel, zero duplicate messages, and removes the fallback entry', async (t) => {
  const { hooks, entries, entryCalls } = await setupNative(t);

  const prompt = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(prompt);
  assert.equal(prompt.prompt.text, 'hello', 'prompt channel is not mutated when the entry channel handled it');
  assert.equal(countOps(entryCalls, 'list', 's1'), 1, 'list once per session');
  assert.equal(countOps(entryCalls, 'put', 's1'), 1, 'entry written once');
  assert.match(entries.get('s1').get(ADVISORY_KEY), /3 commit\(s\) behind origin\/master/);

  const step1 = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](step1);
  assert.equal(step1.messages.length, 0, 'first live step consumes fallback without a second injection');
  assert.equal(entries.get('s1').has(ADVISORY_KEY), false, 'fallback entry removed at step handoff');
  assert.equal(countOps(entryCalls, 'remove', 's1'), 1);

  const prompt2 = { sessionID: 's1', prompt: { text: 'next turn' } };
  await hooks.prompt(prompt2);
  assert.equal(prompt2.prompt.text, 'next turn');
  assert.equal(countOps(entryCalls, 'put', 's1'), 1, 'no further entry writes once step is alive');
  assert.equal(countOps(entryCalls, 'remove', 's1'), 1, 'no repeated entry cleanup');
  assert.equal(countOps(entryCalls, 'list', 's1'), 1, 'no per-prompt list');

  const step2 = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](step2);
  assert.equal(step2.messages.length, 1, 'next turn step delivers once');
  assert.deepEqual(step2.messages[0].metadata, { [ADVISORY_KEY]: 'c4f-opencode-config:behind:3' });
});

test('state flip between prompt and step produces no conflicting second notice', async (t) => {
  const { work, clone } = await makeRepoPair(t);
  await commitAndPush(work, 'b.txt');
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  const stale = stateFileFor([
    { name: 'repo', label: '~/repo', branch: 'master', state: 'behind', ahead: 0, behind: 1 },
  ]);
  const { hooks, entries, entryCalls, check } = await setupNative(t, {
    repos: stale.repos,
    options: { repos: [target] },
  });

  const prompt = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(prompt);
  assert.match(entries.get('s1').get(ADVISORY_KEY), /1 commit\(s\) behind/);

  await commitAndPush(work, 'c.txt');
  await check.refresh();
  assert.equal(check.state().repos[0].behind, 2);

  const step = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](step);
  assert.equal(step.messages.length, 0, 'no conflicting second advisory in the same turn');
  assert.equal(entries.get('s1').has(ADVISORY_KEY), false, 'old fallback entry removed');
  assert.equal(countOps(entryCalls, 'remove', 's1'), 1);

  const nextStep = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](nextStep);
  assert.equal(nextStep.messages.length, 1);
  assert.match(nextStep.messages[0].text, /2 commit\(s\) behind/);
});

test('step alive then state current removes the entry once and subsequent prompts make zero calls', async (t) => {
  const { work, clone } = await makeRepoPair(t);
  await commitAndPush(work, 'b.txt');
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  const stale = stateFileFor([
    { name: 'repo', label: '~/repo', branch: 'master', state: 'behind', ahead: 0, behind: 1 },
  ]);
  const { hooks, entries, entryCalls, check } = await setupNative(t, {
    repos: stale.repos,
    options: { repos: [target] },
  });

  // Prompt writes the fallback entry, then state becomes current before any step runs.
  const prompt1 = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(prompt1);
  assert.equal(entries.get('s1').has(ADVISORY_KEY), true);

  await git(clone, 'pull', '--quiet', '--ff-only');
  await check.refresh();
  assert.equal(check.state().repos[0].state, 'up-to-date');

  const step = { sessionID: 's1', first: true, messages: [] };
  await hooks['experimental.step'](step);
  assert.equal(step.messages.length, 0);
  assert.equal(entries.get('s1').has(ADVISORY_KEY), false);
  assert.equal(countOps(entryCalls, 'remove', 's1'), 1);

  const removesBefore = countOps(entryCalls, 'remove', 's1');
  const listsBefore = countOps(entryCalls, 'list', 's1');
  const putsBefore = countOps(entryCalls, 'put', 's1');
  for (let index = 0; index < 3; index += 1) {
    await hooks.prompt({ sessionID: 's1', prompt: { text: `again ${index}` } });
    await hooks['experimental.step']({ sessionID: 's1', first: true, messages: [] });
  }
  assert.equal(countOps(entryCalls, 'remove', 's1'), removesBefore);
  assert.equal(countOps(entryCalls, 'list', 's1'), listsBefore);
  assert.equal(countOps(entryCalls, 'put', 's1'), putsBefore);
});

// --- native instruction-entry channel --------------------------------------

test('instruction fallback syncs the advisory entry before prompts and removes it when current', async (t) => {
  const { work, clone } = await makeRepoPair(t);
  await commitAndPush(work, 'b.txt');
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  const stale = stateFileFor([
    { name: 'repo', label: '~/repo', branch: 'master', state: 'behind', ahead: 0, behind: 1 },
  ]);
  const { hooks, entries, entryCalls, disposed, check } = await setupNative(t, {
    repos: stale.repos,
    options: { repos: [target] },
    ctxOptions: { rejectStep: true },
  });

  assert.equal(hooks['experimental.step'], undefined);
  assert.equal(typeof hooks.prompt, 'function');
  assert.match(ADVISORY_KEY, /^[a-z0-9][a-z0-9._-]*$/);
  assert.ok(!ADVISORY_KEY.includes('/'));

  const first = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(first);
  assert.equal(first.prompt.text, 'hello', 'visible prompt text is untouched');
  assert.equal(countOps(entryCalls, 'put', 's1'), 1);
  assert.equal(countOps(entryCalls, 'list', 's1'), 1);
  const firstValue = entries.get('s1').get(ADVISORY_KEY);
  assert.match(firstValue, /^<c4f-update-check>/);
  assert.match(firstValue, /1 commit\(s\) behind origin\/master/);

  await hooks.prompt({ sessionID: 's1', prompt: { text: 'again' } });
  assert.equal(countOps(entryCalls, 'put', 's1'), 1, 'same signature does not rewrite the entry');
  assert.equal(countOps(entryCalls, 'list', 's1'), 1, 'list is never repeated per prompt');

  await hooks.prompt({ sessionID: 's2', prompt: { text: 'hi' } });
  assert.equal(countOps(entryCalls, 'put', 's2'), 1, 'each session gets its own entry');

  await commitAndPush(work, 'c.txt');
  await check.refresh();
  assert.equal(check.state().repos[0].behind, 2);
  await hooks.prompt({ sessionID: 's1', prompt: { text: 'update?' } });
  assert.equal(countOps(entryCalls, 'put', 's1'), 2, 'signature change updates the entry');
  assert.equal(countOps(entryCalls, 'list', 's1'), 1, 'signature change does not list again');
  assert.match(entries.get('s1').get(ADVISORY_KEY), /2 commit\(s\) behind origin\/master/);

  await git(clone, 'pull', '--quiet', '--ff-only');
  await check.refresh();
  assert.equal(check.state().repos[0].state, 'up-to-date');
  await hooks.prompt({ sessionID: 's1', prompt: { text: 'done' } });
  assert.equal(entries.get('s1').has(ADVISORY_KEY), false, 'stale advisory is removed when current');
  assert.equal(countOps(entryCalls, 'remove', 's1'), 1);

  await hooks.prompt({ sessionID: 's2', prompt: { text: 'done too' } });
  assert.equal(entries.get('s2').has(ADVISORY_KEY), false);
  assert.equal(countOps(entryCalls, 'remove', 's2'), 1);

  await commitAndPush(work, 'd.txt');
  await check.refresh();
  assert.equal(check.state().repos[0].behind, 1);
  await hooks.prompt({ sessionID: 's1', prompt: { text: 'again' } });
  assert.equal(entries.get('s1').has(ADVISORY_KEY), true, 'same signature re-enters after removal');
  assert.equal(countOps(entryCalls, 'put', 's1'), 3);

  await check.dispose();
  assert.deepEqual(disposed, ['prompt']);
});

test('current state with no prior entry: five prompts make zero list/remove/put calls', async (t) => {
  const { hooks, entryCalls } = await setupNative(t, {
    repos: current.repos,
    ctxOptions: { rejectStep: true },
  });

  for (let index = 0; index < 5; index += 1) {
    const event = { sessionID: `s${index}`, prompt: { text: 'hello' } };
    await hooks.prompt(event);
    assert.equal(event.prompt.text, 'hello');
  }
  assert.equal(countOps(entryCalls, 'list'), 0);
  assert.equal(countOps(entryCalls, 'remove'), 0);
  assert.equal(countOps(entryCalls, 'put'), 0);
});

test('list-less entry API removes only after our put, exactly once', async (t) => {
  const { work, clone } = await makeRepoPair(t);
  await commitAndPush(work, 'b.txt');
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  const stale = stateFileFor([
    { name: 'repo', label: '~/repo', branch: 'master', state: 'behind', ahead: 0, behind: 1 },
  ]);
  const { hooks, entries, entryCalls, check } = await setupNative(t, {
    repos: stale.repos,
    options: { repos: [target] },
    ctxOptions: { rejectStep: true, noList: true },
  });

  const prompt = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(prompt);
  assert.equal(countOps(entryCalls, 'list'), 0, 'no list method is ever called');
  assert.equal(countOps(entryCalls, 'put', 's1'), 1);
  assert.equal(countOps(entryCalls, 'remove', 's1'), 0);
  assert.equal(entries.get('s1').has(ADVISORY_KEY), true);

  await hooks.prompt({ sessionID: 's2', prompt: { text: 'current too' } });
  assert.equal(countOps(entryCalls, 'remove', 's2'), 0, 'no remove for sessions that never wrote an entry');

  await git(clone, 'pull', '--quiet', '--ff-only');
  await check.refresh();
  await hooks.prompt({ sessionID: 's1', prompt: { text: 'done' } });
  assert.equal(countOps(entryCalls, 'remove', 's1'), 1);
  assert.equal(entries.get('s1').has(ADVISORY_KEY), false);

  await hooks.prompt({ sessionID: 's1', prompt: { text: 'done again' } });
  assert.equal(countOps(entryCalls, 'remove', 's1'), 1, 'remove happens exactly once');
  assert.equal(countOps(entryCalls, 'list'), 0);
});

test('concurrent prompts for the same fresh session collapse to one list/put (single-flight)', async (t) => {
  const { hooks, entryCalls } = await setupNative(t, {
    ctxOptions: { rejectStep: true, delayMs: 25 },
  });

  const first = { sessionID: 's1', prompt: { text: 'one' } };
  const second = { sessionID: 's1', prompt: { text: 'two' } };
  await Promise.all([hooks.prompt(first), hooks.prompt(second)]);
  assert.equal(countOps(entryCalls, 'list', 's1'), 1);
  assert.equal(countOps(entryCalls, 'put', 's1'), 1);
  assert.equal(first.prompt.text, 'one');
  assert.equal(second.prompt.text, 'two');
});

test('instruction fallback latches entry API failures and falls back to prompt', async (t) => {
  const pending = await setupNative(t, {
    ctxOptions: {
      rejectStep: true,
      fail: { list: new Error('list failed'), put: new Error('put failed'), remove: new Error('remove failed') },
    },
  });
  const pendingEvent = { sessionID: 's1', prompt: { text: 'hello' } };
  await assert.doesNotReject(async () => {
    await pending.hooks.prompt(pendingEvent);
  });
  assert.match(pendingEvent.prompt.text, /^hello\n\n<c4f-update-check>/);
  assert.equal(pending.check.capabilities.instructions.state(), 'unsupported');
  assert.equal(countOps(pending.entryCalls, 'list', 's1'), 1);
  assert.equal(countOps(pending.entryCalls, 'put'), 0);
  assert.equal(countOps(pending.entryCalls, 'remove'), 0);

  const again = { sessionID: 's1', prompt: { text: 'again' } };
  await pending.hooks.prompt(again);
  assert.equal(again.prompt.text, 'again', 'one advisory per session');
  const other = { sessionID: 's2', prompt: { text: 'other' } };
  await pending.hooks.prompt(other);
  assert.match(other.prompt.text, /<c4f-update-check>/, 'other sessions still get prompt fallback');
  assert.equal(countOps(pending.entryCalls, 'list'), 1, 'failed entry API is not hammered');
  assert.equal(typeof pending.check.dispose, 'function');

  const clear = await setupNative(t, {
    repos: current.repos,
    ctxOptions: { rejectStep: true },
  });
  const cleanEvent = { sessionID: 's1', prompt: { text: 'still fine' } };
  await assert.doesNotReject(async () => {
    await clear.hooks.prompt(cleanEvent);
  });
  assert.equal(cleanEvent.prompt.text, 'still fine');
  assert.equal(countOps(clear.entryCalls, 'list'), 0);
  assert.equal(countOps(clear.entryCalls, 'remove'), 0);
});

test('degrades to probe-only when hook registration is rejected', async (t) => {
  const { check, hooks } = await setupNative(t, { ctxOptions: { hookError: true } });
  assert.deepEqual(hooks, {});
  assert.equal(check.state().repos[0].state, 'behind');
  await assert.doesNotReject(() => check.dispose());
});

// --- experimental API degradation ------------------------------------------

test('accepted step hook that never runs leaves prompt fallback active', async (t) => {
  const { hooks } = await setup(t);
  assert.equal(typeof hooks['experimental.step'], 'function');
  assert.equal(typeof hooks.prompt, 'function');

  const first = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(first);
  assert.match(first.prompt.text, /^hello\n\n<c4f-update-check>/);

  const second = { sessionID: 's1', prompt: { text: 'again' } };
  await hooks.prompt(second);
  assert.equal(second.prompt.text, 'again', 'prompt fallback stays idempotent');
});

test('accepted step hook that never runs falls back to instruction entries', async (t) => {
  const { hooks, entries, entryCalls } = await setupNative(t);

  const event = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(event);
  assert.equal(event.prompt.text, 'hello');
  assert.equal(countOps(entryCalls, 'put', 's1'), 1);
  assert.match(entries.get('s1').get(ADVISORY_KEY), /^<c4f-update-check>/);
});

test('rejected experimental.step registration falls back without throwing and latches unsupported', async (t) => {
  const stateFile = await stateFileWith(t);
  const hooks = {};
  const disposed = [];
  const ctx = {
    env: {},
    session: {
      hook(name, callback) {
        if (name === 'experimental.step') {
          return Promise.reject(new Error('unsupported hook'));
        }
        hooks[name] = callback;
        return Promise.resolve({
          dispose: async () => {
            delete hooks[name];
            disposed.push(name);
          },
        });
      },
    },
  };
  const check = await run(ctx, { stateFile, ttlMs: 60_000 });
  await check.ready;
  t.after(() => check.dispose());

  assert.equal(hooks['experimental.step'], undefined);
  assert.equal(typeof hooks.prompt, 'function');
  assert.equal(check.capabilities.step.state(), 'unsupported');
  assert.equal(check.capabilities.step.reason(), 'registration-rejected');
  assert.equal(check.capabilities.instructions.state(), 'unsupported');

  const event = { sessionID: 's1', prompt: { text: 'hello' } };
  await assert.doesNotReject(async () => {
    await hooks.prompt(event);
  });
  assert.match(event.prompt.text, /^hello\n\n<c4f-update-check>/);

  await assert.doesNotReject(() => check.dispose());
  assert.deepEqual(disposed, ['prompt']);
  await assert.doesNotReject(() => check.dispose());
});

test('hook registration returning undefined disposes safely and idempotently', async (t) => {
  const stateFile = await stateFileWith(t);
  const hooks = {};
  const ctx = {
    env: {},
    session: {
      hook(name, callback) {
        hooks[name] = callback;
        return undefined;
      },
    },
  };
  const check = await run(ctx, { stateFile, ttlMs: 60_000 });
  await check.ready;
  assert.equal(typeof hooks['experimental.step'], 'function');
  assert.equal(typeof hooks.prompt, 'function');
  await assert.doesNotReject(() => check.dispose());
  await assert.doesNotReject(() => check.dispose());
});

test('entry.put failures latch the entry API and fall back to prompt', async (t) => {
  const cases = [
    ['rejected', { fail: { put: new Error('put rejected') } }],
    ['synchronous throw', { failSync: { put: new Error('put threw') } }],
  ];
  for (const [label, ctxOptions] of cases) {
    const native = await setupNative(t, { ctxOptions });
    const first = { sessionID: 's1', prompt: { text: 'hello' } };
    await assert.doesNotReject(async () => {
      await native.hooks.prompt(first);
    }, label);
    assert.match(first.prompt.text, /^hello\n\n<c4f-update-check>/, label);
    assert.equal(native.check.capabilities.instructions.state(), 'unsupported', label);
    assert.equal(countOps(native.entryCalls, 'put', 's1'), 1, label);

    const second = { sessionID: 's1', prompt: { text: 'again' } };
    await native.hooks.prompt(second);
    assert.equal(second.prompt.text, 'again', `${label}: one advisory per session`);

    const other = { sessionID: 's2', prompt: { text: 'other' } };
    await native.hooks.prompt(other);
    assert.match(other.prompt.text, /<c4f-update-check>/, `${label}: other session still advised`);
    assert.equal(countOps(native.entryCalls, 'put'), 1, `${label}: put is latched`);
    assert.equal(countOps(native.entryCalls, 'list'), 1, `${label}: list is latched too`);
  }
});

test('unexpected entry result shapes are rejected safely and latched', async (t) => {
  const nonArray = await setupNative(t, { ctxOptions: { listResult: { rows: [] } } });
  const a = { sessionID: 's1', prompt: { text: 'hello' } };
  await assert.doesNotReject(async () => {
    await nonArray.hooks.prompt(a);
  });
  assert.match(a.prompt.text, /<c4f-update-check>/);
  assert.equal(nonArray.check.capabilities.instructions.state(), 'unsupported');
  assert.equal(nonArray.check.capabilities.instructions.reason(), 'list-shape');
  assert.equal(countOps(nonArray.entryCalls, 'put'), 0);
  const a2 = { sessionID: 's2', prompt: { text: 'other' } };
  await nonArray.hooks.prompt(a2);
  assert.match(a2.prompt.text, /<c4f-update-check>/);
  assert.equal(countOps(nonArray.entryCalls, 'list'), 1, 'malformed list is latched');

  const badRows = await setupNative(t, { ctxOptions: { listResult: [{ key: 42, value: 'x' }, null] } });
  const b = { sessionID: 's1', prompt: { text: 'hi' } };
  await assert.doesNotReject(async () => {
    await badRows.hooks.prompt(b);
  });
  assert.match(b.prompt.text, /<c4f-update-check>/);
  assert.equal(badRows.check.capabilities.instructions.reason(), 'list-shape');
  assert.equal(countOps(badRows.entryCalls, 'put'), 0);

  const badPut = await setupNative(t, { ctxOptions: { putResult: 42 } });
  const c = { sessionID: 's1', prompt: { text: 'hey' } };
  await assert.doesNotReject(async () => {
    await badPut.hooks.prompt(c);
  });
  assert.match(c.prompt.text, /<c4f-update-check>/);
  assert.equal(badPut.check.capabilities.instructions.reason(), 'put-shape');
  assert.equal(countOps(badPut.entryCalls, 'put'), 1);
  const c2 = { sessionID: 's1', prompt: { text: 'again' } };
  await badPut.hooks.prompt(c2);
  assert.equal(c2.prompt.text, 'again');
  assert.equal(countOps(badPut.entryCalls, 'put'), 1, 'wrong-shape put is latched');

  const { work, clone } = await makeRepoPair(t);
  await commitAndPush(work, 'b.txt');
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  const stale = stateFileFor([
    { name: 'repo', label: '~/repo', branch: 'master', state: 'behind', ahead: 0, behind: 1 },
  ]);
  const badRemove = await setupNative(t, {
    repos: stale.repos,
    options: { repos: [target] },
    ctxOptions: { rejectStep: true, removeResult: 'unexpected' },
  });
  const d0 = { sessionID: 's1', prompt: { text: 'behind' } };
  await badRemove.hooks.prompt(d0);
  assert.equal(countOps(badRemove.entryCalls, 'put', 's1'), 1);
  await git(clone, 'pull', '--quiet', '--ff-only');
  await badRemove.check.refresh();
  const d = { sessionID: 's1', prompt: { text: 'current' } };
  await assert.doesNotReject(async () => {
    await badRemove.hooks.prompt(d);
  });
  assert.equal(d.prompt.text, 'current');
  assert.equal(badRemove.check.capabilities.instructions.reason(), 'remove-shape');
  assert.equal(countOps(badRemove.entryCalls, 'remove'), 1);
  const d2 = { sessionID: 's1', prompt: { text: 'still current' } };
  await badRemove.hooks.prompt(d2);
  assert.equal(countOps(badRemove.entryCalls, 'remove'), 1, 'wrong-shape remove is latched');
});

test('malformed events and sessionless states do not throw', async (t) => {
  const native = await setupNative(t);
  await assert.doesNotReject(async () => {
    await native.hooks['experimental.step'](undefined);
    await native.hooks['experimental.step'](null);
    await native.hooks['experimental.step']({});
    await native.hooks['experimental.step']({ sessionID: 's1', first: 'yes', messages: [] });
    await native.hooks['experimental.step']({ sessionID: 's1', first: true, messages: 'nope' });
    await native.hooks['experimental.step']({ sessionID: 42, first: true, messages: [] });
    await native.hooks['experimental.step']({ session: { id: null }, first: true, messages: [] });
    await native.hooks['experimental.step']({
      sessionID: 's1',
      first: true,
      messages: Object.freeze([]),
    });
  });
  assert.equal(countOps(native.entryCalls, 'put'), 0, 'malformed step events never touch instructions');

  const legacy = await setup(t);
  await assert.doesNotReject(async () => {
    await legacy.hooks.prompt(undefined);
    await legacy.hooks.prompt(null);
    await legacy.hooks.prompt({});
    await legacy.hooks.prompt({ prompt: { text: 'sessionless' } });
    await legacy.hooks.prompt({ sessionID: 's-empty', prompt: null });
    await legacy.hooks.prompt({ sessionID: 's-empty', prompt: { text: 42 } });
    await legacy.hooks.prompt({ sessionID: 's-empty', prompt: [] });
    await legacy.hooks.prompt({ sessionID: 42, prompt: { text: 'numeric session' } });
    await legacy.hooks.prompt({ session: { id: null }, prompt: { text: 'null session' } });
    await legacy.hooks.prompt({ sessionID: 's-frozen', prompt: Object.freeze({ text: 'frozen' }) });
  });
});

test('step liveness disables fallback only for the session where step actually ran', async (t) => {
  const { work, clone } = await makeRepoPair(t);
  await commitAndPush(work, 'b.txt');
  const target = { name: 'repo', role: 'main', path: clone, branch: 'master' };
  const stale = stateFileFor([
    { name: 'repo', label: '~/repo', branch: 'master', state: 'behind', ahead: 0, behind: 1 },
  ]);
  const native = await setupNative(t, { repos: stale.repos, options: { repos: [target] } });

  const stepEvent = { sessionID: 's1', first: true, messages: [] };
  await native.hooks['experimental.step'](stepEvent);
  assert.equal(stepEvent.messages.length, 1);

  await commitAndPush(work, 'c.txt');
  await native.check.refresh();
  assert.equal(native.check.state().repos[0].behind, 2);

  const alivePrompt = { sessionID: 's1', prompt: { text: 'hello' } };
  await native.hooks.prompt(alivePrompt);
  assert.equal(alivePrompt.prompt.text, 'hello', 'step-live session is owned by the hidden channel');
  assert.equal(countOps(native.entryCalls, 'put', 's1'), 0);
  assert.equal(countOps(native.entryCalls, 'list', 's1'), 0);

  const fallbackPrompt = { sessionID: 's2', prompt: { text: 'hi' } };
  await native.hooks.prompt(fallbackPrompt);
  assert.equal(fallbackPrompt.prompt.text, 'hi');
  assert.equal(countOps(native.entryCalls, 'put', 's2'), 1, 'session without step liveness still gets fallback');
  assert.match(native.entries.get('s2').get(ADVISORY_KEY), /2 commit\(s\) behind origin\/master/);

  const nextStep = { sessionID: 's1', first: true, messages: [] };
  await native.hooks['experimental.step'](nextStep);
  assert.equal(nextStep.messages.length, 1, 'step channel remains responsible for s1');
});

test('native step that genuinely runs owns the session without prompt rewrite or instruction mutation', async (t) => {
  const native = await setupNative(t);
  const stepEvent = { sessionID: 's1', first: true, messages: [] };
  await native.hooks['experimental.step'](stepEvent);
  assert.equal(stepEvent.messages.length, 1);
  assert.deepEqual(stepEvent.messages[0].metadata, {
    [ADVISORY_KEY]: 'c4f-opencode-config:behind:3',
  });

  const promptEvent = { sessionID: 's1', prompt: { text: 'visible prompt' } };
  await native.hooks.prompt(promptEvent);
  assert.equal(promptEvent.prompt.text, 'visible prompt');
  assert.equal(countOps(native.entryCalls, 'put'), 0);
  assert.equal(countOps(native.entryCalls, 'list'), 0);
  assert.equal(countOps(native.entryCalls, 'remove'), 0);
});

test('fallback stays independent of experimental APIs, handles sync registration throw, and is idempotent', async (t) => {
  const stateFile = await stateFileWith(t);
  const hooks = {};
  const ctx = {
    env: {},
    session: {
      hook(name, callback) {
        if (name === 'experimental.step') throw new Error('sync unsupported');
        hooks[name] = callback;
        return { dispose() {} };
      },
    },
  };
  const check = await run(ctx, { stateFile, ttlMs: 60_000 });
  await check.ready;
  t.after(() => check.dispose());

  assert.equal(typeof hooks.prompt, 'function');
  assert.equal(hooks['experimental.step'], undefined);
  assert.equal(check.capabilities.step.state(), 'unsupported');
  assert.equal(check.capabilities.step.reason(), 'registration-threw');
  assert.equal(check.capabilities.instructions.state(), 'unsupported');

  const first = { sessionID: 's1', prompt: { text: 'hello' } };
  await hooks.prompt(first);
  assert.match(first.prompt.text, /^hello\n\n<c4f-update-check>/);
  const second = { sessionID: 's1', prompt: { text: 'again' } };
  await hooks.prompt(second);
  assert.equal(second.prompt.text, 'again', 'one advisory per session');
  const marked = { sessionID: 's2', prompt: { text: 'hello\n\n<c4f-update-check>old</c4f-update-check>' } };
  await hooks.prompt(marked);
  assert.equal(marked.prompt.text, 'hello\n\n<c4f-update-check>old</c4f-update-check>', 'marker keeps retries idempotent');
  const fresh = { sessionID: 's3', prompt: { text: 'yo' } };
  await hooks.prompt(fresh);
  assert.match(fresh.prompt.text, /<c4f-update-check>/, 'another session is advised');
});

test('missing hook API degrades to probe-only without throwing', async (t) => {
  const stateFile = await stateFileWith(t);
  const check = await run({ env: {} }, { stateFile, ttlMs: 60_000 });
  await check.ready;
  t.after(() => check.dispose());
  assert.equal(check.state().repos[0].state, 'behind');
  assert.equal(check.capabilities.step.state(), 'unsupported');
  assert.equal(check.capabilities.prompt.state(), 'unsupported');
  assert.equal(check.capabilities.instructions.state(), 'unsupported');
  await assert.doesNotReject(() => check.dispose());

  const noSession = await run({ env: {}, session: {} }, { stateFile, ttlMs: 60_000 });
  await noSession.ready;
  t.after(() => noSession.dispose());
  assert.equal(noSession.state().repos[0].state, 'behind');
});

// --- agent / parent gating (UC-2) ------------------------------------------

test('nine leaf agents, parentID sessions, and excluded agents receive zero advisory and entry operations', async (t) => {
  const sessions = { main: { agent: 'build' }, child: { parentID: 'ses_parent', agent: 'build' } };
  for (const leaf of LEAF_AGENT_IDS) {
    sessions[`leaf:${leaf}`] = { agent: leaf };
    sessions[`child:${leaf}`] = { parentID: 'ses_parent', agent: leaf };
  }
  const native = await setupNative(t, { ctxOptions: { sessions } });

  for (const key of Object.keys(sessions)) {
    if (key === 'main') continue;
    const prompt = { sessionID: key, prompt: { text: `hello ${key}` } };
    await native.hooks.prompt(prompt);
    assert.equal(prompt.prompt.text, `hello ${key}`, `${key}: prompt untouched`);
    const step = { sessionID: key, first: true, messages: [] };
    await native.hooks['experimental.step'](step);
    assert.equal(step.messages.length, 0, `${key}: no step reminder`);
  }
  assert.equal(countOps(native.entryCalls, 'list'), 0);
  assert.equal(countOps(native.entryCalls, 'put'), 0);
  assert.equal(countOps(native.entryCalls, 'remove'), 0);

  const mainPrompt = { sessionID: 'main', prompt: { text: 'hello main' } };
  await native.hooks.prompt(mainPrompt);
  assert.equal(mainPrompt.prompt.text, 'hello main');
  assert.equal(countOps(native.entryCalls, 'put', 'main'), 1, 'main session gets one advisory');
  const unknownPrompt = { sessionID: 'unknown', prompt: { text: 'unknown session' } };
  await native.hooks.prompt(unknownPrompt);
  assert.equal(countOps(native.entryCalls, 'put', 'unknown'), 1, 'unknown session metadata defaults eligible');
});

test('missing session.get defaults to eligible and records a diagnostic once', async (t) => {
  const { hooks, check, entryCalls } = await setupNative(t);
  for (let index = 0; index < 3; index += 1) {
    await hooks.prompt({ sessionID: `s${index}`, prompt: { text: 'hello' } });
  }
  assert.equal(countOps(entryCalls, 'put'), 3, 'all sessions remain eligible without session.get');
  const diagnostics = check.diagnostics().filter((entry) => entry.code === 'session-get-unavailable');
  assert.equal(diagnostics.length, 1);
});

test('transient session.get failure is not cached as permanently eligible', async (t) => {
  let calls = 0;
  const sessions = () => {
    calls += 1;
    if (calls === 1) throw new Error('transient session lookup failure');
    return { agent: 'slaves/builder/worker' };
  };
  const { hooks, entryCalls, check } = await setupNative(t, { ctxOptions: { sessions } });
  const prompt = { sessionID: 'leaf-transient', prompt: { text: 'hello' } };
  await hooks.prompt(prompt);
  assert.equal(calls, 1);
  const step = { sessionID: 'leaf-transient', first: true, messages: [] };
  await hooks['experimental.step'](step);
  assert.equal(calls, 2, 'eligibility must be re-resolved after a transient failure');
  assert.equal(step.messages.length, 0, 'leaf session is gated once session.get recovers');
  const diagnostics = check.diagnostics().filter((entry) => entry.code === 'session-get-failed');
  assert.equal(diagnostics.length, 1, 'transient failure diagnostic is recorded once');
  assert.ok(entryCalls.length >= 1);
});

test('eligibility options includeSubagents/agents/excludeAgents and not-installed gating', async (t) => {
  const sessions = {
    main: { agent: 'build' },
    child: { parentID: 'p1', agent: 'build' },
    leaf: { agent: 'slaves/builder/worker' },
    other: { agent: 'review' },
    excluded: { agent: 'forbidden' },
  };
  const notInstalled = [{ name: 'missing', label: '~/missing', branch: 'master', state: 'not-installed' }];

  const include = await setupNative(t, {
    repos: notInstalled,
    options: { includeSubagents: true },
    ctxOptions: { rejectStep: true, sessions },
  });
  const childPrompt = { sessionID: 'child', prompt: { text: 'hello' } };
  await include.hooks.prompt(childPrompt);
  assert.equal(countOps(include.entryCalls, 'put', 'child'), 1, 'includeSubagents opts in subagents');
  const leafPrompt = { sessionID: 'leaf', prompt: { text: 'hello' } };
  await include.hooks.prompt(leafPrompt);
  assert.equal(countOps(include.entryCalls, 'put', 'leaf'), 1, 'includeSubagents opts in leaves');

  const allow = await setupNative(t, {
    repos: notInstalled,
    options: { agents: ['build'] },
    ctxOptions: { rejectStep: true, sessions },
  });
  await allow.hooks.prompt({ sessionID: 'main', prompt: { text: 'hello' } });
  assert.equal(countOps(allow.entryCalls, 'put', 'main'), 1);
  await allow.hooks.prompt({ sessionID: 'other', prompt: { text: 'hello' } });
  assert.equal(countOps(allow.entryCalls, 'put', 'other'), 0, 'agent outside allowlist is skipped');

  const exclude = await setupNative(t, {
    repos: notInstalled,
    options: { excludeAgents: ['forbidden'] },
    ctxOptions: { rejectStep: true, sessions },
  });
  await exclude.hooks.prompt({ sessionID: 'excluded', prompt: { text: 'hello' } });
  assert.equal(countOps(exclude.entryCalls, 'put', 'excluded'), 0, 'excluded agent is skipped');
});

// --- scheduler, initialization, and disabled behavior ----------------------

test('returns cached state after ready and explicit refresh updates configured repos', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-update-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify({
    version: 1,
    checkedAt: 1,
    repos: [{ name: 'stale', state: 'up-to-date' }],
  }));

  const { ctx } = mockCtx();
  const check = await run(ctx, {
    stateFile,
    ttlMs: 60_000,
    repos: [{ name: 'custom', role: 'main', path: join(dir, 'missing'), branch: 'master' }],
  });
  t.after(() => check.dispose());
  assert.equal(check.state(), undefined, 'hooks are registered before state load');
  await check.ready;
  assert.equal(check.state().repos[0].name, 'stale');
  await check.refresh();

  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(state.repos[0].name, 'custom');
  assert.equal(state.repos[0].state, 'not-installed');
  assert.equal(check.state().repos[0].name, 'custom');
});

test('schedules from cache age on activity and stops after dispose', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-update-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  const ttlMs = 200;
  await writeFile(stateFile, JSON.stringify({
    version: 1,
    checkedAt: Date.now() - 100,
    repos: [{ name: 'stale', state: 'up-to-date' }],
  }));

  const { ctx, hooks } = mockCtx();
  const check = await run(ctx, {
    stateFile,
    ttlMs,
    repos: [{ name: 'custom', role: 'main', path: join(dir, 'missing'), branch: 'master' }],
  });
  t.after(() => check.dispose());
  await check.ready;

  assert.equal(check.state().repos[0].name, 'stale');
  // Eligible hook activity enables the immediate refresh path.
  await hooks.prompt({ sessionID: 's1', prompt: { text: 'hello' } });
  await waitFor(async () => {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    return state.repos[0]?.name === 'custom';
  }, 160);

  await check.dispose();
  const written = JSON.parse(await readFile(stateFile, 'utf8')).checkedAt;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).checkedAt, written);
});

test('dispose before background initialization settles ignores late init and stays idempotent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-update-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify(behind));
  const { ctx, hooks } = mockCtx();
  const check = await run(ctx, { stateFile, ttlMs: 60_000 });
  assert.equal(typeof hooks.prompt, 'function', 'hooks register synchronously');
  await check.dispose();
  await check.ready;
  await assert.doesNotReject(() => check.dispose());
});

test('disabled by env or option writes nothing and registers no hook', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-update-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');

  const off = mockCtx();
  const check = await run(off.ctx, { enabled: false, stateFile });
  t.after(() => check.dispose());
  await check.ready;
  assert.equal(check.state(), undefined);
  assert.equal(check.id, 'update-check');
  assert.deepEqual(off.hooks, {});
  await check.refresh();
  await assert.rejects(readFile(stateFile, 'utf8'));

  for (const value of ['0', 'false', 'off', 'NO']) {
    const env = mockCtx({ C4F_UPDATE_CHECK: value });
    const fromEnv = await run(env.ctx, { stateFile });
    t.after(() => fromEnv.dispose());
    await fromEnv.ready;
    assert.equal(fromEnv.state(), undefined, `env ${value} disables`);
    assert.deepEqual(env.hooks, {}, `env ${value} registers no hook`);
    await assert.rejects(readFile(stateFile, 'utf8'));
  }

  const enabledTrue = mockCtx({ C4F_UPDATE_CHECK: 'true' });
  const fromTrue = await run(enabledTrue.ctx, { stateFile });
  await fromTrue.ready;
  t.after(() => fromTrue.dispose());
  assert.equal(typeof enabledTrue.hooks.prompt, 'function');

  const nativeOff = mockNativeCtx();
  const nativeCheck = await run(nativeOff.ctx, { enabled: false, stateFile });
  t.after(() => nativeCheck.dispose());
  await nativeCheck.ready;
  assert.deepEqual(nativeOff.hooks, {});
  assert.deepEqual(nativeOff.entryCalls, []);
});
