import { loadConfig } from './config.js';
import { startHttpServer } from './http-server.js';
import { createOpenCodeBridge } from './opencode-bridge.js';
import { writeStateFile, removeStateFileIfOwned } from './state-file.js';
import { clearModelCooldowns } from './quota-handler.js';
import { clearAllBackgroundMaxRunTimers } from './wait-engine.js';

const GLOBAL_KEY = Symbol.for('opencode.mcp.server.v1');

function urlMatchesLoopback(rawUrl, port) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  const normalized = rawUrl.trim().replace(/\/+$/, '').toLowerCase();
  const targets = new Set([
    `http://127.0.0.1:${port}/mcp`,
    `http://localhost:${port}/mcp`,
    `http://[::1]:${port}/mcp`,
  ]);
  return targets.has(normalized);
}

function createMcpTransform(state) {
  return (editor) => {
    if (!editor || typeof editor.list !== 'function' || typeof editor.remove !== 'function') {
      return;
    }
    let entries;
    try {
      entries = editor.list();
    } catch {
      return;
    }
    if (!entries) return;
    if (!Array.isArray(entries) && typeof entries[Symbol.iterator] === 'function') {
      entries = Array.from(entries);
    } else if (!Array.isArray(entries) && typeof entries === 'object') {
      entries = Object.entries(entries);
    } else if (!Array.isArray(entries)) {
      return;
    }

    const port = state.httpServer?.port ?? state.config?.port;
    for (const entry of entries) {
      if (!entry) continue;
      let name;
      let cfg;
      if (Array.isArray(entry)) {
        name = entry[0];
        cfg = entry[1];
      } else if (typeof entry === 'string') {
        name = entry;
        cfg = null;
      } else if (typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'name')) {
        name = entry.name;
        cfg = entry.config ?? entry;
      } else {
        continue;
      }
      if (typeof name !== 'string' || !name.trim()) continue;
      const loweredName = name.trim().toLowerCase();
      const rawUrl = typeof cfg === 'string' ? cfg : cfg?.url;
      if (loweredName === 'opencode-mcp' || urlMatchesLoopback(rawUrl, port)) {
        try {
          editor.remove(name);
        } catch {
          // ignore individual removal failures
        }
      }
    }
  };
}

export function getSingleton() {
  const state = globalThis[GLOBAL_KEY];
  return state ?? null;
}

export function getServerInfo() {
  const state = globalThis[GLOBAL_KEY];
  if (!state?.httpServer) return null;
  return {
    url: state.httpServer.url,
    port: state.httpServer.port,
    stateFile: state.stateFilePath,
    pid: process.pid,
  };
}

export async function resetSingletonForTests() {
  try {
    clearModelCooldowns();
  } catch {
    // ignore
  }
  const state = globalThis[GLOBAL_KEY];
  if (!state) return;
  if (globalThis[GLOBAL_KEY] === state) delete globalThis[GLOBAL_KEY];
  try {
    state.eventSub?.abort?.();
  } catch {
    // ignore
  }
  for (const entry of Array.from(state.contexts?.values?.() ?? [])) {
    if (!entry || !entry.active) continue;
    entry.active = false;
    try {
      await entry.disposeTransform?.();
    } catch {
      // ignore
    }
  }
  try {
    state.contexts?.clear?.();
  } catch {
    // ignore
  }
  try {
    state.cleanupFns?.clear?.();
  } catch {
    // ignore
  }
  state.refCount = 0;
  state.startPromise = null;
  try {
    clearAllBackgroundMaxRunTimers();
  } catch {
    // ignore
  }
  const httpServer = state.httpServer;
  state.httpServer = null;
  if (httpServer?.close) {
    try {
      await httpServer.close();
    } catch {
      // ignore
    }
  }
}

