/**
 * Security primitives for the loopback-only Swarm Issue UI.
 *
 * Defense in depth for a local browser surface:
 * - strict loopback Host header validation (DNS rebinding defense)
 * - exact Origin allowlist when a browser sends one
 * - timing-safe bearer token / CSRF comparisons
 * - cryptographically random tokens, session ids, CSRF tokens and CSP nonces
 * - in-memory sliding-window rate limiting and HttpOnly session cookies
 */

import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'swarm_ui_sid';
export const CSRF_HEADER_NAME = 'x-csrf-token';
export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const DEFAULT_RATE_WINDOW_MS = 60_000;

const CREDENTIAL_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'access-token',
  'api_key',
  'api-key',
  'apikey',
  'password',
  'passwd',
  'pass',
  'secret',
  'csrf',
  'csrf_token',
  'csrf-token',
  'session',
  'sessionid',
  'session_id',
  'sid',
  'auth',
  'authorization',
]);

function trimHeaderValue(value) {
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0].trim() : '';
  }
  return typeof value === 'string' ? value.trim() : '';
}

export function generateSecretToken(bytes = 32) {
  const size = Number.isInteger(bytes) && bytes > 0 ? bytes : 32;
  return crypto.randomBytes(size).toString('hex');
}

export function generateNonce(bytes = 16) {
  const size = Number.isInteger(bytes) && bytes > 0 ? bytes : 16;
  return crypto.randomBytes(size).toString('base64url');
}

/**
 * Compare two strings without leaking length or content timing. Both buffers
 * are zero-padded to the longer length so the comparison runs over a constant
 * number of bytes; the length check is folded into the boolean result.
 */
export function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  const maxLen = Math.max(aBuf.length, bBuf.length, 1);
  const aPad = Buffer.alloc(maxLen);
  const bPad = Buffer.alloc(maxLen);
  aBuf.copy(aPad);
  bBuf.copy(bPad);
  const contentEqual = crypto.timingSafeEqual(aPad, bPad);
  return contentEqual && aBuf.length === bBuf.length;
}

/**
 * Validate the HTTP Host header against the loopback bind address and port.
 * Accepts only 127.0.0.1:<port>, localhost:<port>, or [::1]:<port>.
 */
export function validateHost(hostHeader, boundPort) {
  if (typeof hostHeader !== 'string') return false;
  const host = hostHeader.trim().toLowerCase();
  if (!host) return false;

  let name;
  let port = '';

  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) return false;
    name = host.slice(0, end + 1);
    const rest = host.slice(end + 1);
    if (rest === '') {
      port = '';
    } else if (rest.startsWith(':')) {
      port = rest.slice(1);
    } else {
      return false;
    }
  } else {
    const firstColon = host.indexOf(':');
    const lastColon = host.lastIndexOf(':');
    if (firstColon !== -1 && firstColon !== lastColon) return false;
    if (lastColon !== -1) {
      name = host.slice(0, lastColon);
      port = host.slice(lastColon + 1);
    } else {
      name = host;
      port = '';
    }
  }

  if (name !== '127.0.0.1' && name !== 'localhost' && name !== '[::1]') return false;

  if (boundPort !== undefined && boundPort !== null) {
    const expected = String(boundPort);
    return port === expected;
  }
  return port === '' || /^\d+$/.test(port);
}

export function originAllowlist(boundPort) {
  const port = String(boundPort);
  return [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ];
}

/**
 * Validate an optional Origin header. Absent origins are allowed for
 * non-browser clients; any present origin must exactly match the loopback
 * allowlist for the bound port.
 */
export function validateOrigin(originHeader, boundPort) {
  if (originHeader === undefined || originHeader === null || originHeader === '') return true;
  if (typeof originHeader !== 'string') return false;
  return originAllowlist(boundPort).includes(originHeader);
}

export function readHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  return trimHeaderValue(headers[name]);
}

/**
 * Extract a bearer credential from an Authorization header value.
 */
export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = /^([A-Za-z]+)\s+(.+)$/.exec(authHeader.trim());
  if (!match) return null;
  if (match[1].toLowerCase() !== 'bearer') return null;
  const credential = match[2].trim();
  return credential.length > 0 ? credential : null;
}

export function validateBearerToken(authHeader, expectedToken) {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) return false;
  const credential = extractBearerToken(authHeader);
  if (credential === null) return false;
  return timingSafeEqualString(credential, expectedToken);
}

export function parseCookies(cookieHeader) {
  const result = new Map();
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) return result;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || result.has(name)) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    result.set(name, value);
  }
  return result;
}

export function readCookie(cookieHeader, name) {
  const cookies = parseCookies(cookieHeader);
  return cookies.get(name) ?? null;
}

