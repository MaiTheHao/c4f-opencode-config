function normalizeSecrets(knownSecrets) {
  if (!knownSecrets) return [];
  const list = Array.isArray(knownSecrets) ? knownSecrets : [knownSecrets];
  return [...new Set(list.filter((value) => typeof value === 'string' && value.length > 0))]
    .sort((a, b) => b.length - a.length);
}

function redactText(text, secrets) {
  if (text === undefined || text === null) return '';
  let out = typeof text === 'string' ? text : String(text);
  for (const secret of secrets) {
    out = out.split(secret).join('[REDACTED]');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED]');
  out = out.replace(/sk-[A-Za-z0-9_-]+/g, '[REDACTED]');
  out = out.replace(/AIza[A-Za-z0-9_-]+/g, '[REDACTED]');
  out = out.replace(/x-goog-api-key\s*:\s*\S+/gi, 'x-goog-api-key: [REDACTED]');
  out = out.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
  return out;
}

/** Replace known secrets and common token shapes with `[REDACTED]`. */
export function redactSecrets(text, knownSecrets = []) {
  return redactText(text, normalizeSecrets(knownSecrets));
}

function redactRecursive(value, secrets, seen) {
  if (typeof value === 'string') return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactRecursive(entry, secrets, seen));
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message, secrets),
    };
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = redactRecursive(entry, secrets, seen);
  }
  return out;
}

export function redactValue(value, knownSecrets, seen = new WeakSet()) {
  return redactRecursive(value, normalizeSecrets(knownSecrets), seen);
}

export { normalizeSecrets };