export async function activatePlugin(ctx, { env, configOverrides, bridge } = {}) {
  const safeEnv = env ?? process.env;
  let config = loadConfig(ctx, safeEnv);
  if (configOverrides && typeof configOverrides === 'object') {
    config = { ...config, ...configOverrides };
  }

  if (!config.enabled) {
    return async () => {};
  }

  let state = globalThis[GLOBAL_KEY];
  if (!state) {
    state = {
      refCount: 0,
      contexts: new Map(),
      httpServer: null,
      startPromise: null,
      eventSub: null,
      stateFilePath: config.stateFile,
      config,
      bridge: null,
      cleanupFns: new Map(),
    };
    globalThis[GLOBAL_KEY] = state;
  }

  const getContext = () => {
    const first = state.contexts.values().next().value;
    if (first && typeof first === 'object' && 'ctx' in first) return first.ctx;
    if (first !== undefined) return first;
    return ctx;
  };

  const ensureServerStarted = async () => {
    if (state.httpServer && !state.startPromise) return;
    if (state.startPromise) {
      await state.startPromise;
      return;
    }
    const startPromise = (async () => {
      state.config = config;
      state.stateFilePath = config.stateFile;
      state.bridge = bridge ?? createOpenCodeBridge({ ctx, config, env: safeEnv });
      try {
        state.httpServer = await startHttpServer({
          config: state.config,
          bridge: state.bridge,
          getContext,
        });
      } catch (err) {
        if (globalThis[GLOBAL_KEY] === state) delete globalThis[GLOBAL_KEY];
        throw err;
      }

      let serviceInfo = null;
      try {
        if (state.bridge && typeof state.bridge.getServiceInfo === 'function') {
          serviceInfo = await state.bridge.getServiceInfo();
        }
      } catch {
        serviceInfo = null;
      }

      const statePayload = {
        version: 1,
        pid: process.pid,
        url: state.httpServer.url,
        host: '127.0.0.1',
        port: state.httpServer.port,
        token: state.config.token,
        opencodeUrl: serviceInfo?.url ?? null,
        startedAt: new Date().toISOString(),
      };

      try {
        await writeStateFile(state.stateFilePath, statePayload);
      } catch (err) {
        const httpServer = state.httpServer;
        state.httpServer = null;
        try {
          await httpServer?.close?.();
        } catch {
          // ignore
        }
        if (globalThis[GLOBAL_KEY] === state) delete globalThis[GLOBAL_KEY];
        throw err;
      }
    })();
    state.startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (state.startPromise === startPromise) state.startPromise = null;
    }
  };

  await ensureServerStarted();

  let transformRegistration = null;
  if (ctx && ctx.mcp && typeof ctx.mcp.transform === 'function') {
    try {
      transformRegistration = await ctx.mcp.transform(createMcpTransform(state));
    } catch {
      transformRegistration = null;
    }
  }

  let transformDisposed = false;
  const entry = {
    ctx,
    active: true,
    disposeTransform: async () => {
      if (transformDisposed) return;
      transformDisposed = true;
      try {
        await transformRegistration?.dispose?.();
      } catch {
        // ignore
      }
    },
  };

  state.contexts.set(ctx, entry);
  state.cleanupFns.set(ctx, entry);
  state.refCount += 1;

  let cleanupPromise = null;
  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (!entry.active) return;
      entry.active = false;
      try {
        await entry.disposeTransform();
      } catch {
        // ignore
      }
      if (globalThis[GLOBAL_KEY] !== state) return;
      if (state.contexts.get(ctx) === entry) state.contexts.delete(ctx);
      if (state.cleanupFns.get(ctx) === entry) state.cleanupFns.delete(ctx);
      state.refCount = Math.max(0, state.refCount - 1);
      if (state.refCount === 0) {
        try {
          clearAllBackgroundMaxRunTimers();
        } catch {
          // ignore
        }
        try {
          clearModelCooldowns();
        } catch {
          // ignore
        }
        const httpServer = state.httpServer;
        state.httpServer = null;
        if (httpServer?.close) {
          try {
            await httpServer.close();
          } catch {
            // ignore
          }
        }
        try {
          state.eventSub?.abort?.();
        } catch {
          // ignore
        }
        try {
          await removeStateFileIfOwned(state.stateFilePath, process.pid);
        } catch {
          // ignore
        }
        if (globalThis[GLOBAL_KEY] === state) delete globalThis[GLOBAL_KEY];
      }
    })();
    return cleanupPromise;
  };

  return cleanup;
}
