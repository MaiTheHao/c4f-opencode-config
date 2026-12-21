export const DEFAULT_DECISION_MODEL = 'opencode/jev-1.13-free';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_COOLDOWN_MS = 3_600_000;
export const MAX_COOLDOWN_MS = 86_400_000;
export const DEFAULT_MAX_CONTEXT_TOKENS = 60_000;
export const LONG_CONTEXT_MAX_TOKENS = 250_000;

export const BUILTIN_PROVIDERS = Object.freeze({
  opencode: {
    protocol: 'systemone',
    baseURL: 'https://opencode.ai/inference/systemone/v1',
    maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
    longContextMaxContextTokens: LONG_CONTEXT_MAX_TOKENS,
    allowOpencodeApi: true,
  },
  'opencode-go': {
    protocol: 'systemone',
    baseURL: 'https://opencode.ai/inference/go/v1',
    maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
    longContextMaxContextTokens: LONG_CONTEXT_MAX_TOKENS,
    allowOpencodeApi: true,
  },
  openai: {
    protocol: 'openai-decisions',
    baseURL: 'https://api.openai.com/v1',
    maxContextTokens: 128_000,
    longContextMaxContextTokens: 250_000,
    allowOpencodeApi: true,
  },
  google: {
    protocol: 'google-decisions',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    maxContextTokens: 262_144,
    longContextMaxContextTokens: 262_144,
    allowOpencodeApi: true,
  },
});

export const HANDLED_EVENTS = Object.freeze([
  'credential.updated',
  'credential.switched',
  'provider.updated',
  'model.updated',
]);

export const DECISION_FAILURE_KINDS = Object.freeze([
  'quota',
  'rate_limit',
  'context_overflow',
  'timeout',
  'outage',
  'network',
  'credential',
  'gate',
  'model',
  'invalid_request',
  'refusal',
  'malformed',
  'aborted',
]);

export const FAILURE_KIND_SET = new Set(DECISION_FAILURE_KINDS);

export const RETRYABLE_KINDS = new Set([
  'quota',
  'rate_limit',
  'context_overflow',
  'timeout',
  'outage',
  'network',
]);

export const COOLDOWN_KINDS = new Set([
  'quota',
  'rate_limit',
  'timeout',
  'outage',
  'network',
]);
