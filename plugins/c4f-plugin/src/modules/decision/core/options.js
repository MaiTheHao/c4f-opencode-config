import { isEnabled, positiveFinite } from '../../../shared/index.js';
import { isPlainObject } from '../shared/guards.js';
import {
  BUILTIN_PROVIDERS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_DECISION_MODEL,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_TIMEOUT_MS,
  LONG_CONTEXT_MAX_TOKENS,
  MAX_COOLDOWN_MS,
} from './constants.js';
import { invalidRequest } from './errors/decision-error.js';
import { normalizeEndpointRoute } from './endpoint.js';
import { collectRefs, dedupeCanonicalRefs } from './model-ref.js';

function normalizeHeaders(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') {
      out[String(key)] = String(entry);
    }
  }
  return out;
}

function normalizeProvider(name, preset, override = {}, globalAllowInsecureHttp = false) {
  const raw = isPlainObject(override) ? override : {};
  const protocolOverridden = typeof raw.protocol === 'string' && raw.protocol.trim().length > 0;
  const protocol = protocolOverridden ? raw.protocol.trim() : preset.protocol ?? 'systemone';
  const baseURLOverridden = typeof raw.baseURL === 'string' || typeof raw.baseUrl === 'string';
  const baseURL = typeof raw.baseURL === 'string'
    ? raw.baseURL
    : typeof raw.baseUrl === 'string'
      ? raw.baseUrl
      : typeof preset.baseURL === 'string'
        ? preset.baseURL
        : undefined;
  const allowInsecureHttp = raw.allowInsecureHttp !== undefined
    ? Boolean(raw.allowInsecureHttp)
    : globalAllowInsecureHttp;
  const maxContextTokens = positiveFinite(raw.maxContextTokens, preset.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS);
  const longContextMaxContextTokens = positiveFinite(
    raw.longContextMaxContextTokens,
    preset.longContextMaxContextTokens ?? LONG_CONTEXT_MAX_TOKENS,
  );
  const endpoint = baseURL !== undefined
    ? normalizeEndpointRoute(baseURL, protocol, { allowInsecureHttp })
    : undefined;
  const provider = {
    id: name,
    protocol,
    baseURL,
    endpoint,
    protocolOverridden,
    baseURLOverridden,
    maxContextTokens,
    longContextMaxContextTokens,
    allowInsecureHttp,
    allowOpencodeApi: raw.allowOpencodeApi !== undefined ? Boolean(raw.allowOpencodeApi) : (preset.allowOpencodeApi ?? true),
    headers: { ...(isPlainObject(preset.headers) ? preset.headers : {}), ...normalizeHeaders(raw.headers) },
  };
  if (typeof raw.apiKey === 'string') provider.apiKey = raw.apiKey;
  if (typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim()) provider.apiKeyEnv = raw.apiKeyEnv.trim();
  if (typeof raw.baseURLPlaceholder === 'string') provider.baseURLPlaceholder = raw.baseURLPlaceholder;
  return provider;
}

function normalizeProfiles(input, hasCustomGeminiFlag, timeoutMs) {
  if (input === undefined || input === null) return {};
  if (!isPlainObject(input)) throw invalidRequest('profiles must be an object');
  const profiles = {};
  for (const [name, rawProfile] of Object.entries(input)) {
    if (!isPlainObject(rawProfile)) throw invalidRequest(`profile ${name} must be an object`);
    const rawModels = [];
    if (typeof rawProfile.model === 'string' && rawProfile.model.trim()) rawModels.push(rawProfile.model);
    rawModels.push(...collectRefs(rawProfile.models, `profile ${name}.models`));
    rawModels.push(...collectRefs(rawProfile.fallbacks, `profile ${name}.fallbacks`));
    const refs = dedupeCanonicalRefs(rawModels, {
      providers: hasCustomGeminiFlag ? { gemini: {} } : {},
    });
    if (refs.length === 0) {
      throw invalidRequest(`profile ${name} requires a non-empty models list`);
    }
    const profile = { models: refs };
    if (rawProfile.longContext !== undefined) profile.longContext = Boolean(rawProfile.longContext);
    if (rawProfile.timeoutMs !== undefined) {
      profile.timeoutMs = positiveFinite(rawProfile.timeoutMs, timeoutMs);
    }
    if (rawProfile.threshold !== undefined && Number.isFinite(rawProfile.threshold)) {
      profile.threshold = rawProfile.threshold;
    }
    profiles[name] = profile;
  }
  return profiles;
}

export function normalizeDecisionOptions(input = {}, env = process.env) {
  const rawInput = isPlainObject(input) ? input : {};
  const rawEnv = env && typeof env === 'object' ? env : {};
  const hasCustomGeminiFlag = isPlainObject(rawInput.providers)
    && Object.hasOwn(rawInput.providers, 'gemini');
  const timeoutMs = positiveFinite(rawInput.timeoutMs, DEFAULT_TIMEOUT_MS);

  let cooldownMs = rawInput.cooldownMs;
  if (cooldownMs === undefined || cooldownMs === null) {
    cooldownMs = DEFAULT_COOLDOWN_MS;
  } else if (typeof cooldownMs !== 'number' || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
    cooldownMs = DEFAULT_COOLDOWN_MS;
  } else {
    cooldownMs = Math.min(cooldownMs, MAX_COOLDOWN_MS);
  }

  const allowInsecureHttp = Boolean(rawInput.allowInsecureHttp);
  const userProviders = isPlainObject(rawInput.providers) ? rawInput.providers : {};
  const providers = {};
  for (const [name, preset] of Object.entries(BUILTIN_PROVIDERS)) {
    providers[name] = normalizeProvider(name, preset, userProviders[name], allowInsecureHttp);
  }
  for (const [name, override] of Object.entries(userProviders)) {
    if (Object.hasOwn(providers, name)) continue;
    providers[name] = normalizeProvider(name, {}, override, allowInsecureHttp);
  }

  const profiles = normalizeProfiles(rawInput.profiles, hasCustomGeminiFlag, timeoutMs);

  const rawChain = [];
  if (typeof rawInput.model === 'string' && rawInput.model.trim()) rawChain.push(rawInput.model);
  rawChain.push(...collectRefs(rawInput.models, 'models'));
  rawChain.push(...collectRefs(rawInput.fallbacks, 'fallbacks'));
  if (rawChain.length === 0) {
    rawChain.push(...collectRefs(rawEnv.C4F_DECISION_MODELS, 'C4F_DECISION_MODELS'));
    if (typeof rawEnv.DECISION_MODEL === 'string' && rawEnv.DECISION_MODEL.trim()) {
      rawChain.push(...rawEnv.DECISION_MODEL.split(',').map((part) => part.trim()).filter(Boolean));
    }
  }
  if (rawChain.length === 0) rawChain.push(DEFAULT_DECISION_MODEL);

  const canonicalChain = dedupeCanonicalRefs(rawChain, { providers });

  return {
    enabled: isEnabled(rawInput, 'C4F_DECISION', rawEnv),
    model: canonicalChain[0],
    models: canonicalChain,
    fallbacks: canonicalChain.slice(1),
    profiles,
    providers,
    cooldownMs,
    timeoutMs,
    preferOpencodeApi: rawInput.preferOpencodeApi !== false,
    allowInsecureHttp,
    defaultModel: canonicalChain[0],
  };
}
