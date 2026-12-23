// OpenCode 2.6.6 model reasoning + persistent variant metadata helpers.
// Pure ESM, no external dependencies.

export const PERSISTENT_VARIANT = 'persistent';
export const PERSISTENT_EFFORT = 'disabled';
export const PERSISTENT_LABEL = 'Persistent';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function cloneJsonLike(value, depth = 0) {
  if (depth > 6) return value;
  if (Array.isArray(value)) return value.map((entry) => cloneJsonLike(entry, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = cloneJsonLike(entry, depth + 1);
    }
    return out;
  }
  return value;
}

function effortValues(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    const out = [];
    for (const entry of value) {
      const str = nonEmptyString(entry);
      if (str) {
        out.push(str);
        continue;
      }
      if (isPlainObject(entry)) {
        const nested =
          nonEmptyString(entry.id) ??
          nonEmptyString(entry.value) ??
          nonEmptyString(entry.effort) ??
          nonEmptyString(entry.name);
        if (nested) out.push(nested);
      }
    }
    return out;
  }
  if (isPlainObject(value)) {
    const nested =
      nonEmptyString(value.id) ??
      nonEmptyString(value.value) ??
      nonEmptyString(value.effort) ??
      nonEmptyString(value.name);
    if (nested) return [nested];
  }
  return [];
}

function isDisabledEffortLabel(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === PERSISTENT_EFFORT;
}

/**
 * Normalize OpenCode's `Model.Reasoning` shape while preserving extra fields.
 */
export function normalizeReasoning(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return { supported: value };
  if (typeof value === 'string') {
    const effort = value.trim();
    return effort ? { supported: true, effort: [effort] } : { supported: false };
  }
  if (Array.isArray(value)) {
    const effort = effortValues(value);
    return effort.length > 0 ? { supported: true, effort } : { supported: false };
  }
  if (!isPlainObject(value)) return null;

  const out = cloneJsonLike(value);
  if (!Array.isArray(out.effort) && typeof out.effort === 'string' && out.effort.trim()) {
    out.effort = [out.effort.trim()];
  }
  if (typeof out.supported !== 'boolean') {
    if (typeof out.enabled === 'boolean') {
      out.supported = out.enabled;
    } else {
      out.supported = ['effort', 'efforts', 'toggle', 'budget'].some(
        (key) => out[key] !== undefined && out[key] !== null,
      );
    }
  }
  return out;
}

function rawReasoningSource(raw) {
  if (!isPlainObject(raw)) return undefined;

  // Manual model-payload overrides always win.
  if (raw.reasoning !== undefined && raw.reasoning !== null) return raw.reasoning;
  if (isPlainObject(raw.model) && raw.model.reasoning !== undefined && raw.model.reasoning !== null) {
    return raw.model.reasoning;
  }

  // OpenCode 2.6.6 route priority: route -> api capabilities -> model capabilities.
  if (raw.route?.reasoning !== undefined && raw.route.reasoning !== null) return raw.route.reasoning;
  if (
    raw.api?.capabilities?.reasoning !== undefined &&
    raw.api?.capabilities?.reasoning !== null
  ) {
    return raw.api.capabilities.reasoning;
  }
  if (raw.capabilities?.reasoning !== undefined && raw.capabilities?.reasoning !== null) {
    return raw.capabilities.reasoning;
  }

  // Alternate route/api payload wrappers used by some OpenCode responses.
  if (raw.route?.api?.capabilities?.reasoning !== undefined && raw.route.api.capabilities.reasoning !== null) {
    return raw.route.api.capabilities.reasoning;
  }
  if (raw.route?.capabilities?.reasoning !== undefined && raw.route.capabilities.reasoning !== null) {
    return raw.route.capabilities.reasoning;
  }
  if (raw.api?.reasoning !== undefined && raw.api.reasoning !== null) return raw.api.reasoning;

  for (const key of ['openaiResponses', 'openResponses']) {
    const api = raw[key];
    if (!isPlainObject(api)) continue;
    if (api.capabilities?.reasoning !== undefined && api.capabilities.reasoning !== null) {
      return api.capabilities.reasoning;
    }
    if (api.reasoning !== undefined && api.reasoning !== null) return api.reasoning;
  }

  return undefined;
}

/**
 * Resolve reasoning metadata with OpenCode 2.6.6's route-level priority.
 */
export function resolveModelReasoning(raw) {
  return normalizeReasoning(rawReasoningSource(raw));
}

