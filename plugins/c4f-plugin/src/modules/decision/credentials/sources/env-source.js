export const PROVIDER_ENV_KEYS = Object.freeze({
  opencode: ['OPENCODE_API_KEY'],
  'opencode-go': ['OPENCODE_GO_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
});

/** Tier 4 credential source: provider-specific environment variables. */
export function createEnvSource({ options = {}, env } = {}) {
  function resolve(providerID) {
    let keys = PROVIDER_ENV_KEYS[providerID];
    if (!keys) {
      const configuredEnv = options?.providers?.[providerID]?.apiKeyEnv;
      if (typeof configuredEnv === 'string' && configuredEnv.trim()) {
        keys = [configuredEnv.trim()];
      } else if (Array.isArray(configuredEnv)) {
        keys = configuredEnv.filter((key) => typeof key === 'string' && key.trim());
      } else {
        keys = [];
      }
    }
    for (const envKey of keys) {
      const raw = env?.[envKey];
      if (typeof raw === 'string' && raw.trim()) {
        return { key: raw.trim(), source: 'env', kind: 'key', envKey };
      }
    }
    return undefined;
  }

  return { resolve };
}
