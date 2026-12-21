import crypto from 'node:crypto';

function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  const maxLen = Math.max(aBuf.length, bBuf.length, 1);
  const aPad = Buffer.alloc(maxLen);
  const bPad = Buffer.alloc(maxLen);
  aBuf.copy(aPad);
  bBuf.copy(bPad);
  const contentEqual = crypto.timingSafeEqual(aPad, bPad);
  // Fold length comparison into the result without short-circuiting the compare.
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

/**
 * Validate an optional Origin header. Absent/empty origins are allowed
 * (non-browser clients). Present origins must exactly match the allowlist.
 */
export function validateOrigin(originHeader, allowedOrigins) {
  if (originHeader === undefined || originHeader === null || originHeader === '') return true;
  if (typeof originHeader !== 'string') return false;
  const list = Array.isArray(allowedOrigins) ? allowedOrigins : [];
  return list.includes(originHeader);
}

/**
 * Timing-safe auth validation.
 * Accepts:
 *  - Bearer <token> matching the server token or the OpenCode service password
 *  - Basic <base64("opencode:" + servicePassword)>
 */
export function validateAuth(authHeader, { token, servicePassword } = {}) {
  if (typeof authHeader !== 'string') return false;
  const header = authHeader.trim();
  if (!header) return false;

  const match = /^([A-Za-z]+)\s+(.+)$/.exec(header);
  if (!match) return false;
  const scheme = match[1].toLowerCase();
  const credential = match[2].trim();
  if (!credential) return false;

  if (scheme === 'bearer') {
    const candidates = [];
    if (typeof token === 'string' && token.length > 0) candidates.push(token);
    if (typeof servicePassword === 'string' && servicePassword.length > 0) {
      candidates.push(servicePassword);
    }
    let accepted = false;
    for (const candidate of candidates) {
      // Evaluate every candidate to keep timing independent of which matched.
      if (timingSafeEqualString(credential, candidate)) accepted = true;
    }
    return accepted;
  }

  if (scheme === 'basic') {
    if (typeof servicePassword !== 'string' || servicePassword.length === 0) return false;
    let decoded = '';
    try {
      decoded = Buffer.from(credential, 'base64').toString('utf8');
    } catch {
      return false;
    }
    return timingSafeEqualString(decoded, `opencode:${servicePassword}`);
  }

  return false;
}

export function authChallenge() {
  return 'Bearer realm="opencode-mcp", Basic realm="Secure Area"';
}
