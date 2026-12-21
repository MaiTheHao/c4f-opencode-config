import { isPlainObject } from '../../shared/guards.js';
import { invalidRequest } from '../errors/decision-error.js';
import { sanitizeSurrogates } from './sanitize.js';

const VALID_QUESTION_TYPES = new Set(['noul', 'boolean', 'predicate', 'choice', 'score']);
const QUESTION_OVERHEAD_TOKENS = 32;
const CHARS_PER_TOKEN = 3.5;

function normalizeInstructions(value, questionID) {
  if (typeof value === 'string') {
    const sanitized = sanitizeSurrogates(value);
    if (!sanitized.trim()) throw invalidRequest(`question ${questionID} instructions must not be empty`);
    return sanitized;
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    return sanitizeSurrogates(value);
  }
  throw invalidRequest(`question ${questionID} instructions must be a string, object, or array`);
}

function normalizeNoulCriteria(value, questionID) {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    throw invalidRequest(`question ${questionID} criteria must be a { true?, false? } map`);
  }
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key !== 'true' && key !== 'false') {
      throw invalidRequest(`question ${questionID} predicate criteria only supports true/false keys`);
    }
    if (entry === undefined || entry === null) continue;
    if (typeof entry === 'string') {
      const sanitized = sanitizeSurrogates(entry);
      if (!sanitized.trim()) throw invalidRequest(`question ${questionID} criteria.${key} must not be empty`);
      out[key] = sanitized;
    } else if (Array.isArray(entry) || isPlainObject(entry)) {
      out[key] = sanitizeSurrogates(entry);
    } else {
      throw invalidRequest(`question ${questionID} criteria.${key} must be a string, object, or array`);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeChoiceCriteria(question, questionID) {
  const source = question.criteria !== undefined ? question.criteria : question.choices;
  if (Array.isArray(source)) {
    if (source.length === 0) throw invalidRequest(`question ${questionID} choice criteria must not be empty`);
    if (source.length > 255) throw invalidRequest(`question ${questionID} supports at most 255 options`);
    const out = {};
    for (const entry of source) {
      let value;
      let description = null;
      if (typeof entry === 'string') {
        value = entry;
      } else if (isPlainObject(entry)) {
        value = typeof entry.value === 'string' ? entry.value : undefined;
        if (typeof entry.description === 'string') description = entry.description;
      }
      if (typeof value !== 'string' || !value.trim()) {
        throw invalidRequest(`question ${questionID} choice option requires a non-empty value`);
      }
      const key = sanitizeSurrogates(value.trim());
      if (Object.hasOwn(out, key)) throw invalidRequest(`question ${questionID} has duplicate choice ${key}`);
      out[key] = description === null ? null : sanitizeSurrogates(description);
    }
    return out;
  }
  if (!isPlainObject(source)) {
    throw invalidRequest(`question ${questionID} choice criteria must be a non-empty map`);
  }
  const entries = Object.entries(source);
  if (entries.length === 0) throw invalidRequest(`question ${questionID} choice criteria must not be empty`);
  if (entries.length > 255) throw invalidRequest(`question ${questionID} supports at most 255 options`);
  const out = {};
  for (const [rawKey, rawDescription] of entries) {
    const key = sanitizeSurrogates(String(rawKey)).trim();
    if (!key) throw invalidRequest(`question ${questionID} has an empty choice value`);
    if (rawDescription !== null && rawDescription !== undefined && typeof rawDescription !== 'string') {
      throw invalidRequest(`question ${questionID} choice description for ${key} must be a string or null`);
    }
    out[key] = typeof rawDescription === 'string' ? sanitizeSurrogates(rawDescription) : null;
  }
  return out;
}

function scoreLevelLimit(bounds) {
  if (Number.isInteger(bounds?.maxScoreLevels) && bounds.maxScoreLevels >= 2) {
    return Math.min(bounds.maxScoreLevels, 255);
  }
  return 10;
}

function normalizeScoreCriteria(question, questionID, bounds) {
  const source = question.criteria !== undefined ? question.criteria : question.levels;
  if (!Array.isArray(source)) {
    throw invalidRequest(`question ${questionID} score criteria must be an array of levels`);
  }
  const maxLevels = scoreLevelLimit(bounds);
  if (source.length < 2) throw invalidRequest(`question ${questionID} score requires at least 2 levels`);
  if (source.length > maxLevels) {
    throw invalidRequest(`question ${questionID} score supports at most ${maxLevels} levels`);
  }
  return source.map((entry) => {
    let label;
    if (typeof entry === 'string') label = entry;
    else if (isPlainObject(entry) && typeof entry.label === 'string') label = entry.label;
    if (typeof label !== 'string' || !label.trim()) {
      throw invalidRequest(`question ${questionID} score levels require non-empty labels`);
    }
    return sanitizeSurrogates(label);
  });
}

export function normalizeQuestions(questions, bounds = {}) {
  let entries;
  if (Array.isArray(questions)) {
    if (questions.length === 0) throw invalidRequest('questions must not be empty');
    entries = questions.map((entry, index) => {
      if (!isPlainObject(entry)) throw invalidRequest(`question at index ${index} must be an object`);
      if (typeof entry.id !== 'string' || !entry.id.trim()) {
        throw invalidRequest(`question at index ${index} requires a non-empty string id`);
      }
      return [entry.id.trim(), entry];
    });
  } else if (isPlainObject(questions)) {
    entries = Object.entries(questions);
    if (entries.length === 0) throw invalidRequest('questions must not be empty');
  } else {
    throw invalidRequest('questions must be a non-empty map or array');
  }

  const normalized = {};
  for (const [rawID, rawQuestion] of entries) {
    const id = typeof rawID === 'string' ? sanitizeSurrogates(rawID).trim() : '';
    if (!id) throw invalidRequest('question ids must be non-empty strings');
    if (Object.hasOwn(normalized, id)) throw invalidRequest(`duplicate question id: ${id}`);
    if (!isPlainObject(rawQuestion)) throw invalidRequest(`question ${id} must be an object`);
    const rawType = typeof rawQuestion.type === 'string' ? rawQuestion.type.trim().toLowerCase() : '';
    if (!VALID_QUESTION_TYPES.has(rawType)) {
      throw invalidRequest(`question ${id} has unsupported type: ${rawQuestion.type}`);
    }
    const type = rawType === 'boolean' || rawType === 'predicate' ? 'noul' : rawType;
    const instructions = normalizeInstructions(rawQuestion.instructions, id);
    const question = { id, type, instructions };
    if (type === 'noul') {
      const criteria = normalizeNoulCriteria(rawQuestion.criteria, id);
      if (criteria) question.criteria = criteria;
    } else if (type === 'choice') {
      question.criteria = normalizeChoiceCriteria(rawQuestion, id);
    } else if (type === 'score') {
      question.criteria = normalizeScoreCriteria(rawQuestion, id, bounds);
    }
    if (typeof rawQuestion.threshold === 'number' && rawQuestion.threshold >= 0 && rawQuestion.threshold <= 1) {
      question.threshold = rawQuestion.threshold;
    }
    normalized[id] = question;
  }
  return normalized;
}

/**
 * Validate and normalize a decision request. Accepts `state` or the `input`
 * alias and normalizes question types (`boolean`/`predicate` -> `noul`).
 */
export function normalizeDecisionRequest(request, bounds = {}) {
  if (!isPlainObject(request)) throw invalidRequest('decision request must be an object');
  let rawState;
  if (request.state !== undefined) rawState = request.state;
  else if (request.input !== undefined) rawState = request.input;
  else rawState = undefined;

  let state;
  if (typeof rawState === 'string') {
    if (!rawState.trim()) throw invalidRequest('state must not be an empty string');
    state = sanitizeSurrogates(rawState);
  } else if (Array.isArray(rawState) || isPlainObject(rawState)) {
    state = sanitizeSurrogates(rawState);
  } else {
    throw invalidRequest('state must be a non-empty string, object, or array');
  }

  const questions = normalizeQuestions(request.questions, bounds);
  return { state, questions };
}

/** Conservative request token estimate used for client-side context guards. */
export function estimateRequestTokens(state, questions = {}) {
  let serialized = '';
  try {
    serialized = JSON.stringify({ state, questions }) ?? '';
  } catch {
    serialized = String(state);
  }
  const byteLength = new TextEncoder().encode(serialized).length;
  const questionCount = isPlainObject(questions) ? Object.keys(questions).length : 0;
  return Math.ceil(byteLength / CHARS_PER_TOKEN) + questionCount * QUESTION_OVERHEAD_TOKENS;
}
