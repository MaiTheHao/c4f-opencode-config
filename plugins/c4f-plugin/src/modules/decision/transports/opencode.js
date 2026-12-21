import { DecisionError } from '../core/errors/index.js';
import { validateAndNormalizeAnswers } from '../core/schema/index.js';
import { normalizeUsage } from '../shared/usage.js';
import { resolveDirectTarget, toQuestionEntries } from './shared/target.js';

function shapeError(message) {
  const error = new DecisionError(message, { kind: 'malformed', detail: message });
  error.name = 'OpencodeDecisionApiShapeError';
  Object.defineProperty(error, 'isOpencodeShapeError', {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return error;
}

export function isOpencodeShapeError(err) {
  return Boolean(err && (err.isOpencodeShapeError === true || err.name === 'OpencodeDecisionApiShapeError'));
}

function toOpencodeDecisionQuestions(questions) {
  const entries = toQuestionEntries(questions);
  if (entries.length === 0) throw shapeError('malformed response: no questions to translate');
  return entries.map(([id, question]) => {
    if (!question || typeof question !== 'object') {
      throw shapeError(`malformed response: invalid question ${id}`);
    }
    const name = String(question.id ?? id);
    const type = question.type === 'boolean' || question.type === 'predicate' ? 'noul' : question.type;
    if (type === 'noul') {
      const opencode = {
        type: 'predicate',
        name,
        instructions: question.instructions,
      };
      if (question.criteria && typeof question.criteria === 'object') {
        const criteria = {};
        if (typeof question.criteria.true === 'string') criteria.true = question.criteria.true;
        if (typeof question.criteria.false === 'string') criteria.false = question.criteria.false;
        if (Object.keys(criteria).length > 0) opencode.criteria = criteria;
      }
      return opencode;
    }
    if (type === 'choice') {
      if (!question.criteria || typeof question.criteria !== 'object' || Array.isArray(question.criteria)) {
        throw shapeError(`malformed response: choice question ${name} has no criteria map`);
      }
      const choices = Object.entries(question.criteria).map(([value, description]) => ({
        value,
        description: typeof description === 'string' ? description : '',
      }));
      if (choices.length === 0) {
        throw shapeError(`malformed response: choice question ${name} has no choices`);
      }
      return {
        type: 'choice',
        name,
        instructions: question.instructions,
        choices,
      };
    }
    if (type === 'score') {
      if (!Array.isArray(question.criteria) || question.criteria.length === 0) {
        throw shapeError(`malformed response: score question ${name} has no levels`);
      }
      return {
        type: 'score',
        name,
        instructions: question.instructions,
        levels: question.criteria.map((label) => ({
          label: typeof label === 'string' ? label : String(label ?? ''),
        })),
      };
    }
    throw shapeError(`malformed response: unsupported question type ${question.type}`);
  });
}

function toOpencodeInput(state) {
  if (typeof state === 'string') return [{ type: 'text', text: state }];
  return [{ type: 'json', value: state }];
}

function abortError(message, kind, cause) {
  return new DecisionError(message, { kind, cause });
}

function withOpencodeSignal(promise, signal, timeoutMs) {
  if (signal?.aborted) return Promise.reject(abortError('decision request aborted', 'aborted'));
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
  let timer;
  let onAbort;
  const guard = new Promise((_, reject) => {
    if (signal) {
      onAbort = () => reject(abortError('decision request aborted', 'aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => reject(abortError('decision attempt timed out', 'timeout')), ms);
  });
  return Promise.race([promise, guard]).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function opencodeChoiceValue(value) {
  return typeof value === 'boolean' ? String(value) : value;
}

function indexProbabilityEntries(raw, label) {
  const out = {};
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.value === undefined) {
      throw shapeError(`malformed response: invalid ${label} probability entry`);
    }
    const key = String(entry.value);
    if (Object.hasOwn(out, key)) {
      throw shapeError(`malformed response: duplicate ${label} probability ${key}`);
    }
    out[key] = entry.probability;
  }
  return out;
}

function opencodeChoiceProbabilities(raw) {
  return Array.isArray(raw) ? indexProbabilityEntries(raw, 'choice') : raw;
}

function opencodeScoreProbabilities(raw) {
  if (!Array.isArray(raw)) return raw;
  if (!raw.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))) {
    return raw;
  }
  return indexProbabilityEntries(raw, 'score');
}

function asOpencodeShapeError(err) {
  const detail = err instanceof Error ? err.message : String(err);
  const wrapped = shapeError(
    /^malformed response/i.test(detail) ? detail : `malformed response: ${detail}`,
  );
  if (err instanceof DecisionError && err.detail) wrapped.detail = err.detail;
  return wrapped;
}

function extractOpencodeAnswers(result, questions) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.answers)) {
    throw shapeError('malformed response: missing answers array');
  }
  const questionIds = new Set(toQuestionEntries(questions).map(([id]) => String(id)));
  const seen = new Set();
  const rawAnswers = {};

  for (const answer of result.answers) {
    if (!answer || typeof answer !== 'object') {
      throw shapeError('malformed response: invalid answer entry');
    }
    if (typeof answer.name !== 'string' || !answer.name) {
      throw shapeError('malformed response: answer is missing a name');
    }
    if (answer.type === 'error') {
      const reason = typeof answer.reason === 'string' ? answer.reason : 'error';
      const message = typeof answer.message === 'string' && answer.message ? ` - ${answer.message}` : '';
      throw new DecisionError(`decision: opencode answer error: ${reason}${message}`, {
        kind: 'refusal',
        detail: `opencode answer error: ${reason}${message}`,
      });
    }
    if (seen.has(answer.name)) {
      throw shapeError(`malformed response: duplicate answer ${answer.name}`);
    }
    seen.add(answer.name);
    if (!questionIds.has(answer.name)) {
      throw shapeError(`malformed response: answers do not match questions (${answer.name})`);
    }
    if (answer.type === 'predicate' || answer.type === 'noul') {
      rawAnswers[answer.name] = {
        type: 'noul',
        noul: answer.probability ?? answer.noul,
      };
    } else if (answer.type === 'choice') {
      rawAnswers[answer.name] = {
        type: 'choice',
        choice: opencodeChoiceValue(answer.choice),
        probabilities: opencodeChoiceProbabilities(answer.probabilities),
        confidence: answer.confidence,
      };
    } else if (answer.type === 'score') {
      rawAnswers[answer.name] = {
        type: 'score',
        score: answer.score,
        probabilities: opencodeScoreProbabilities(answer.probabilities),
        legend: answer.legend,
        confidence: answer.confidence,
      };
    } else {
      throw shapeError(`malformed response: unsupported answer type ${answer.type}`);
    }
  }
  for (const id of questionIds) {
    if (!seen.has(id)) {
      throw shapeError(`malformed response: answers do not match questions (missing ${id})`);
    }
  }
  return rawAnswers;
}

