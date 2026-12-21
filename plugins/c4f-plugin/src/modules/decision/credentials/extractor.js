import { join } from 'node:path';

import { normalizeExpires } from '../shared/clock.js';
import { isPlainObject, nonEmptyString } from '../shared/guards.js';

const MAX_NESTED_JSON_BYTES = 65_536;
const MIN_TOKEN_LENGTH = 16;
const encoder = new TextEncoder();

export function opencodeDataDir(env, homedir) {
  const base = typeof env?.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim()
    ? env.XDG_DATA_HOME.trim()
    : join(homedir, '.local', 'share');
  return join(base, 'opencode');
}

export function decodeMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  if (encoder.encode(trimmed).length > MAX_NESTED_JSON_BYTES) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function stringifyToken(value) {
  if (typeof value !== 'string') return undefined;
  const token = value.trim();
  return token.length >= MIN_TOKEN_LENGTH ? token : undefined;
}

function isInactiveRecord(record) {
  return record.active === false || record.isActive === false || record.active === 0;
}

function scanCredentialScopes(scopes, { includeStoreFields = false } = {}) {
  let oauthToken;
  let keyToken;
  let expiresAt;
  let declaredKind = '';

  for (const scope of scopes) {
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) continue;
    if (isInactiveRecord(scope)) continue;
    const kind = String(
      scope.type ?? scope.kind ?? scope.authType ?? (includeStoreFields ? scope.credentialType : undefined) ?? '',
    ).toLowerCase();
    if (kind) declaredKind = kind;
    const expires = normalizeExpires(scope.expiresAt ?? scope.expires_at ?? scope.expires ?? scope.expiry);
    if (expires !== undefined && expiresAt === undefined) expiresAt = expires;
    if (typeof scope.access === 'string') oauthToken = oauthToken ?? scope.access;
    if (typeof scope.access_token === 'string') oauthToken = oauthToken ?? scope.access_token;
    if (includeStoreFields && typeof scope.oauth === 'object' && scope.oauth && typeof scope.oauth.access === 'string') {
      oauthToken = oauthToken ?? scope.oauth.access;
    }
    if (typeof scope.key === 'string') keyToken = keyToken ?? scope.key;
    if (typeof scope.apiKey === 'string') keyToken = keyToken ?? scope.apiKey;
    if (includeStoreFields && typeof scope.api_key === 'string') keyToken = keyToken ?? scope.api_key;
    if (typeof scope.token === 'string') {
      if (/oauth|session|bearer/i.test(declaredKind)) oauthToken = oauthToken ?? scope.token;
      else keyToken = keyToken ?? scope.token;
    }
  }

  return { oauthToken, keyToken, expiresAt, declaredKind };
}

/**
 * Extract a credential from an OpenCode host integration connection payload.
 */
