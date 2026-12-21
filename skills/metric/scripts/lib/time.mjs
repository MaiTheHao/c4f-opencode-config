const MAX_TIME = 10 ** 11;

export function parseTime(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return n < MAX_TIME ? n * 1000 : n; // seconds vs milliseconds
  }
  if (/^\d+\.\d+$/.test(raw)) {
    const n = Number(raw);
    return n < MAX_TIME ? Math.trunc(n * 1000) : Math.trunc(n);
  }
  const iso = raw.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new Error(`invalid time (use epoch ms or ISO-8601): ${value}`);
  }
  return ms;
}

export function formatIso(ms) {
  if (ms === null || ms === undefined) return '-';
  return new Date(ms).toISOString();
}

export function windowLabel(options) {
  const parts = [];
  if (options.since) parts.push(`since ${formatIso(parseTime(options.since))}`);
  if (options.until) parts.push(`until ${formatIso(parseTime(options.until))}`);
  if (options.last) parts.push(`last ${options.last}/session`);
  return parts.length > 0 ? parts.join(', ') : 'all requests';
}

/**
 * Applies --since / --until / --last to normalized messages.
 * --last keeps the most recent N messages of each session.
 */
export function applyWindow(messages, options) {
  const since = parseTime(options.since);
  const until = parseTime(options.until);

  const filtered = messages.filter((message) => {
    if (!message.created) return since === null && until === null;
    if (since !== null && message.created < since) return false;
    if (until !== null && message.created > until) return false;
    return true;
  });

  if (!options.last || options.last <= 0) return filtered;

  const grouped = new Map();
  for (const message of filtered) {
    if (!grouped.has(message.sessionId)) grouped.set(message.sessionId, []);
    grouped.get(message.sessionId).push(message);
  }
  const kept = [];
  for (const group of grouped.values()) {
    kept.push(...group.slice(-options.last));
  }
  return kept;
}