/**
 * OpenCode Decision API adapter (`ctx.experimental.generate.decisions`). Any shape
 * or contract fault permanently demotes the opencode transport for this instance;
 * genuine refusals (`type: "error"`) fail closed without demotion.
 */
export function createOpencodeTransport({ ctx } = {}) {
  let demoted = false;
  const opencodeAvailable = typeof ctx?.experimental?.generate?.decisions === 'function';

  function status() {
    if (demoted) return 'demoted';
    return opencodeAvailable ? 'available' : 'unavailable';
  }

  function isAvailable() {
    return status() === 'available';
  }

  async function execute(callInput = {}) {
    if (!isAvailable()) {
      throw new DecisionError('opencode decision API is unavailable or demoted', { kind: 'invalid_request' });
    }
    try {
      const target = resolveDirectTarget(callInput);
      const providerID = target.providerID ?? (typeof (callInput.target ?? callInput.model) === 'string' ? 'opencode' : undefined);
      const id = target.id;
      if (!providerID || !id) throw shapeError('malformed response: model target is missing');

      const state = callInput.state;
      const questions = callInput.questions;
      const opencodeQuestions = toOpencodeDecisionQuestions(questions);
      const input = toOpencodeInput(state);
      const request = {
        model: { providerID, id },
        input,
        questions: opencodeQuestions,
      };

      const result = await withOpencodeSignal(
        Promise.resolve().then(() => ctx.experimental.generate.decisions(request)),
        callInput.signal,
        callInput.timeoutMs,
      );
      const rawAnswers = extractOpencodeAnswers(result, questions);
      let answers;
      try {
        answers = validateAndNormalizeAnswers(questions, rawAnswers, callInput.bounds ?? {});
      } catch (err) {
        if (err instanceof DecisionError && err.kind === 'malformed') {
          throw asOpencodeShapeError(err);
        }
        throw err;
      }
      const usage = normalizeUsage(result.tokens ?? result.usage);
      return { answers, usage };
    } catch (err) {
      if (isOpencodeShapeError(err)) demoted = true;
      throw err;
    }
  }

  return {
    status,
    isAvailable,
    execute,
    demote() {
      demoted = true;
    },
  };
}