export function normalizeHostCredential(raw, integrationID, now) {
  if (typeof raw === 'string') {
    const key = nonEmptyString(raw);
    if (!key) return undefined;
    return { key, source: 'host-integration', kind: 'key', cliIntegration: integrationID };
  }
  if (!raw || typeof raw !== 'object') return undefined;

  const scopes = [raw];
  for (const key of ['credential', 'value', 'oauth', 'auth', 'data']) {
    const nested = raw[key];
    if (isPlainObject(nested)) {
      scopes.push(nested);
    } else if (typeof nested === 'string' && nested.trim().startsWith('{')) {
      const decoded = decodeMaybeJson(nested);
      if (isPlainObject(decoded)) scopes.push(decoded);
    }
  }

  let { oauthToken, keyToken, expiresAt, declaredKind } = scanCredentialScopes(scopes);
  if (!oauthToken && !keyToken) {
    for (const key of ['credential', 'value', 'token']) {
      const direct = nonEmptyString(raw[key]);
      if (direct) {
        keyToken = direct;
        break;
      }
    }
  }

  const isOauth = Boolean(oauthToken) || declaredKind.includes('oauth');
  const key = nonEmptyString(isOauth ? (oauthToken ?? keyToken) : keyToken);
  if (!key) return undefined;
  if (isOauth && expiresAt !== undefined && expiresAt <= now) return undefined;
  return {
    key,
    source: 'host-integration',
    kind: isOauth ? 'oauth' : 'key',
    cliIntegration: integrationID,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/**
 * Extract a credential from a decoded SQLite store entry (read-only store reader).
 */
export function extractStoreEntryCredential(entry, integrationID, now) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const scopes = [entry];
  for (const key of ['value', 'credential', 'credentials', 'data', 'secret', 'auth', 'oauth']) {
    const raw = entry[key];
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      scopes.push(raw);
    } else if (typeof raw === 'string') {
      const decoded = decodeMaybeJson(raw);
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) scopes.push(decoded);
    }
  }

  let { oauthToken, keyToken, expiresAt, declaredKind } = scanCredentialScopes(scopes, { includeStoreFields: true });
  if (!oauthToken && !keyToken && typeof entry.value === 'string' && !/^\s*[\[{]/.test(entry.value)) {
    keyToken = entry.value;
  }

  const isOauth = Boolean(oauthToken) || declaredKind.includes('oauth');
  if (isOauth) {
    const token = stringifyToken(oauthToken ?? keyToken);
    if (!token) return undefined;
    if (expiresAt !== undefined && expiresAt <= now) return undefined;
    return {
      integrationID,
      key: token,
      kind: 'oauth',
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }
  const token = stringifyToken(keyToken);
  if (!token) return undefined;
  return { integrationID, key: token, kind: 'key' };
}

/** Parse the JSON emitted by `opencode auth export` for one integration. */
export function parseAuthExport(stdout, integrationID, now) {
  if (stdout === undefined || stdout === null) return undefined;
  let text;
  if (typeof stdout === 'string') text = stdout;
  else if (Buffer.isBuffer(stdout)) text = stdout.toString('utf8');
  else if (typeof stdout.toString === 'function') text = stdout.toString();
  else return undefined;
  if (!text.trim()) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;

  let keyCandidate;
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.integrationID !== integrationID || entry.active !== true) continue;
    const value = entry.value;
    if (!value || typeof value !== 'object') continue;
    const type = typeof value.type === 'string' ? value.type.toLowerCase() : '';
    if (type === 'oauth') {
      const access = nonEmptyString(value.access);
      if (!access) continue;
      const expiresAt = normalizeExpires(value.expires ?? value.expiresAt ?? value.expires_at ?? entry.expires);
      if (expiresAt !== undefined && expiresAt <= now) continue;
      return {
        key: access,
        source: 'cli-store',
        kind: 'oauth',
        cliIntegration: integrationID,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
    }
    if (type === 'key') {
      const key = nonEmptyString(value.key);
      if (key && !keyCandidate) {
        keyCandidate = {
          key,
          source: 'cli-store',
          kind: 'key',
          cliIntegration: integrationID,
        };
      }
    }
  }
  return keyCandidate;
}

/** Extract a credential from the parsed legacy `auth.json` file. */
export function extractAuthJsonCredential(parsed, providerID, now) {
  const entry = parsed?.[providerID];
  if (!entry) return undefined;
  if (typeof entry === 'string') {
    const key = nonEmptyString(entry);
    return key ? { key, source: 'auth-json', kind: 'key' } : undefined;
  }
  if (typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  if (entry.active === false || entry.isActive === false || entry.active === 0) return undefined;
  const declaredType = String(entry.type ?? entry.kind ?? '').toLowerCase();
  const access = nonEmptyString(entry.access ?? entry.access_token);
  const rawKey = nonEmptyString(entry.key);
  const isOauth = Boolean(access) || declaredType.includes('oauth');
  const key = access ?? rawKey;
  if (!key) return undefined;
  const expiresAt = normalizeExpires(entry.expiresAt ?? entry.expires_at ?? entry.expires ?? entry.expiry);
  if (isOauth && expiresAt !== undefined && expiresAt <= now) return undefined;
  return {
    key,
    source: 'auth-json',
    kind: isOauth ? 'oauth' : 'key',
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}
