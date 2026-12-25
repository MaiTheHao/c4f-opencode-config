import { isPlainObject } from '../shared/errors.js';

/**
 * Read variant IDs from the OpenCode runtime model record.
 * Supports the runtime's string and { id } forms, preserving order.
 */
export function extractVariantIDs(variants) {
  if (!Array.isArray(variants)) return [];

  const seen = new Set();
  const ids = [];
  for (const variant of variants) {
    let value = '';
    if (typeof variant === 'string') value = variant.trim();
    else if (isPlainObject(variant) && typeof variant.id === 'string') value = variant.id.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    ids.push(value);
  }
  return ids;
}
