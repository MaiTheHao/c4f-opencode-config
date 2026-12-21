export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function positiveFallback(...values) {
  for (const value of values) {
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

export function toEntriesFromCollection(collection) {
  if (collection instanceof Map) return [...collection.entries()];
  if (Array.isArray(collection)) {
    return collection.map((entry, index) => [
      entry && typeof entry === 'object' && typeof entry.id === 'string' ? entry.id : String(index),
      entry,
    ]);
  }
  if (isPlainObject(collection)) return Object.entries(collection);
  return [];
}
