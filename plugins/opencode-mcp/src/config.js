import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_PORT = 4097;
const DEFAULT_WAIT_SECONDS = 45;
const MAX_WAIT_SECONDS = 300;

function defaultStateDir(env) {
  const base = env.XDG_STATE_HOME && String(env.XDG_STATE_HOME).trim()
    ? String(env.XDG_STATE_HOME)
    : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'opencode');
}

export function resolveStateFile(env = process.env) {
  const explicit = env.OPENCODE_MCP_STATE_FILE;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  return path.join(defaultStateDir(env), 'mcp-server.json');
}

export function resolveServiceStateFile(env = process.env) {
  const explicit = env.OPENCODE_SERVICE_STATE_FILE;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  return path.join(defaultStateDir(env), 'service.json');
}

function parsePort(value, fallback = DEFAULT_PORT) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num) || !Number.isInteger(num)) return fallback;
  if (num < 0 || num > 65535) return fallback;
  return num;
}

function parseOrigins(value) {
  if (value === undefined || value === null) return [];
  let parts;
  if (Array.isArray(value)) {
    parts = value;
  } else if (typeof value === 'string') {
    parts = value.split(',');
  } else {
    return [];
  }
  return parts
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0);
}

function parseWaitSeconds(value, fallback = DEFAULT_WAIT_SECONDS) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.min(MAX_WAIT_SECONDS, Math.max(0, num));
  return clamped;
}

export function loadConfig(ctx, env = process.env) {
  const safeEnv = env || process.env;
  const options = ctx && typeof ctx === 'object' && ctx.options && typeof ctx.options === 'object'
    ? ctx.options
    : {};

  const enabled = !(safeEnv.OPENCODE_MCP === '0' || options.enabled === false);

  const portSource = options.port !== undefined && options.port !== null
    ? options.port
    : safeEnv.OPENCODE_MCP_PORT;
  const port = parsePort(portSource, DEFAULT_PORT);

  const tokenSource = typeof options.token === 'string' && options.token.length > 0
    ? options.token
    : (typeof safeEnv.OPENCODE_MCP_TOKEN === 'string' && safeEnv.OPENCODE_MCP_TOKEN.length > 0
      ? safeEnv.OPENCODE_MCP_TOKEN
      : null);
  const token = tokenSource || crypto.randomBytes(32).toString('hex');

  const allowedOrigins = options.allowedOrigins !== undefined && options.allowedOrigins !== null
    ? parseOrigins(options.allowedOrigins)
    : parseOrigins(safeEnv.OPENCODE_MCP_ALLOWED_ORIGINS);

  return {
    enabled,
    host: '127.0.0.1',
    port,
    strictPort: safeEnv.OPENCODE_MCP_STRICT_PORT === '1',
    token,
    allowedOrigins,
    stateFile: resolveStateFile(safeEnv),
    serviceStateFile: resolveServiceStateFile(safeEnv),
    defaultWaitSeconds: parseWaitSeconds(safeEnv.OPENCODE_MCP_DEFAULT_WAIT_SECONDS, DEFAULT_WAIT_SECONDS),
  };
}
