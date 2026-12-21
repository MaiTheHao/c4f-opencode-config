import { DecisionError } from '../../core/errors/index.js';
import { validateAndNormalizeAnswers } from '../../core/schema/index.js';
import { nonEmptyString } from '../../shared/guards.js';

export function resolveDirectTarget(callInput = {}) {
  const rawTarget = callInput.target ?? callInput.model;
  const target = rawTarget && typeof rawTarget === 'object'
    ? { ...rawTarget }
    : typeof rawTarget === 'string'
      ? (() => {
        const slash = rawTarget.indexOf('/');
        return slash > 0
          ? { providerID: rawTarget.slice(0, slash), id: rawTarget.slice(slash + 1) }
          : { id: rawTarget };
      })()
      : {};
  if (!target.providerID && callInput.providerID) target.providerID = callInput.providerID;
  if (!target.id) target.id = callInput.modelID ?? callInput.id ?? callInput.modelName;
  if (!target.endpoint) target.endpoint = callInput.endpoint ?? callInput.url;
  if (!target.headers) target.headers = callInput.headers;
  return target;
}

export function extractCredentialKey(callInput = {}) {
  const key = nonEmptyString(
    callInput.key
      ?? callInput.token
      ?? callInput.credential?.key
      ?? callInput.cred?.key
      ?? callInput.apiKey,
  );
  const knownSecrets = [key, callInput.credential?.key, callInput.cred?.key].filter(Boolean);
  return { key, knownSecrets };
}

export function toQuestionEntries(questions) {
  if (!questions) return [];
  if (Array.isArray(questions)) {
    return questions.map((question, index) => [
      question?.id ?? question?.name ?? String(index),
      question,
    ]);
  }
  if (typeof questions === 'object') return Object.entries(questions);
  return [];
}

export function stringifyInstructions(instructions) {
  if (typeof instructions === 'string') return instructions;
  try {
    return JSON.stringify(instructions);
  } catch {
    return String(instructions ?? '');
  }
}

export function formatNoulInstructions(question, criteriaLabel) {
  let text = stringifyInstructions(question.instructions);
  if ((question.type === 'noul' || question.type === 'boolean' || question.type === 'predicate')
    && question.criteria && typeof question.criteria === 'object') {
    const parts = [];
    if (typeof question.criteria.true === 'string') parts.push(`true => ${question.criteria.true}`);
    if (typeof question.criteria.false === 'string') parts.push(`false => ${question.criteria.false}`);
    if (parts.length > 0) text = `${text}\n${criteriaLabel}: ${parts.join('; ')}`;
  }
  return text;
}

export function assertDirectCallReady(target, key, knownSecrets, providerLabel) {
  if (!key) {
    throw new DecisionError('decision: no credential for provider', {
      kind: 'credential',
      providerID: target.providerID,
      model: target.id,
    });
  }
  if (typeof target.endpoint !== 'string' || !target.endpoint) {
    throw new DecisionError(
      `decision: no ${providerLabel} endpoint for ${target.providerID ?? 'unknown'}/${target.id ?? 'unknown'}`,
      {
        kind: 'invalid_request',
        providerID: target.providerID,
        model: target.id,
        knownSecrets,
      },
    );
  }
}

export function validateTransportAnswers(questions, rawAnswers, bounds, { target, knownSecrets }) {
  try {
    return validateAndNormalizeAnswers(questions, rawAnswers, bounds ?? {});
  } catch (err) {
    if (err instanceof DecisionError) {
      throw new DecisionError(err.message, {
        kind: err.kind,
        status: err.status,
        detail: err.detail,
        providerID: target.providerID,
        model: target.id,
        knownSecrets,
        cause: err,
      });
    }
    throw err;
  }
}
