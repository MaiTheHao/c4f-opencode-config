// Test-local helpers for the opencode-mcp test suite.
// Not a *.test.js file, so node --test does not run it directly.

import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function makeTempEnv(prefix = 'opencode-mcp-test-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const stateDir = join(dir, 'state');
  const env = {
    OPENCODE_MCP_STATE_FILE: join(stateDir, 'mcp-server.json'),
    OPENCODE_SERVICE_STATE_FILE: join(stateDir, 'service.json'),
    OPENCODE_MCP_PORT: '0',
    XDG_STATE_HOME: join(dir, 'xdg'),
  };
  return {
    dir,
    env,
    stateFile: env.OPENCODE_MCP_STATE_FILE,
    serviceStateFile: env.OPENCODE_SERVICE_STATE_FILE,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let ok = false;
    try {
      ok = await predicate();
    } catch {
      ok = false;
    }
    if (ok) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function httpRaw({ port, method = 'GET', path = '/', headers = {}, body = null, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`httpRaw timeout (${method} ${path})`)));
    req.on('error', reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

export function createEventChannel() {
  const queue = [];
  const waiters = [];
  let closed = false;
  const subscriptions = [];

  function push(evt) {
    if (waiters.length) {
      const w = waiters.shift();
      w.resolve({ value: evt, done: false });
    } else {
      queue.push(evt);
    }
  }

  function end() {
    closed = true;
    while (waiters.length) {
      const w = waiters.shift();
      w.resolve({ value: undefined, done: true });
    }
  }

  function subscribeEvents({ types, signal } = {}) {
    const record = { types, aborted: false, ended: false };
    subscriptions.push(record);
    const iterator = {
      async next() {
        if (queue.length) return { value: queue.shift(), done: false };
        if (closed || signal?.aborted) {
          record.ended = true;
          return { value: undefined, done: true };
        }
        return await new Promise((resolve) => {
          const onAbort = () => {
            cleanup();
            record.aborted = true;
            record.ended = true;
            resolve({ value: undefined, done: true });
          };
          const waiter = {
            resolve: (r) => {
              cleanup();
              resolve(r);
            },
          };
          const cleanup = () => {
            if (signal?.removeEventListener) signal.removeEventListener('abort', onAbort);
            const idx = waiters.indexOf(waiter);
            if (idx >= 0) waiters.splice(idx, 1);
          };
          if (signal?.addEventListener) signal.addEventListener('abort', onAbort, { once: true });
          waiters.push(waiter);
        });
      },
      async return() {
        record.ended = true;
        return { value: undefined, done: true };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return iterator;
  }

  return { push, end, subscribeEvents, subscriptions };
}

export function buildCatalogFixture() {
  return {
    directory: null,
    models: [
      {
        ref: 'provA/m1#low,high',
        providerID: 'provA',
        id: 'm1',
        name: 'Model One',
        variants: ['low', 'high'],
      },
      {
        ref: 'provB/m2',
        providerID: 'provB',
        id: 'm2',
        name: 'Model Two',
        variants: [],
      },
    ],
    agents: [
      { id: 'general', name: 'General', mode: 'primary', description: 'General-purpose agent' },
      { id: 'unrestricted', name: 'Unrestricted', mode: 'primary', description: 'No restrictions' },
    ],
    commands: [{ name: 'swarm', description: 'Manage the swarm' }],
    skills: [{ id: 'opencode', name: 'OpenCode', description: 'Delegate to OpenCode' }],
    mcp: [{ name: 'other-mcp', status: 'connected' }],
  };
}

export function createMockBridge(options = {}) {
  const channel = options.channel ?? createEventChannel();
  const calls = [];
  const state = {
    sessions: new Map(),
    sessionsList: [],
    active: {},
    inbox: {},
    messages: {},
    permissions: {},
    sessionSeq: 0,
    messageSeq: 0,
    ...(options.state ?? {}),
  };

  const methods = {
    getServiceInfo: async () =>
      options.serviceInfo ?? {
        url: 'http://127.0.0.1:1',
        password: 'svc-pass',
        pid: 123,
        version: '2.6.5',
      },
    getCatalog: async () => buildCatalogFixture(),
    createSession: async (payload) => {
      const id = `ses_${++state.sessionSeq}`;
      const session = { id, ...payload };
      state.sessions.set(id, session);
      return session;
    },
    promptSession: async () => ({ id: `msg_${++state.messageSeq}`, time: { created: Date.now() } }),
    commandSession: async () => ({ ok: true }),
    switchModel: async () => ({ ok: true }),
    getSession: async (sessionID) => state.sessions.get(sessionID) ?? { id: sessionID },
    listSessions: async () => state.sessionsList,
    getActiveSessions: async () => state.active,
    getInbox: async (sessionID) => state.inbox[sessionID] ?? [],
    getMessages: async (sessionID) => state.messages[sessionID] ?? [],
    interruptSession: async () => ({ ok: true }),
    listPermissions: async (sessionID) =>
      sessionID ? state.permissions[sessionID] ?? [] : Object.values(state.permissions).flat(),
    replyPermission: async () => ({ ok: true }),
    subscribeEvents: (opts = {}) => channel.subscribeEvents(opts),
    apiRequest: async () => null,
  };

  const overrides = options.methods ?? {};
  const bridge = {};
  for (const name of Object.keys(methods)) {
    const impl = overrides[name] ?? methods[name];
    if (name === 'subscribeEvents') {
      bridge[name] = (...args) => {
        calls.push({ method: name, args });
        return impl(...args);
      };
    } else {
      bridge[name] = async (...args) => {
        calls.push({ method: name, args });
        return impl(...args);
      };
    }
  }
  bridge.calls = calls;
  bridge.state = state;
  return { bridge, calls, state, channel };
}

export function idleMessages(sessionID, { outcome = 'succeeded', text = 'Done', time = 9000, error } = {}) {
  const messages = [
    {
      id: `m_idle_${sessionID}`,
      type: 'idle',
      outcome,
      time: { created: time },
      ...(error !== undefined ? { error } : {}),
    },
    {
      id: `m_assistant_${sessionID}`,
      type: 'assistant',
      content: [{ type: 'text', text }],
      time: { created: time - 1000 },
    },
    {
      id: `m_user_${sessionID}`,
      type: 'user',
      content: [{ type: 'text', text: 'user prompt' }],
      time: { created: time - 2000 },
    },
  ];
  return messages;
}

export function makeMockCtx({ initialServers = [] } = {}) {
  const transformCalls = [];
  const disposals = [];
  const entries = new Map(initialServers);
  const editors = [];
  const ctx = {
    options: {},
    mcp: {
      transform: async (cb) => {
        const editor = {
          list: () => [...entries.entries()],
          remove: (name) => {
            entries.delete(name);
            return true;
          },
          get: (name) => entries.get(name),
        };
        editors.push(editor);
        transformCalls.push(cb);
        await cb(editor);
        return {
          dispose: async () => {
            disposals.push(cb);
          },
        };
      },
    },
  };
  return { ctx, entries, transformCalls, disposals, editors };
}

export function parseSseFrames(text) {
  const frames = [];
  const parts = String(text).split(/\r?\n\r?\n/);
  for (const part of parts) {
    const dataLines = [];
    for (const line of part.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const raw = dataLines.join('\n');
    try {
      frames.push(JSON.parse(raw));
    } catch {
      frames.push({ raw });
    }
  }
  return frames;
}
