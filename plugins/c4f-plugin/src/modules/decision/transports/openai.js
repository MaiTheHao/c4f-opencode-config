import { DecisionError } from '../core/errors/index.js';
import { normalizeUsage } from '../shared/usage.js';
import { requestJsonWithAbort } from './shared/http-client.js';
import {
  assertDirectCallReady,
  extractCredentialKey,
  formatNoulInstructions,
  resolveDirectTarget,
  toQuestionEntries,
  validateTransportAnswers,
} from './shared/target.js';

function toOpenAIQuestions(questions) {
  const out = [];
  for (const [id, question] of toQuestionEntries(questions)) {
    const name = String(question.id ?? id);
    const type = question.type === 'boolean' || question.type === 'predicate' ? 'noul' : question.type;
    const instructions = formatNoulInstructions(question, 'Rubric');
    if (type === 'noul') {
      out.push({ type: 'predicate', name, instructions });
    } else if (type === 'choice') {
      const choices = Object.entries(question.criteria ?? {}).map(([value, description]) => ({
        value,
        description: typeof description === 'string' ? description : '',
      }));
      out.push({ type: 'choice', name, instructions, choices });
    } else if (type === 'score') {
      const levels = (question.criteria ?? []).map((label) => ({
        label: typeof label === 'string' ? label : String(label ?? ''),
      }));
      out.push({ type: 'score', name, instructions, levels });
    } else {
      throw new DecisionError(`decision: unsupported question type ${question.type}`, {
        kind: 'invalid_request',
      });
    }
  }
  return out;
}

function malformed(message, options = {}) {
  return new DecisionError(`decision: malformed response (${message})`, {
    kind: 'malformed',
    detail: message,
    providerID: options.providerID,
    model: options.model,
    knownSecrets: options.knownSecrets,
  });
}

function convertOpenAIAnswer(item, context) {
  if (!item || typeof item !== 'object') throw malformed('invalid answer entry', context);
  const type = String(item.type ?? '').toLowerCase();
  if (type === 'error') {
    return { type: 'error', reason: item.reason ?? item.message ?? 'error' };
  }
  if (item.predicate !== undefined) {
    if (typeof item.predicate === 'number') return { type: 'noul', noul: item.predicate };
    if (item.predicate && typeof item.predicate === 'object') {
      return {
        type: 'noul',
        noul: item.predicate.probability ?? item.predicate.noul ?? item.predicate.value,
      };
    }
  }
  if (item.choice !== undefined) {
    if (typeof item.choice === 'string') {
      return {
        type: 'choice',
        choice: item.choice,
        probabilities: item.probabilities,
        confidence: item.confidence,
      };
    }
    if (item.choice && typeof item.choice === 'object') {
      return {
        type: 'choice',
        choice: item.choice.value ?? item.choice.choice,
        probabilities: item.choice.probabilities ?? item.probabilities,
        confidence: item.choice.confidence ?? item.confidence,
      };
    }
  }
  if (item.score !== undefined) {
    if (typeof item.score === 'number') {
      return {
        type: 'score',
        score: item.score,
        probabilities: item.probabilities,
        confidence: item.confidence,
        legend: item.legend,
      };
    }
    if (item.score && typeof item.score === 'object') {
      return {
        type: 'score',
        score: item.score.value ?? item.score.score,
        probabilities: item.score.probabilities ?? item.probabilities,
        confidence: item.score.confidence ?? item.confidence,
        legend: item.score.legend ?? item.legend,
      };
    }
  }
  if (type === 'predicate' || type === 'noul' || type === 'boolean') {
    return { type: 'noul', noul: item.probability ?? item.noul ?? item.value };
  }
  if (type === 'choice') {
    return {
      type: 'choice',
      choice: typeof item.choice === 'string' ? item.choice : item.value,
      probabilities: item.probabilities,
      confidence: item.confidence,
    };
  }
  if (type === 'score') {
    return {
      type: 'score',
      score: item.score ?? item.value,
      probabilities: item.probabilities,
      confidence: item.confidence,
      legend: item.legend,
    };
  }
  throw malformed(`unsupported answer for ${item.name ?? 'unknown'}`, context);
}

export async function executeOpenAIDecisions(callInput = {}) {
  const target = resolveDirectTarget(callInput);
  const { key, knownSecrets } = extractCredentialKey(callInput);
  const context = { providerID: target.providerID, model: target.id, knownSecrets };
  assertDirectCallReady(target, key, knownSecrets, 'OpenAI Decisions');

  const headers = {
    ...(target.headers ?? {}),
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
  const body = {
    model: target.id,
    input: typeof callInput.state === 'string' ? callInput.state : JSON.stringify(callInput.state),
    questions: toOpenAIQuestions(callInput.questions),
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

  if (!json || typeof json !== 'object' || !Array.isArray(json.answers)) {
    throw malformed('no answers array', context);
  }
  const rawAnswers = {};
  for (const item of json.answers) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name) {
      throw malformed('answer entry is missing a name', context);
    }
    if (Object.hasOwn(rawAnswers, item.name)) {
      throw malformed(`duplicate answer for ${item.name}`, context);
    }
    rawAnswers[item.name] = convertOpenAIAnswer(item, context);
  }

  const answers = validateTransportAnswers(callInput.questions, rawAnswers, callInput.bounds, {
    target,
    knownSecrets,
  });
  return {
    answers,
    usage: normalizeUsage(json.usage),
  };
}
