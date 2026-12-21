import { isPlainObject } from '../../shared/guards.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Replace lone UTF-16 surrogate code units with U+FFFD while preserving valid
 * surrogate pairs (emoji etc.). Walks arrays and plain objects recursively.
 */
export function sanitizeSurrogates(value) {
  if (typeof value === 'string') return value.replace(LONE_SURROGATE, '\uFFFD');
  if (Array.isArray(value)) return value.map((entry) => sanitizeSurrogates(entry));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[sanitizeSurrogates(key)] = sanitizeSurrogates(entry);
    }
    return out;
  }
  return value;
}