/**
 * True when a raw reasoning value advertises a `disabled` effort/level.
 */
export function reasoningSupportsDisabledEffort(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return isDisabledEffortLabel(value);
  if (Array.isArray(value)) {
    return effortValues(value).some(isDisabledEffortLabel);
  }
  if (!isPlainObject(value)) return false;
  if (value.supported === false || value.enabled === false) return false;

  for (const key of ['effort', 'efforts', 'values', 'options']) {
    if (effortValues(value[key]).some(isDisabledEffortLabel)) return true;
  }
  if (isDisabledEffortLabel(value.default)) return true;
  if (isPlainObject(value.default)) {
    const defaultValue =
      nonEmptyString(value.default.value) ??
      nonEmptyString(value.default.id) ??
      nonEmptyString(value.default.effort);
    if (isDisabledEffortLabel(defaultValue)) return true;
  }
  return false;
}

function extractVariantIds(raw) {
  const out = [];
  if (!Array.isArray(raw?.variants)) return out;
  for (const variant of raw.variants) {
    const id =
      typeof variant === 'string'
        ? variant.trim()
        : nonEmptyString(variant?.id ?? variant?.name);
    if (id) out.push(id);
  }
  return out;
}

export function isPersistentVariantId(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === PERSISTENT_VARIANT;
}

export function refHasPersistentVariant(ref) {
  if (typeof ref !== 'string') return false;
  const hashIndex = ref.indexOf('#');
  if (hashIndex < 0) return false;
  return ref
    .slice(hashIndex + 1)
    .split(',')
    .some(isPersistentVariantId);
}

/**
 * Preserve an existing `#persistent` marker or append it to a model ref.
 */
export function appendPersistentToRef(ref) {
  if (typeof ref !== 'string' || !ref.trim()) return ref;
  const trimmed = ref.trim();
  const hashIndex = trimmed.indexOf('#');
  if (hashIndex < 0) return `${trimmed}#${PERSISTENT_VARIANT}`;
  const head = trimmed.slice(0, hashIndex);
  const variants = trimmed
    .slice(hashIndex + 1)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (variants.some(isPersistentVariantId)) return trimmed;
  variants.push(PERSISTENT_VARIANT);
  return `${head}#${variants.join(',')}`;
}

/**
 * Identify Responses API payloads (`openaiResponses` / `openResponses`).
 */
export function isResponsesApi(raw) {
  if (!isPlainObject(raw)) return false;
  if (raw.openaiResponses || raw.openResponses) return true;
  const candidates = [
    raw.api,
    raw.api?.id,
    raw.api?.name,
    raw.api?.type,
    raw.api?.protocol,
    raw.api?.package,
    raw.route?.api,
    raw.route?.api?.id,
    raw.route?.api?.name,
    raw.route?.api?.type,
    raw.route?.api?.protocol,
    raw.route?.api?.package,
    raw.route?.id,
    raw.route?.name,
    raw.route?.type,
    raw.route?.protocol,
    raw.route?.package,
    raw.protocol,
    raw.package,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const compact = candidate.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (
      compact.includes('openairesponses') ||
      compact.includes('openresponses')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Display label for the disabled reasoning effort on Responses APIs.
 */
export function persistentDisplayLabel(raw) {
  return isResponsesApi(raw) ? PERSISTENT_LABEL : null;
}

/**
 * Resolve reasoning, persistent support, and final variant-id list for a model.
 */
export function resolveModelMetadata(raw, seedVariants = null) {
  const rawSource = rawReasoningSource(raw);
  const reasoning = normalizeReasoning(rawSource);
  const variants = Array.isArray(seedVariants) ? [...seedVariants] : extractVariantIds(raw);

  const variantSignal = variants.some(isPersistentVariantId) || refHasPersistentVariant(raw?.ref);
  const reasoningSignal =
    reasoningSupportsDisabledEffort(rawSource) ||
    reasoningSupportsDisabledEffort(reasoning) ||
    reasoningSupportsDisabledEffort(raw?.reasoning);

  const hasManualOverride =
    isPlainObject(raw) && typeof raw.supportsPersistent === 'boolean';
  const supportsPersistent = hasManualOverride
    ? raw.supportsPersistent === true
    : variantSignal || reasoningSignal;

  if (supportsPersistent && !variants.some(isPersistentVariantId)) {
    variants.push(PERSISTENT_VARIANT);
  }

  return {
    reasoning,
    supportsPersistent,
    variants,
  };
}
