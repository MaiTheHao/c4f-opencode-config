import { isPlainObject } from '../shared/errors.js';

const TRIGGER_TAG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const INVALID_SELECTOR_CHARS = /[\s\u0000-\u001f\u007f-\u009f#/]/;
const MAX_RECOMMENDATIONS = 20;
const MAX_TRIGGERS = 16;
const MAX_PROVIDER_ID_LENGTH = 128;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_VARIANT_LENGTH = 64;

function validateSelector(value, field, path, maxLength) {
  if (typeof value !== 'string') {
    throw new Error(`${path}.${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new Error(`${path}.${field} must be a non-empty string`);
  }
  if (trimmed.length > maxLength) {
    throw new Error(`${path}.${field} must be at most ${maxLength} characters`);
  }
  if (INVALID_SELECTOR_CHARS.test(trimmed)) {
    throw new Error(`${path}.${field} must be a single-line selector without whitespace, control characters, "#", or "/"`);
  }
  return trimmed;
}

function validateVariant(value, path) {
  if (value === undefined) return null;
  if (typeof value !== 'string') {
    throw new Error(`${path}.variant must be a non-empty string when supplied`);
  }
  if (value === '' || value.trim() === '') {
    throw new Error(`${path}.variant must be a non-empty string when supplied`);
  }
  if (value.length > MAX_VARIANT_LENGTH) {
    throw new Error(`${path}.variant must be at most ${MAX_VARIANT_LENGTH} characters`);
  }
  if (INVALID_SELECTOR_CHARS.test(value)) {
    throw new Error(`${path}.variant must be a single-line selector without whitespace, control characters, "#", or "/"`);
  }
  return value;
}

function validateTriggers(value, path) {
  if (!Array.isArray(value)) {
    throw new Error(`${path}.triggers must be a non-empty array of trigger tags`);
  }
  if (value.length === 0) {
    throw new Error(`${path}.triggers must be a non-empty array of trigger tags`);
  }
  if (value.length > MAX_TRIGGERS) {
    throw new Error(`${path}.triggers must contain at most ${MAX_TRIGGERS} entries`);
  }

  const triggers = [];
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const rawTrigger = value[index];
    if (typeof rawTrigger !== 'string' || rawTrigger.trim() === '') {
      throw new Error(`${path}.triggers[${index}] must be a non-empty string`);
    }
    const trimmed = rawTrigger.trim();
    if (!TRIGGER_TAG.test(trimmed)) {
      throw new Error(`${path}.triggers[${index}] must be a lowercase hyphenated tag (example: root-cause-analysis), got ${JSON.stringify(rawTrigger)}`);
    }
    const trigger = normalizeTrigger(trimmed);
    if (seen.has(trigger)) {
      throw new Error(`${path}.triggers contains duplicate value ${JSON.stringify(trigger)}`);
    }
    seen.add(trigger);
    triggers.push(trigger);
  }
  return triggers;
}

function validateRecommendation(entry, index) {
  const path = `config: recommendations[${index}]`;
  if (!isPlainObject(entry)) throw new Error(`${path} must be an object`);

  for (const key of Object.keys(entry)) {
    if (!['providerID', 'id', 'variant', 'costTier', 'triggers'].includes(key)) {
      throw new Error(`${path} has unknown property ${JSON.stringify(key)}`);
    }
  }

  if (entry.providerID === undefined) {
    throw new Error(`${path}.providerID is required`);
  }
  if (entry.id === undefined) {
    throw new Error(`${path}.id is required`);
  }

  const providerID = validateSelector(entry.providerID, 'providerID', path, MAX_PROVIDER_ID_LENGTH);
  const id = validateSelector(entry.id, 'id', path, MAX_MODEL_ID_LENGTH);
  const variant = validateVariant(entry.variant, path);

  if (entry.costTier !== undefined
    && (!Number.isInteger(entry.costTier) || entry.costTier < 1)) {
    throw new Error(`${path}.costTier must be a positive integer when supplied`);
  }
  const costTier = entry.costTier ?? null;

  const triggers = validateTriggers(entry.triggers, path);

  return Object.freeze({
    providerID,
    id,
    variant,
    costTier,
    triggers: Object.freeze(triggers),
  });
}

function validateRecommendations(rawRecommendations) {
  if (!Array.isArray(rawRecommendations)) {
    throw new Error('config: "recommendations" must be an array');
  }
  if (rawRecommendations.length > MAX_RECOMMENDATIONS) {
    throw new Error(`config: "recommendations" must contain at most ${MAX_RECOMMENDATIONS} entries`);
  }

  const recommendations = [];
  const seen = new Set();
  for (let index = 0; index < rawRecommendations.length; index += 1) {
    const recommendation = validateRecommendation(rawRecommendations[index], index);
    const selectorKey = `${recommendation.providerID}\0${recommendation.id}\0${recommendation.variant ?? ''}`;
    if (seen.has(selectorKey)) {
      throw new Error(`config: recommendations[${index}] duplicates selector ${JSON.stringify(`${recommendation.providerID}/${recommendation.id}${recommendation.variant ? `#${recommendation.variant}` : ''}`)}`);
    }
    seen.add(selectorKey);
    recommendations.push(recommendation);
  }

  return Object.freeze({
    schemaVersion: 2,
    recommendations: Object.freeze(recommendations),
  });
}

function validateV2(parsed) {
  if (!isPlainObject(parsed)) {
    throw new Error('config: expected a JSON object');
  }

  for (const key of Object.keys(parsed)) {
    if (!['schemaVersion', 'recommendations'].includes(key)) {
      throw new Error(`config: unknown property ${JSON.stringify(key)}`);
    }
  }

  if (parsed.schemaVersion !== 2) {
    throw new Error(`config: "schemaVersion" must be 2, got ${JSON.stringify(parsed.schemaVersion)}`);
  }

  return validateRecommendations(parsed.recommendations);
}

function validateLegacyEntry(entry, index) {
  const path = `config: models[${index}]`;
  if (!isPlainObject(entry)) throw new Error(`${path} must be an object`);

  for (const key of Object.keys(entry)) {
    if (!['id', 'providerID', 'costTier', 'triggers'].includes(key)) {
      throw new Error(`${path} has unknown property ${JSON.stringify(key)}`);
    }
  }

  if (typeof entry.id !== 'string' || entry.id.trim() === '') {
    throw new Error(`${path}.id must be a non-empty string`);
  }
  if (entry.providerID !== undefined
    && (typeof entry.providerID !== 'string' || entry.providerID.trim() === '')) {
    throw new Error(`${path}.providerID must be a non-empty string when supplied`);
  }
  if (entry.costTier !== undefined
    && (!Number.isInteger(entry.costTier) || entry.costTier < 1)) {
    throw new Error(`${path}.costTier must be a positive integer when supplied`);
  }
  if (!Array.isArray(entry.triggers)) {
    throw new Error(`${path}.triggers must be an array of strings`);
  }

  const triggers = [];
  const seen = new Set();
  for (let triggerIndex = 0; triggerIndex < entry.triggers.length; triggerIndex += 1) {
    const rawTrigger = entry.triggers[triggerIndex];
    if (typeof rawTrigger !== 'string' || rawTrigger.trim() === '') {
      throw new Error(`${path}.triggers[${triggerIndex}] must be a non-empty string`);
    }
    const trimmed = rawTrigger.trim();
    if (!TRIGGER_TAG.test(trimmed)) {
      throw new Error(`${path}.triggers[${triggerIndex}] must be a lowercase hyphenated tag (example: root-cause-analysis), got ${JSON.stringify(rawTrigger)}`);
    }
    const trigger = normalizeTrigger(trimmed);
    if (seen.has(trigger)) {
      throw new Error(`${path}.triggers contains duplicate value ${JSON.stringify(trigger)}`);
    }
    seen.add(trigger);
    triggers.push(trigger);
  }

  return {
    id: normalizeModelID(entry.id),
    providerID: entry.providerID === undefined ? null : normalizeProviderID(entry.providerID),
    costTier: entry.costTier ?? null,
    triggers,
  };
}

function parseLegacyV1(parsed) {
  for (const key of Object.keys(parsed)) {
    if (!['schemaVersion', 'models'].includes(key)) {
      throw new Error(`config: unknown property ${JSON.stringify(key)}`);
    }
  }
  if (!Array.isArray(parsed.models)) {
    throw new Error('config: "models" must be an array');
  }

  const mapped = [];
  let skipped = 0;
  for (let index = 0; index < parsed.models.length; index += 1) {
    const entry = validateLegacyEntry(parsed.models[index], index);
    if (!entry.providerID || entry.triggers.length === 0) {
      skipped += 1;
      continue;
    }
    const recommendation = {
      providerID: entry.providerID,
      id: entry.id,
      triggers: entry.triggers,
    };
    if (entry.costTier !== null) recommendation.costTier = entry.costTier;
    mapped.push(recommendation);
  }

  return {
    config: validateRecommendations(mapped),
    skipped,
  };
}

/**
 * Validate model-recommendation config. This file describes advisory model
 * strengths for agent reasoning; it never controls whether OpenCode enables
 * or selects a model.
 *
 * Returns `{ config, skipped }` so the loader can report how many legacy v1
 * entries could not be mapped into v2 recommendations.
 */
export function parseConfig(parsed) {
  if (!isPlainObject(parsed)) {
    throw new Error('config: expected a JSON object');
  }
  if (parsed.schemaVersion === 1) {
    return parseLegacyV1(parsed);
  }
  return {
    config: validateV2(parsed),
    skipped: 0,
  };
}

export function validateConfig(parsed) {
  return parseConfig(parsed).config;
}

export function normalizeProviderID(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeModelID(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  const hash = raw.indexOf('#');
  return hash === -1 ? raw : raw.slice(0, hash);
}

export function normalizeTrigger(value) {
  return typeof value === 'string'
    ? value.trim().toLowerCase().replace(/\s+/g, '-')
    : '';
}
