#!/usr/bin/env node
/**
 * Local Swarm Issue UI launcher.
 *
 * Starts the loopback-only HTTP server against the repository's swarm board
 * database using a lightweight non-host runtime stub. Board reads, status,
 * task triage, review, and landing work without an active OpenCode plugin
 * session; waking live peers still requires the running OpenCode service.
 *
 * Zero external dependencies (Node built-ins only).
 */

import process from 'node:process';
import path from 'node:path';
import { createSwarmContainer } from '../src/modules/swarm/bootstrap/container.js';
import { resolveSharedRoot } from '../src/modules/swarm/adapters/workspace-git/workspace.js';
import { startIssueUiServer } from '../src/modules/swarm/adapters/issue-ui/server.js';
import { BusError } from '../src/modules/swarm/contract/domain-errors.js';

const DEFAULT_PORT = 4098;
const HOST_SERVICE_NOTICE =
  'Live peer waking requires the running OpenCode service; without it, board read/status/triage/land stay available locally.';

const VERIFY_PRESETS = Object.freeze({
  'npm-test': ['npm', 'test'],
});

const USAGE = `Usage: swarm-ui [options]

Options:
  --root <dir>          Repository/shared root to serve (default: current directory)
  --port <port>         Loopback port to bind (default: ${DEFAULT_PORT})
  --strict-port         Fail if the requested port is in use (default: increment)
  --verify <spec>       Allowlisted verify preset (npm-test) or JSON array, e.g. '["npm","test"]'
  -h, --help            Show this help

The server binds exclusively to 127.0.0.1 and prints a one-time session token.`;

function fail(message) {
  const err = new Error(message);
  err.cli = true;
  throw err;
}

function parsePort(raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail(`Invalid --port value: ${raw}`);
  }
  return port;
}

function parseVerify(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    fail('--verify requires a preset name or JSON array');
  }
  const trimmed = raw.trim();
  if (Object.hasOwn(VERIFY_PRESETS, trimmed)) {
    return [...VERIFY_PRESETS[trimmed]];
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    fail('--verify must be an allowlisted preset or a JSON string array');
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    fail('--verify JSON must be a non-empty array of strings');
  }
  const command = parsed.map((part) => {
    if (typeof part !== 'string' || part.length === 0 || part.length > 4096) {
      fail('--verify arguments must be non-empty strings');
    }
    if (/[\0\r\n]/.test(part)) {
      fail('--verify arguments must not contain control characters');
    }
    return part;
  });
  if (!/^[A-Za-z0-9._-]+$/.test(command[0])) {
    fail('--verify command name must be a plain executable name');
  }
  return command;
}

