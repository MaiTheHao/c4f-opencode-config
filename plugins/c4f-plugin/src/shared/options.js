/** Resolve the environment map from a plugin context. */
export function resolveEnv(ctx) {
  return ctx?.env ?? process.env;
}

/**
 * Resolve a module's enabled flag: disabled when `input.enabled === false`
 * or when `env[envKey] === '0'`.
 */
export function isEnabled(input = {}, envKey, env = process.env) {
  return input.enabled !== false && (!envKey || env[envKey] !== '0');
}

/** Return `value` if it is a finite positive number, otherwise `fallback`. */
export function positiveFinite(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
