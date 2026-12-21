import { isPlainObject, nonEmptyString } from './guards.js';

export function isSchemaLocationError(err) {
  const text = `${err?.message ?? ''} ${err?.detail ?? ''} ${err?.code ?? ''}`;
  return /(location|unknown (?:field|argument|param)|unrecognized|schema|validation|invalid input|extra field)/i.test(text);
}

export async function callWithLocation(fn, args, directory) {
  if (!directory) return fn(args);
  try {
    return await fn({ ...args, location: { directory } });
  } catch (err) {
    if (!isSchemaLocationError(err)) throw err;
    return fn(args);
  }
}

export function extractRegistryProviders(response) {
  const map = new Map();
  if (!response) return map;
  const pushRecord = (raw, keyHint) => {
    if (!raw || typeof raw !== 'object') return;
    const provider = isPlainObject(raw.provider) ? raw.provider : raw;
    if (!provider || typeof provider !== 'object') return;
    const id = nonEmptyString(provider.id) ?? nonEmptyString(provider.providerID) ?? nonEmptyString(keyHint);
    if (!id) return;
    map.set(id, provider);
  };

  if (Array.isArray(response)) {
    response.forEach((entry) => pushRecord(entry));
  } else if (response && typeof response === 'object') {
    if (Array.isArray(response.data)) response.data.forEach((entry) => pushRecord(entry));
    else if (Array.isArray(response.providers)) response.providers.forEach((entry) => pushRecord(entry));
    else if (isPlainObject(response.providers)) {
      for (const [key, value] of Object.entries(response.providers)) pushRecord(value, key);
    } else if (isPlainObject(response.data)) {
      for (const [key, value] of Object.entries(response.data)) pushRecord(value, key);
    } else if (isPlainObject(response)) {
      for (const [key, value] of Object.entries(response)) pushRecord(value, key);
    }
  }
  return map;
}
