/** Convert any thrown value into a stable, user-readable message. */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** True for plain object literals (`{}`) and `Object.create(null)` objects. */
export function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
