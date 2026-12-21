import { createHash } from 'node:crypto';

import { redactSecrets } from '../core/errors/index.js';
import { resolveModelChain } from '../core/model-ref.js';
import { isPlainObject } from '../shared/guards.js';

const PING_STATE = 'plugin init: confirm the configured judgment model answers at this deployment.';
const PING_INSTRUCTIONS = 'Availability ping - not a judgment. Reply yes.';
const ROUTING_KEYS = ['model', 'models', 'fallbacks', 'profile', 'longContext', 'timeoutMs', 'signal'];

function routingFrom(input) {
  const routed = {};
  if (!isPlainObject(input)) return routed;
  for (const key of ROUTING_KEYS) {
    if (input[key] !== undefined) routed[key] = input[key];
  }
  return routed;
}

export function createDecisionFacade({
  options,
  decide,
  catalog,
  credentials,
  opencodeTransport,
  cooldownTracker,
}) {
  const pingInflight = new Map();

  async function decideSingle(source, question) {
    const response = await decide({
      ...routingFrom(source),
      state: source.state ?? source.input,
      questions: { result: question },
    });
    return { response, answer: response.answers.result };
  }

  async function predicate(input = {}) {
    const source = isPlainObject(input) ? input : {};
    const threshold = typeof source.threshold === 'number' && source.threshold >= 0 && source.threshold <= 1
      ? source.threshold
      : 0.5;
    const question = {
      type: 'noul',
      instructions: source.instructions ?? source.question ?? 'Is this statement true?',
      threshold,
      ...(source.criteria !== undefined ? { criteria: source.criteria } : {}),
    };
    const { response, answer } = await decideSingle(source, question);
    return {
      ...response,
      answer,
      value: answer.value,
      probability: answer.probability,
      noul: answer.noul,
      threshold,
    };
  }

  async function choice(input = {}) {
    const source = isPlainObject(input) ? input : {};
    const { response, answer } = await decideSingle(source, {
      type: 'choice',
      instructions: source.instructions ?? source.question ?? 'Choose one option.',
      criteria: source.criteria ?? source.choices,
    });
    return {
      ...response,
      answer,
      choice: answer.choice,
      probabilities: answer.probabilities,
      ...(answer.confidence !== undefined ? { confidence: answer.confidence } : {}),
    };
  }

  async function score(input = {}) {
    const source = isPlainObject(input) ? input : {};
    const { response, answer } = await decideSingle(source, {
      type: 'score',
      instructions: source.instructions ?? source.question ?? 'Rate this on the provided scale.',
      criteria: source.criteria ?? source.levels,
    });
    return {
      ...response,
      answer,
      score: answer.score,
      probabilities: answer.probabilities,
      ...(answer.legend !== undefined ? { legend: answer.legend } : {}),
      ...(answer.confidence !== undefined ? { confidence: answer.confidence } : {}),
    };
  }

  async function ping(opts = {}) {
    const source = isPlainObject(opts) ? opts : {};
    const chain = resolveModelChain(options, source);
    const modelRef = chain[0];
    const longContext = source.longContext === true;
    const target = await catalog.targetFor(modelRef, { longContext });
    const transportKind = options.preferOpencodeApi && opencodeTransport.isAvailable() && target.allowOpencodeApi
      ? 'opencode'
      : 'direct';
    const fingerprint = createHash('sha256')
      .update(`${transportKind}|${target.endpoint ?? ''}|${target.canonicalRef}`)
      .digest('hex');
    if (pingInflight.has(fingerprint)) return pingInflight.get(fingerprint);

    const pingPromise = (async () => {
      try {
        const response = await decide({
          ...routingFrom(source),
          model: modelRef,
          state: PING_STATE,
          questions: {
            'deploy-check': {
              type: 'noul',
              instructions: PING_INSTRUCTIONS,
            },
          },
        });
        return { ...response, ok: true };
      } finally {
        if (pingInflight.get(fingerprint) === pingPromise) pingInflight.delete(fingerprint);
      }
    })();
    pingInflight.set(fingerprint, pingPromise);
    return pingPromise;
  }

  async function listModels() {
    return catalog.listModels();
  }

  function health() {
    const providers = {};
    for (const [providerID, provider] of Object.entries(options.providers ?? {})) {
      const described = credentials.describeSource?.(providerID) ?? {
        configured: false,
        source: undefined,
        kind: undefined,
        expiresAt: undefined,
      };
      providers[providerID] = {
        protocol: provider.protocol,
        endpoint: provider.endpoint ? redactSecrets(provider.endpoint, []) : undefined,
        maxContextTokens: provider.maxContextTokens,
        allowOpencodeApi: provider.allowOpencodeApi !== false,
        configured: described.configured,
        source: described.source,
        kind: described.kind,
        expiresAt: described.expiresAt,
      };
    }
    const profiles = {};
    for (const [name, profile] of Object.entries(options.profiles ?? {})) {
      profiles[name] = {
        models: [...(profile.models ?? [])],
        ...(profile.longContext !== undefined ? { longContext: profile.longContext } : {}),
        ...(profile.timeoutMs !== undefined ? { timeoutMs: profile.timeoutMs } : {}),
        ...(profile.threshold !== undefined ? { threshold: profile.threshold } : {}),
      };
    }
    return {
      defaultChain: [...(options.models ?? [])],
      profiles,
      opencodeApiStatus: opencodeTransport.status(),
      cooldowns: cooldownTracker.snapshot(),
      providers,
    };
  }

  async function dispose() {
    pingInflight.clear();
    cooldownTracker.clear?.();
    credentials.clearAll?.();
    catalog.invalidate?.();
  }

  return {
    predicate,
    choice,
    score,
    ping,
    listModels,
    health,
    dispose,
  };
}