function parseArgs(argv) {
  const options = {
    root: process.cwd(),
    port: DEFAULT_PORT,
    strictPort: false,
    verify: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '--strict-port') {
      options.strictPort = true;
    } else if (arg === '--root') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail('--root requires a directory');
      options.root = value;
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (value.length === 0) fail('--root requires a directory');
      options.root = value;
    } else if (arg === '--port') {
      const value = argv[i + 1];
      if (value === undefined) fail('--port requires a number');
      options.port = parsePort(value);
      i += 1;
    } else if (arg.startsWith('--port=')) {
      options.port = parsePort(arg.slice('--port='.length));
    } else if (arg === '--verify') {
      const value = argv[i + 1];
      if (value === undefined) fail('--verify requires a preset or JSON array');
      options.verify = parseVerify(value);
      i += 1;
    } else if (arg.startsWith('--verify=')) {
      options.verify = parseVerify(arg.slice('--verify='.length));
    } else {
      fail(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function createStubRuntime() {
  return {
    async createPeerSession() {
      throw new BusError('DELIVERY_FAILED', {
        message: 'Creating peer sessions requires the running OpenCode host service',
        action: 'createPeerSession',
      });
    },
    async briefPeer() {
      throw new BusError('DELIVERY_FAILED', {
        message: 'Briefing peers requires the running OpenCode host service',
        action: 'briefPeer',
      });
    },
    async wakeMember() {
      throw new BusError('DELIVERY_FAILED', {
        message: 'Waking live peers requires the running OpenCode host service',
        action: 'wakeMember',
      });
    },
    async sendPrompt() {
      throw new BusError('DELIVERY_FAILED', {
        message: 'Prompting peers requires the running OpenCode host service',
        action: 'sendPrompt',
      });
    },
    async interruptTurn() {
      return undefined;
    },
    async resolveModel() {
      return undefined;
    },
    async switchModel() {
      throw new BusError('DELIVERY_FAILED', {
        message: 'Switching peer models requires the running OpenCode host service',
        action: 'switchModel',
      });
    },
    async listModels() {
      return [];
    },
    async listAgents() {
      return [];
    },
    async listPrimaryAgents() {
      return [];
    },
    peekPrimaryAgents() {
      return [];
    },
    hasFreshPrimaryAgents() {
      return false;
    },
    async resolveAgentId(requested) {
      return requested;
    },
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${USAGE}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  process.stdout.write(`${HOST_SERVICE_NOTICE}\n`);

  const sharedRoot = await resolveSharedRoot(options.root);
  const workspaceRoot = path.join(sharedRoot, 'local', 'agents', 'worktrees');
  const container = createSwarmContainer({
    rootDir: sharedRoot,
    stateRoot: sharedRoot,
    workspaceRoot,
    runtime: createStubRuntime(),
    ...(options.verify
      ? { verify: options.verify, verifyCommand: options.verify }
      : {}),
  });

  if (
    typeof container.boardService.taskEvents !== 'function'
    && container.backend
    && typeof container.backend.tasks === 'function'
  ) {
    container.boardService.taskEvents = (space, _caller, id) => (
      container.backend.tasks(space).events(id)
    );
  }

  let verifyCommand = options.verify;
  if (
    verifyCommand
    && typeof container.workspaceManager?.validateVerifyCommand === 'function'
  ) {
    const validated = container.workspaceManager.validateVerifyCommand(verifyCommand);
    if (Array.isArray(validated)) verifyCommand = validated;
  }
  if (verifyCommand) {
    if (typeof container.boardService?.setVerifyCommand === 'function') {
      container.boardService.setVerifyCommand(verifyCommand);
    } else if (container.limits && typeof container.limits === 'object') {
      container.limits.verifyCommand = verifyCommand;
    }
  }

  const envToken = typeof process.env.C4F_SWARM_UI_TOKEN === 'string'
    ? process.env.C4F_SWARM_UI_TOKEN.trim()
    : '';
  const ui = await startIssueUiServer({
    boardService: container.boardService,
    deliveryPump: container.deliveryPump,
    rootDir: sharedRoot,
    port: options.port,
    strictPort: options.strictPort,
    ...(envToken.length > 0 ? { token: envToken } : {}),
  });

  const boardFile = container.backend && typeof container.backend.file === 'string'
    ? container.backend.file
    : null;
  process.stdout.write([
    `C4F Swarm Issue UI listening on ${ui.url}/`,
    `  loopback-only bind: 127.0.0.1:${ui.port}`,
    `  project root: ${sharedRoot}`,
    ...(boardFile ? [`  board: ${boardFile}`] : []),
    ...(verifyCommand ? [`  verify command: ${JSON.stringify(verifyCommand)}`] : []),
    '',
    'Sign in from the browser with the access token, or POST /api/auth/session {"token":"..."}',
    'to obtain an HttpOnly session cookie and CSRF token. CLI clients may send',
    'Authorization: Bearer <token>.',
  ].join('\n') + '\n');

  if (envToken.length > 0) {
    process.stdout.write('Using access token from C4F_SWARM_UI_TOKEN (not echoed).\n');
  } else {
    process.stdout.write(
      `Access token (shown once; do not share): ${ui.token}\n`,
    );
  }
  process.stdout.write('Press Ctrl+C to stop.\n');

  let stopping = false;
  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`\nReceived ${signal}; shutting down.\n`);
    try {
      await ui.close();
    } catch {
      // best effort
    }
    try {
      container.deliveryPump?.stop?.();
    } catch {
      // best effort
    }
    try {
      container.backend?.close?.();
    } catch {
      // best effort
    }
  }

  process.once('SIGINT', () => {
    shutdown('SIGINT').finally(() => {
      process.exit(0);
    });
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM').finally(() => {
      process.exit(0);
    });
  });
}

main().catch((err) => {
  const message = err && err.message ? err.message : String(err);
  process.stderr.write(`swarm-ui: ${message}\n`);
  process.exitCode = 1;
});