export function formatSessionCookie(sessionId, maxAgeSeconds = Math.floor(DEFAULT_SESSION_TTL_MS / 1000)) {
  const maxAge = Number.isFinite(Number(maxAgeSeconds)) ? Math.max(0, Math.floor(Number(maxAgeSeconds))) : 0;
  return `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

export function formatClearCookie() {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

/**
 * In-memory sliding-window rate limiter. `check(key)` records a hit when
 * allowed and reports retry timing when the window is saturated.
 */
export function createRateLimiter({
  limit,
  windowMs = DEFAULT_RATE_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 60;
  const window = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
    ? Math.floor(Number(windowMs))
    : DEFAULT_RATE_WINDOW_MS;
  const clock = typeof now === 'function' ? now : () => Date.now();
  /** @type {Map<string, number[]>} */
  const hits = new Map();

  function prune(ts) {
    const cutoff = ts - window;
    for (const [key, timestamps] of hits) {
      const fresh = timestamps.filter((entry) => entry > cutoff);
      if (fresh.length === 0) hits.delete(key);
      else if (fresh.length !== timestamps.length) hits.set(key, fresh);
    }
  }

  return {
    limit: max,
    windowMs: window,
    check(key) {
      const ts = clock();
      if (hits.size > 512) prune(ts);
      const cutoff = ts - window;
      const existing = hits.get(key) ?? [];
      const fresh = existing.filter((entry) => entry > cutoff);
      if (fresh.length >= max) {
        hits.set(key, fresh);
        const oldest = fresh[0];
        const retryAfterMs = Math.max(0, oldest + window - ts);
        return {
          allowed: false,
          remaining: 0,
          retryAfterMs,
        };
      }
      fresh.push(ts);
      hits.set(key, fresh);
      return {
        allowed: true,
        remaining: Math.max(0, max - fresh.length),
        retryAfterMs: 0,
      };
    },
    reset(key) {
      if (key === undefined) hits.clear();
      else hits.delete(key);
    },
    size() {
      return hits.size;
    },
  };
}

/**
 * Server-side browser session store. Sessions expire after `ttlMs` of
 * inactivity; each session carries its own in-memory CSRF token.
 */
export function createSessionStore({
  ttlMs = DEFAULT_SESSION_TTL_MS,
  now = () => Date.now(),
  maxSessions = 128,
} = {}) {
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
    ? Math.floor(Number(ttlMs))
    : DEFAULT_SESSION_TTL_MS;
  const max = Number.isFinite(Number(maxSessions)) && Number(maxSessions) > 0
    ? Math.floor(Number(maxSessions))
    : 128;
  const clock = typeof now === 'function' ? now : () => Date.now();
  /** @type {Map<string, { id: string, csrfToken: string, createdAt: number, lastSeen: number }>} */
  const sessions = new Map();

  function expired(session, ts) {
    return !session || ts - session.lastSeen > ttl;
  }

  function sweep(ts = clock()) {
    for (const [id, session] of sessions) {
      if (expired(session, ts)) sessions.delete(id);
    }
  }

  function evictOldest() {
    let oldestId = null;
    let oldestSeen = Infinity;
    for (const [id, session] of sessions) {
      if (session.lastSeen < oldestSeen) {
        oldestSeen = session.lastSeen;
        oldestId = id;
      }
    }
    if (oldestId) sessions.delete(oldestId);
  }

  return {
    ttlMs: ttl,
    create() {
      const ts = clock();
      sweep(ts);
      while (sessions.size >= max) evictOldest();
      const session = {
        id: crypto.randomBytes(32).toString('hex'),
        csrfToken: crypto.randomBytes(32).toString('hex'),
        createdAt: ts,
        lastSeen: ts,
      };
      sessions.set(session.id, session);
      return { ...session };
    },
    get(id) {
      if (typeof id !== 'string' || id.length === 0) return null;
      const session = sessions.get(id);
      if (!session) return null;
      const ts = clock();
      if (expired(session, ts)) {
        sessions.delete(id);
        return null;
      }
      session.lastSeen = ts;
      return { ...session };
    },
    peek(id) {
      if (typeof id !== 'string' || id.length === 0) return null;
      const session = sessions.get(id);
      if (!session) return null;
      const ts = clock();
      if (expired(session, ts)) {
        sessions.delete(id);
        return null;
      }
      return { ...session };
    },
    delete(id) {
      if (typeof id !== 'string' || id.length === 0) return false;
      return sessions.delete(id);
    },
    clear() {
      sessions.clear();
    },
    sweep() {
      sweep();
    },
    size() {
      return sessions.size;
    },
  };
}

export function buildCsp(nonce) {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    `style-src 'self' 'nonce-${nonce}'`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

export function securityHeaders({ nonce } = {}) {
  const effectiveNonce = typeof nonce === 'string' && nonce.length > 0 ? nonce : generateNonce();
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': buildCsp(effectiveNonce),
  };
}

/**
 * Detect credentials smuggled in URL query parameters. The server never reads
 * auth material from the query string and rejects such requests up front.
 */
export function hasCredentialsInQuery(url) {
  let parsed;
  try {
    parsed = url instanceof URL ? url : new URL(String(url), 'http://127.0.0.1');
  } catch {
    return false;
  }
  for (const key of parsed.searchParams.keys()) {
    if (CREDENTIAL_QUERY_KEYS.has(key.trim().toLowerCase())) return true;
  }
  return false;
}
