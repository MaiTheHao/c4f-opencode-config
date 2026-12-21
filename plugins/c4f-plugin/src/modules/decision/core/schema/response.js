import { isPlainObject } from '../../shared/guards.js';
import { DecisionError } from '../errors/decision-error.js';
import { normalizeQuestions } from './request.js';
import { sanitizeSurrogates } from './sanitize.js';

function malformed(message) {
  return new DecisionError(message, { kind: 'malformed' });
}

function isProbability(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function probabilityField(value, label) {
  if (!isProbability(value)) {
    throw malformed(`${label} must be a finite probability between 0 and 1`);
  }
  return value;
}

function normalizeChoiceAnswer(question, raw, id) {
  const choice = raw.choice !== undefined ? raw.choice : raw.value;
  if (typeof choice !== 'string' || !Object.hasOwn(question.criteria, choice)) {
    throw malformed(`answer ${id}: choice is not one of the declared criteria`);
  }
  const probabilities = {};
  if (raw.probabilities !== undefined) {
    if (!isPlainObject(raw.probabilities)) {
      throw malformed(`answer ${id}: probabilities must be an object`);
    }
    for (const [key, value] of Object.entries(raw.probabilities)) {
      if (!Object.hasOwn(question.criteria, key)) {
        throw malformed(`answer ${id}: probability key ${key} is not a declared choice`);
      }
      probabilities[key] = probabilityField(value, `answer ${id} probability ${key}`);
    }
  }
  const answer = { type: 'choice', choice, probabilities };
  if (raw.confidence !== undefined) {
    answer.confidence = probabilityField(raw.confidence, `answer ${id} confidence`);
  }
  return answer;
}

function normalizeScoreProbabilities(question, raw, id) {
  const levels = question.criteria.length;
  const normalized = {};
  if (raw.probabilities === undefined) return normalized;
  if (Array.isArray(raw.probabilities)) {
    if (raw.probabilities.length !== levels) {
      throw malformed(`answer ${id}: score probabilities must have ${levels} entries`);
    }
    raw.probabilities.forEach((value, index) => {
      normalized[String(index)] = probabilityField(value, `answer ${id} probability ${index}`);
    });
    return normalized;
  }
  if (!isPlainObject(raw.probabilities)) {
    throw malformed(`answer ${id}: probabilities must be an object or array`);
  }
  for (const [rawKey, value] of Object.entries(raw.probabilities)) {
    let key = String(rawKey);
    const levelMatch = /^level_(\d+)$/.exec(key);
    if (levelMatch) key = levelMatch[1];
    if (!/^\d+$/.test(key)) throw malformed(`answer ${id}: invalid score probability key ${rawKey}`);
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= levels) {
      throw malformed(`answer ${id}: score probability key ${rawKey} is out of range`);
    }
    const canonical = String(index);
    if (Object.hasOwn(normalized, canonical)) {
      throw malformed(`answer ${id}: duplicate score probability for level ${canonical}`);
    }
    normalized[canonical] = probabilityField(value, `answer ${id} probability ${rawKey}`);
  }
  return normalized;
}

function normalizeScoreAnswer(question, raw, id) {
  if (typeof raw.score !== 'number' || !Number.isFinite(raw.score)) {
    throw malformed(`answer ${id}: score must be a finite number`);
  }
  if (raw.score < 0 || raw.score > question.criteria.length - 1) {
    throw malformed(`answer ${id}: score must be between 0 and ${question.criteria.length - 1}`);
  }
  const answer = {
    type: 'score',
    score: raw.score,
    probabilities: normalizeScoreProbabilities(question, raw, id),
  };
  if (raw.legend !== undefined) {
    if (!isPlainObject(raw.legend)) throw malformed(`answer ${id}: legend must be an object`);
    answer.legend = sanitizeSurrogates(raw.legend);
  }
  if (raw.confidence !== undefined) {
    answer.confidence = probabilityField(raw.confidence, `answer ${id} confidence`);
  }
  return answer;
}

/**
 * Fail-closed 1-1 answer validation and normalization. Any missing/extra
 * answer, invalid probability, out-of-range choice/score, or error answer
 * throws a `DecisionError` (`malformed` or `refusal`).
 */
export function validateAndNormalizeAnswers(questions, rawAnswers, bounds = {}) {
  const normalizedQuestions = normalizeQuestions(questions, bounds);
  if (!isPlainObject(rawAnswers)) {
    if (Array.isArray(rawAnswers)) {
      const map = {};
      for (const entry of rawAnswers) {
        if (!isPlainObject(entry) || typeof entry.name !== 'string') {
          throw malformed('answers array entries require a string name');
        }
        if (Object.hasOwn(map, entry.name)) throw malformed(`duplicate answer for ${entry.name}`);
        map[entry.name] = entry;
      }
      rawAnswers = map;
    } else {
      throw malformed('answers must be an object keyed by question id');
    }
  }

  const expectedIds = Object.keys(normalizedQuestions);
  const actualIds = Object.keys(rawAnswers);
  for (const id of expectedIds) {
    if (!Object.hasOwn(rawAnswers, id)) throw malformed(`missing answer for question ${id}`);
  }
  for (const id of actualIds) {
    if (!Object.hasOwn(normalizedQuestions, id)) throw malformed(`unexpected answer for question ${id}`);
  }

  const out = {};
  const defaultThreshold = Number.isFinite(bounds?.threshold) ? bounds.threshold : 0.5;
  for (const id of expectedIds) {
    const question = normalizedQuestions[id];
    const raw = rawAnswers[id];
    if (!isPlainObject(raw)) throw malformed(`answer ${id} must be an object`);
    const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
    if (rawType === 'error') {
      const reason = typeof raw.reason === 'string' ? raw.reason : 'error';
      const message = typeof raw.message === 'string' && raw.message ? `: ${raw.message}` : '';
      throw new DecisionError(`host answer error: ${reason}${message}`, {
        kind: 'refusal',
        detail: `host answer error: ${reason}${message}`,
      });
    }
    const type = rawType === 'boolean' || rawType === 'predicate' ? 'noul' : rawType;
    if (type !== question.type) {
      throw malformed(`answer ${id}: expected type ${question.type}, got ${rawType || 'none'}`);
    }

    if (type === 'noul') {
      let probability;
      if (raw.noul !== undefined) probability = raw.noul;
      else if (raw.probability !== undefined) probability = raw.probability;
      else if (typeof raw.value === 'number') probability = raw.value;
      else if (typeof raw.value === 'boolean') probability = raw.value ? 1 : 0;
      else probability = undefined;
      if (!isProbability(probability)) {
        throw malformed(`answer ${id}: noul must be a finite probability between 0 and 1`);
      }
      const threshold = Number.isFinite(question.threshold) ? question.threshold : defaultThreshold;
      out[id] = {
        type: 'noul',
        noul: probability,
        probability,
        value: probability >= threshold,
      };
    } else if (type === 'choice') {
      out[id] = normalizeChoiceAnswer(question, raw, id);
    } else if (type === 'score') {
      out[id] = normalizeScoreAnswer(question, raw, id);
    }
  }
  return out;
}
