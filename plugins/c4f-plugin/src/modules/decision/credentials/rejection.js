/** Resolve `{env:VAR}` templates in registry `settings.apiKey` values. */
export function resolveEnvTemplate(raw, env = process.env) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (!match) return trimmed;
  const value = env?.[match[1]];
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
}

/**
 * Credential rejection check used to trigger a single CLI/integration cache
 * refresh. Explicitly ignores upstream 422 outage responses.
 */
export function isCredentialRejected(status, detail) {
  const text = detail === undefined || detail === null ? '' : String(detail);
  const numericStatus = typeof status === 'number' ? status : Number(status);
  if (numericStatus === 422 && /upstream request failed/i.test(text)) return false;
  if (numericStatus === 401) return true;
  if (/(?:key|token|credential|session)\b[\s\S]{0,80}?\b(?:expired|revoked|invalid)\b/i.test(text)) return true;
  if (/\b(?:expired|revoked|invalid)\b[\s\S]{0,40}?\b(?:key|token|credential|session)\b/i.test(text)) return true;
  return false;
}
