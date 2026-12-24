/** Resolve the environment map from a plugin context. */
export function resolveEnv(ctx) {
  return ctx?.env ?? process.env;
}

const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no']);

function isDisabledValue(value) {
  if (value === false || value === 0) return true;
  if (typeof value === 'string') return DISABLED_VALUES.has(value.trim().toLowerCase());
  return false;
}

/**
 * Resolve a module's enabled flag. Disabled when `input.enabled` is false or a
 * falsey string (`0|false|off|no`, case-insensitive), or when `env[envKey]`
 * holds one of those falsey strings. Canonical behavior is tested in
 * `test/shared/options.test.js`.
 */
export function isEnabled(input = {}, envKey, env = process.env) {
  if (input && isDisabledValue(input.enabled)) return false;
  if (envKey && env && isDisabledValue(env[envKey])) return false;
  return true;
}

/** Return `value` if it is a finite positive number, otherwise `fallback`. */
export function positiveFinite(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
