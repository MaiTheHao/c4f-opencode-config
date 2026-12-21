import { DecisionError } from '../core/errors/index.js';
import { normalizeUsage } from '../shared/usage.js';
import { requestJsonWithAbort } from './shared/http-client.js';
import {
  assertDirectCallReady,
  extractCredentialKey,
  formatNoulInstructions,
  resolveDirectTarget,
  stringifyInstructions,
  toQuestionEntries,
  validateTransportAnswers,
} from './shared/target.js';

function toGoogleQuestions(questions) {
  const out = {};
  for (const [id, question] of toQuestionEntries(questions)) {
    const type = question.type === 'boolean' || question.type === 'predicate' ? 'noul' : question.type;
    if (type === 'noul') {
      out[id] = {
        type: 'noul',
        instructions: formatNoulInstructions(question, 'Criteria'),
      };
    } else if (type === 'choice' || type === 'score') {
      out[id] = {
        type,
        instructions: stringifyInstructions(question.instructions),
        criteria: question.criteria,
      };
    } else {
      throw new DecisionError(`decision: unsupported question type ${question.type}`, {
        kind: 'invalid_request',
      });
    }
  }
  return out;
}

export async function executeGoogleDecisions(callInput = {}) {
  const target = resolveDirectTarget(callInput);
  const { key, knownSecrets } = extractCredentialKey(callInput);
  assertDirectCallReady(target, key, knownSecrets, 'Google Decisions');

  const headers = {
    ...(target.headers ?? {}),
    'Content-Type': 'application/json',
    'x-goog-api-key': key,
  };
  const body = {
    model: target.id,
    input: typeof callInput.state === 'string' ? callInput.state : JSON.stringify(callInput.state),
    questions: toGoogleQuestions(callInput.questions),
  };
  const json = await requestJsonWithAbort({
    url: target.endpoint,
    headers,
    body,
    signal: callInput.signal,
    timeoutMs: callInput.timeoutMs,
    knownSecrets,
    fetchFn: callInput.fetchFn,
    providerID: target.providerID,
    model: target.id,
  });

  if (!json || typeof json !== 'object' || !json.answers || typeof json.answers !== 'object' || Array.isArray(json.answers)) {
    throw new DecisionError('decision: malformed response (no answers)', {
      kind: 'malformed',
      detail: 'malformed response (no answers)',
      providerID: target.providerID,
      model: target.id,
      knownSecrets,
    });
  }

  const answers = validateTransportAnswers(callInput.questions, json.answers, callInput.bounds, {
    target,
    knownSecrets,
  });
  return {
    answers,
    usage: normalizeUsage(json.usageMetadata ?? json.usage),
  };
}
