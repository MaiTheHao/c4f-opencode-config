import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSwarmPlugin } from '../../src/modules/swarm/bootstrap/plugin.js';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';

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

async function initRepo() {
  const repo = await mkdtemp(join(tmpdir(), 'c4f-shared-root-'));
  await git(['init'], repo);
  await git(['config', 'user.name', 'Test User'], repo);
  await git(['config', 'user.email', 'test@example.com'], repo);
  await writeFile(join(repo, 'README.md'), 'hello\n');
  await git(['add', '.'], repo);
  await git(['commit', '-m', 'init'], repo);
  return repo;
}

function createPluginCtx(directory) {
  const hooks = {};
  const tools = [];
  const commands = [];
  const permissionCalls = [];
  const createdSessions = [];
  const prompts = [];
  const ctx = {
    location: { directory },
    permission: {
      assert: async (arg) => {
        permissionCalls.push(arg);
      },
    },
    tool: {
      transform: (callback) => {
        callback({
          add(tool) {
            tools.push(tool);
          },
        });
      },
    },
    command: {
      transform: (callback) => {
        callback({
          add(command) {
            commands.push(command);
          },
        });
      },
    },
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose: async () => {} };
      },
      create: async (args) => {
        createdSessions.push(args);
        return { id: 'ses-peer' };
      },
      prompt: async (args) => {
        prompts.push(args);
      },
      interrupt: async () => {},
    },
    model: {
      list: async () => ({ data: [] }),
    },
    agent: {
      list: async () => ({ data: [] }),
    },
  };
  return { ctx, hooks, tools, commands, permissionCalls, createdSessions, prompts };
}

test('share worktree plugin setup shares main board DB and hooks/tools work', async (t) => {
  const repo = await initRepo();
  let mainCleanup = null;
  let peerCleanup = null;
  t.after(async () => {
    if (peerCleanup) await peerCleanup();
    if (mainCleanup) await mainCleanup();
    await rm(repo, { recursive: true, force: true });
  });

  const main = createPluginCtx(repo);
  const mainPlugin = createSwarmPlugin({ definitions: [] });
  mainCleanup = await mainPlugin.setup(main.ctx);

  const startCommand = main.commands.find((command) => command.name === 'swarm');
  assert.ok(startCommand);
  await startCommand.execute({
    sessionID: 'ses-owner',
    prompt: { text: 'coordinate the work' },
    delivery: 'steer',
  });

  const mainSwarmTool = main.tools.find((tool) => tool.name === 'swarm');
  assert.ok(mainSwarmTool);
  const addResult = await mainSwarmTool.execute(
    { action: 'add', name: 'builder', brief: 'implement the work', workspace: 'share' },
    { sessionID: 'ses-owner' },
  );
  const added = JSON.parse(addResult.content);
  assert.equal(added.peers.length, 1);
  assert.equal(added.peers[0].sessionID, 'ses-peer');
  assert.equal(added.peers[0].workspace, 'share');
  assert.equal(added.workspaceLanding, prompts.WORKSPACE_LANDING_TEXT);

  const worktreePath = added.peers[0].workspacePath;
  assert.equal(typeof worktreePath, 'string');
  const expectedWorktreeRoot = resolve(repo, 'local', 'agents', 'worktrees');
  assert.equal(
    worktreePath.startsWith(`${expectedWorktreeRoot}${sep}`),
    true,
    `unexpected share worktree path ${worktreePath}`,
  );
  assert.equal(main.createdSessions.at(-1).location.directory, worktreePath);
  assert.equal(await pathExists(join(repo, 'local', 'agents', 'swarm_state', 'bus.db')), true);

  const peer = createPluginCtx(worktreePath);
  const peerPlugin = createSwarmPlugin({ definitions: [] });
  peerCleanup = await peerPlugin.setup(peer.ctx);

  const peerPostTool = peer.tools.find((tool) => tool.name === 'post_message');
  const peerReadTool = peer.tools.find((tool) => tool.name === 'read_board');
  assert.ok(peerPostTool);
  assert.ok(peerReadTool);

  const posted = await peerPostTool.execute(
    { text: 'hello from the share worktree' },
    { sessionID: 'ses-peer' },
  );
  const postedPayload = JSON.parse(posted.content);
  assert.equal(typeof postedPayload.seq, 'number');
  assert.equal(peer.permissionCalls.some((call) => (
    call.sessionID === 'ses-peer' && call.action === 'post_message'
  )), true);

  const readResult = await peerReadTool.execute(
    { limit: 20 },
    { sessionID: 'ses-peer' },
  );
  const readPayload = JSON.parse(readResult.content);
  assert.equal(
    readPayload.messages.some((message) => (
      message.from === 'builder' && message.text === 'hello from the share worktree'
    )),
    true,
  );

  const contextEvent = {
    sessionID: 'ses-peer',
    system: [{ type: 'text', text: 'HOST SYSTEM' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'continue' }] }],
  };
  await peer.hooks.context(contextEvent);
  assert.equal(
    contextEvent.system.some((part) => part.text === prompts.swarmSystemPrompt({ role: 'peer' })),
    true,
  );

  assert.equal(
    await pathExists(join(worktreePath, 'local', 'agents', 'swarm_state', 'bus.db')),
    false,
  );
});
