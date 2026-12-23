/**
 * Provider-agnostic model capability and variant helpers.
 *
 * Model rows can arrive from multiple host shapes. Reasoning capability may
 * live on `source.route.reasoning`, `api.capabilities.reasoning`, or
 * `capabilities.reasoning`. "persistent" is the canonical variant that
 * disables reasoning effort; some hosts expose it as "disabled".
 */

export function normalizeVariantId(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed === 'disabled') return 'persistent';
  return trimmed;
}

export function normalizeEffort(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed === 'disabled') return 'persistent';
  return trimmed;
}

export function reasoningCapabilityOf(row) {
  if (!row || typeof row !== 'object') return undefined;
  return row?.source?.route?.reasoning
    ?? row?.api?.capabilities?.reasoning
    ?? row?.capabilities?.reasoning;
}

function effortValuesOfCapability(capability) {
  if (!capability || typeof capability !== 'object' || Array.isArray(capability)) {
    return undefined;
  }
  const raw = capability.effort ?? capability.efforts ?? capability.values;
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const item of raw) {
    const normalized = normalizeEffort(item);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export function capabilitySupportsPersistent(capability) {
  if (capability === undefined || capability === null) return undefined;
  if (typeof capability === 'boolean') return undefined;
  if (typeof capability !== 'object' || Array.isArray(capability)) return undefined;
  if (typeof capability.persistent === 'boolean') return capability.persistent;
  const efforts = effortValuesOfCapability(capability);
  if (efforts !== undefined) return efforts.includes('persistent');
  if (capability.supported === false) return false;
  return undefined;
}

function rawVariantIdsFromRow(row) {
  if (!row || typeof row !== 'object' || !Array.isArray(row.variants)) {
    return undefined;
  }
  const ids = [];
  for (const item of row.variants) {
    let raw;
    if (typeof item === 'string') raw = item;
    else if (item && typeof item === 'object') raw = item.id;
    const id = normalizeVariantId(raw);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function variantIdsFromRow(row) {
  if (!row || typeof row !== 'object') return undefined;
  const raw = rawVariantIdsFromRow(row);
  const capability = reasoningCapabilityOf(row);
  const efforts = effortValuesOfCapability(capability);
  const persistent = capabilitySupportsPersistent(capability);

  if (raw === undefined) {
    if (efforts && efforts.length > 0) {
      const ids = [...efforts];
      if (persistent === true && !ids.includes('persistent')) ids.push('persistent');
      return ids;
    }
    if (persistent === true) return ['persistent'];
    if (capability && typeof capability === 'object' && capability.supported === false) {
      return [];
    }
    return undefined;
  }

  const ids = [...raw];
  if (persistent === true && !ids.includes('persistent')) ids.push('persistent');
  return ids;
}

export function reasoningMetadataForRow(row) {
  const capability = reasoningCapabilityOf(row);
  const ids = variantIdsFromRow(row);
  const hasPersistent = Array.isArray(ids) ? ids.includes('persistent') : false;
  if (capability === undefined && !hasPersistent) return undefined;

  let supported;
  if (typeof capability === 'boolean') supported = capability;
  else if (capability && typeof capability === 'object') supported = capability.supported !== false;
  else supported = hasPersistent;

  const efforts = effortValuesOfCapability(capability) ?? [];
  const normalizedEfforts = [...efforts];
  if (hasPersistent && !normalizedEfforts.includes('persistent')) {
    normalizedEfforts.push('persistent');
  }

  let defaultVariant;
  if (capability && typeof capability === 'object') {
    const rawDefault = capability.default ?? capability.defaultEffort ?? capability.defaultVariant;
    if (typeof rawDefault === 'string') defaultVariant = normalizeVariantId(rawDefault);
    else if (rawDefault && typeof rawDefault === 'object' && typeof rawDefault.value === 'string') {
      defaultVariant = normalizeVariantId(rawDefault.value);
    }
  }

  return {
    supported,
    efforts: normalizedEfforts,
    persistent: hasPersistent,
    ...(Array.isArray(ids) ? { variants: ids } : {}),
    ...(defaultVariant !== undefined ? { default: defaultVariant } : {}),
  };
}

export function enrichModelRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const metadata = reasoningMetadataForRow(row);
  if (!metadata) return row;
  const existing = row.reasoning && typeof row.reasoning === 'object' && !Array.isArray(row.reasoning)
    ? row.reasoning
    : {};
  return { ...row, reasoning: { ...existing, ...metadata } };
}

export function stripPersistentVariantString(model) {
  if (typeof model !== 'string') return model;
  const trimmed = model.trim();
  const hash = trimmed.indexOf('#');
  if (hash === -1) return model;
  const suffix = trimmed.slice(hash + 1);
  if (normalizeVariantId(suffix) !== 'persistent') return model;
  return trimmed.slice(0, hash).trim();
}

export function stripPersistentModelRef(ref) {
  if (!ref) return ref;
  if (typeof ref === 'string') return stripPersistentVariantString(ref);
  if (typeof ref !== 'object' || Array.isArray(ref)) return ref;
  if (ref.variant === undefined) return ref;
  if (normalizeVariantId(ref.variant) !== 'persistent') return ref;
  const { variant: _variant, ...rest } = ref;
  return rest;
}
