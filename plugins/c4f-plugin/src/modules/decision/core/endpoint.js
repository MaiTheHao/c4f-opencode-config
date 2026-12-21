import { invalidRequest } from './errors/decision-error.js';

/**
 * Normalize a provider base URL and route suffix. Returns `undefined` when the
 * URL still contains an unresolved `${VAR}` placeholder so callers can skip
 * the direct transport and fail closed.
 */
export function normalizeEndpointRoute(baseURL, protocol, routeOptions = {}) {
  if (typeof baseURL !== 'string') return undefined;
  const trimmed = baseURL.trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  if (/\$\{[^}]*\}/.test(trimmed)) return undefined;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalidRequest(`invalid provider baseURL: ${baseURL}`);
  }

  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
  if (parsed.protocol === 'https:') {
    // Secure default.
  } else if (parsed.protocol === 'http:') {
    if (!isLoopback && routeOptions?.allowInsecureHttp !== true) {
      throw invalidRequest(
        `insecure http baseURL is only allowed on loopback unless allowInsecureHttp is true: ${baseURL}`,
      );
    }
  } else {
    throw invalidRequest(`unsupported provider baseURL scheme: ${parsed.protocol}`);
  }

  let route = trimmed;
  if (protocol === 'systemone') {
    if (!route.endsWith('/systemone')) route = `${route}/systemone`;
  } else if (protocol === 'openai-decisions' || protocol === 'google-decisions') {
    if (!route.endsWith('/decisions')) route = `${route}/decisions`;
  }
  return route;
}
