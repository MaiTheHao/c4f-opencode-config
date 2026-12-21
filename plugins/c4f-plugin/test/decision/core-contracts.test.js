import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeEndpointRoute } from '../../src/modules/decision/core/endpoint.js';
import { normalizeDecisionOptions } from '../../src/modules/decision/core/options.js';
import { parseModelRef, resolveModelChain } from '../../src/modules/decision/core/model-ref.js';
import {
  estimateRequestTokens,
  normalizeDecisionRequest,
  sanitizeSurrogates,
  validateAndNormalizeAnswers,
} from '../../src/modules/decision/core/schema/index.js';
import {
  DecisionError,
  classifyDecisionFailure,
  isRetryableFailure,
  redactSecrets,
  shouldCooldownFailure,
} from '../../src/modules/decision/core/errors/index.js';
import { createCooldownTracker, runModelChain } from '../../src/modules/decision/core/resilience/index.js';

test('configMergesChainsProfilesAndGeminiAlias', () => {
  const env = {};
  const options = normalizeDecisionOptions(
    {
      model: 'gemini/gemini-decision-1',
      models: ['openai/gpt-6-luna', 'gemini/gemini-decision-1'],
      fallbacks: ['google/gemini-decision-1', 'opencode-go/jev-1.14'],
      profiles: {
        big: {
          models: ['google/gemini-decision-1'],
          longContext: true,
          timeoutMs: 45_000,
        },
      },
      cooldownMs: 999_999_999,
    },
    env,
  );

  assert.equal(options.enabled, true);
  assert.deepEqual(options.models, [
    'google/gemini-decision-1',
    'openai/gpt-6-luna',
    'opencode-go/jev-1.14',
  ]);
  assert.deepEqual(options.profiles.big.models, ['google/gemini-decision-1']);
  assert.equal(options.profiles.big.longContext, true);
  assert.equal(options.profiles.big.timeoutMs, 45_000);
  assert.equal(options.cooldownMs, 86_400_000, 'cooldown must be clamped to 24h');
  assert.equal(options.timeoutMs, 30_000);

  const envOptions = normalizeDecisionOptions({}, {
    C4F_DECISION_MODELS: 'openai/gpt-6-luna, google/gemini-decision-1',
    DECISION_MODEL: 'opencode-go/jev-1.14',
  });
  assert.deepEqual(envOptions.models, [
    'openai/gpt-6-luna',
    'google/gemini-decision-1',
    'opencode-go/jev-1.14',
  ]);

  const defaults = normalizeDecisionOptions({}, {});
  assert.deepEqual(defaults.models, ['opencode/jev-1.13-free']);
  assert.equal(defaults.cooldownMs, 3_600_000);

  const disabled = normalizeDecisionOptions({}, { C4F_DECISION: '0' });
  assert.equal(disabled.enabled, false);
  const disabledByOption = normalizeDecisionOptions({ enabled: false }, {});
  assert.equal(disabledByOption.enabled, false);
  const zeroCooldown = normalizeDecisionOptions({ cooldownMs: 0 }, {});
  assert.equal(zeroCooldown.cooldownMs, 0, 'cooldownMs 0 disables cooldown');

  const parse = parseModelRef('gemini/gemini-decision-1', options);
  assert.equal(parse.providerID, 'google');
  assert.equal(parse.id, 'gemini-decision-1');
  assert.equal(parse.canonicalRef, 'google/gemini-decision-1');
  assert.equal(parseModelRef('jev-1.13-free', options).providerID, 'opencode');

  assert.throws(() => parseModelRef('', options), (err) => err instanceof DecisionError && err.kind === 'invalid_request');
  assert.throws(() => parseModelRef('google/', options), (err) => err instanceof DecisionError && err.kind === 'invalid_request');

  const customGemini = normalizeDecisionOptions({
    providers: {
      gemini: { protocol: 'google-decisions', baseURL: 'https://gemini.example.test/v1' },
    },
  }, {});
  assert.equal(parseModelRef('gemini/gemini-decision-1', customGemini).providerID, 'gemini');
  assert.equal(
    customGemini.providers.gemini.endpoint,
    'https://gemini.example.test/v1/decisions',
  );
  assert.equal(customGemini.providers.openai.protocol, 'openai-decisions');
  assert.equal(customGemini.providers.google.protocol, 'google-decisions');
  assert.equal(customGemini.providers.opencode.protocol, 'systemone');
  assert.equal(customGemini.providers['opencode-go'].protocol, 'systemone');

  assert.deepEqual(resolveModelChain(options, { profile: 'big' }), ['google/gemini-decision-1']);
  assert.deepEqual(
    resolveModelChain(options, { model: 'openai/gpt-6-luna' }),
    ['openai/gpt-6-luna', 'google/gemini-decision-1', 'opencode-go/jev-1.14'],
  );
  assert.deepEqual(
    resolveModelChain(options, { models: ['gemini/gemini-decision-1'] }),
    ['google/gemini-decision-1'],
  );
  assert.throws(
    () => resolveModelChain(options, { profile: 'missing' }),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );

  assert.throws(
    () => normalizeDecisionOptions({ profiles: { empty: { models: [] } } }, {}),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
});

test('endpointRouteEnforcesTlsAndSkipsPlaceholders', () => {
  assert.equal(
    normalizeEndpointRoute('https://opencode.ai/inference/systemone/v1/', 'systemone'),
    'https://opencode.ai/inference/systemone/v1/systemone',
  );
  assert.equal(
    normalizeEndpointRoute('https://opencode.ai/inference/systemone/v1/systemone', 'systemone'),
    'https://opencode.ai/inference/systemone/v1/systemone',
  );
  assert.equal(
    normalizeEndpointRoute('https://api.openai.com/v1', 'openai-decisions'),
    'https://api.openai.com/v1/decisions',
  );
  assert.equal(
    normalizeEndpointRoute('https://generativelanguage.googleapis.com/v1beta', 'google-decisions'),
    'https://generativelanguage.googleapis.com/v1beta/decisions',
  );
  assert.equal(
    normalizeEndpointRoute('${API_BASE}/v1', 'systemone'),
    undefined,
    'unresolved placeholders are skipped',
  );

  assert.throws(
    () => normalizeEndpointRoute('http://example.com/v1', 'systemone'),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
  assert.throws(
    () => normalizeEndpointRoute('ftp://example.com/v1', 'systemone'),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
  assert.equal(
    normalizeEndpointRoute('http://127.0.0.1:8080/v1', 'systemone'),
    'http://127.0.0.1:8080/v1/systemone',
  );
  assert.equal(
    normalizeEndpointRoute('http://localhost:8080/v1', 'openai-decisions'),
    'http://localhost:8080/v1/decisions',
  );
  assert.equal(
    normalizeEndpointRoute('http://[::1]:8080/v1', 'systemone'),
    'http://[::1]:8080/v1/systemone',
  );
  assert.equal(
    normalizeEndpointRoute('http://example.com/v1', 'systemone', { allowInsecureHttp: true }),
    'http://example.com/v1/systemone',
  );
});

test('schemaNormalizesQuestionsAndRejectsMalformedAnswers', () => {
  const normalized = normalizeDecisionRequest(
    {
      state: 'My card was charged twice and I need a refund today',
      questions: [
        { id: 'urgent', type: 'boolean', instructions: 'Is this urgent?' },
        {
          id: 'tone',
          type: 'choice',
          instructions: 'Pick a tone',
          criteria: { calm: 'Calm reply', firm: 'Firm reply' },
        },
        { id: 'severity', type: 'score', instructions: 'How severe?', criteria: ['low', 'mid', 'high'] },
      ],
    },
    { maxScoreLevels: 255 },
  );

  assert.equal(normalized.questions.urgent.type, 'noul');
  assert.equal(normalized.questions.tone.type, 'choice');
  assert.equal(normalized.questions.severity.type, 'score');
  assert.deepEqual(normalized.questions.severity.criteria, ['low', 'mid', 'high']);

  const aliased = normalizeDecisionRequest(
    {
      input: { message: 'refund' },
      questions: { ok: { type: 'predicate', instructions: 'ok?' } },
    },
    {},
  );
  assert.deepEqual(aliased.state, { message: 'refund' });
  assert.equal(aliased.questions.ok.type, 'noul');

  assert.throws(
    () => normalizeDecisionRequest({ state: undefined, questions: { q: { type: 'noul', instructions: 'x' } } }, {}),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
  assert.throws(
    () => normalizeDecisionRequest({ state: '   ', questions: { q: { type: 'noul', instructions: 'x' } } }, {}),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
  assert.throws(
    () => normalizeDecisionRequest({ state: 42, questions: { q: { type: 'noul', instructions: 'x' } } }, {}),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
  assert.throws(
    () => normalizeDecisionRequest({ state: 'x', questions: {} }, {}),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
  assert.throws(
    () => normalizeDecisionRequest({
      state: 'x',
      questions: [
        { id: 'dup', type: 'noul', instructions: 'a' },
        { id: 'dup', type: 'noul', instructions: 'b' },
      ],
    }, {}),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
  assert.throws(
    () => normalizeDecisionRequest({
      state: 'x',
      questions: { q: { type: 'choice', instructions: 'pick', criteria: {} } },
    }, {}),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
  );
  assert.throws(
    () => normalizeDecisionRequest({
      state: 'x',
      questions: {
        q: {
          type: 'score',
          instructions: 'rate',
          criteria: Array.from({ length: 11 }, (_, index) => `level-${index}`),
        },
      },
    }, {}),
    (err) => err instanceof DecisionError && err.kind === 'invalid_request',
    'default max score levels is 10',
  );
  assert.doesNotThrow(() => normalizeDecisionRequest({
    state: 'x',
    questions: {
      q: {
        type: 'score',
        instructions: 'rate',
        criteria: Array.from({ length: 11 }, (_, index) => `level-${index}`),
      },
    },
  }, { maxScoreLevels: 255 }));

  assert.equal(sanitizeSurrogates('a\uD800b\uDC00c'), 'a\uFFFDb\uFFFDc');
  assert.equal(sanitizeSurrogates('ok 😀'), 'ok 😀');
  assert.deepEqual(sanitizeSurrogates({ a: ['x\uD800y'] }), { a: ['x\uFFFDy'] });

  const answers = validateAndNormalizeAnswers(normalized.questions, {
    urgent: { type: 'noul', noul: 0.8 },
    tone: { type: 'choice', choice: 'calm', probabilities: { calm: 0.7, firm: 0.3 }, confidence: 0.7 },
    severity: {
      type: 'score',
      score: 2,
      probabilities: { level_0: 0.1, level_1: 0.2, level_2: 0.7 },
      legend: { 0: 'low', 1: 'mid', 2: 'high' },
      confidence: 0.7,
    },
  });

  assert.deepEqual(answers.urgent, { type: 'noul', noul: 0.8, probability: 0.8, value: true });
  assert.equal(answers.tone.choice, 'calm');
  assert.deepEqual(answers.tone.probabilities, { calm: 0.7, firm: 0.3 });
  assert.deepEqual(answers.severity.probabilities, { 0: 0.1, 1: 0.2, 2: 0.7 });
  assert.deepEqual(answers.severity.legend, { 0: 'low', 1: 'mid', 2: 'high' });

  const arrayScore = validateAndNormalizeAnswers(
    { severity: normalized.questions.severity },
    { severity: { type: 'score', score: 1, probabilities: [0.2, 0.5, 0.3] } },
  );
  assert.deepEqual(arrayScore.severity.probabilities, { 0: 0.2, 1: 0.5, 2: 0.3 });

  const malformed = (rawAnswers) => assert.throws(
    () => validateAndNormalizeAnswers(normalized.questions, rawAnswers),
    (err) => err instanceof DecisionError && err.kind === 'malformed',
  );
  const { tone, severity } = answers;
  malformed({ urgent: answers.urgent, tone, severity: undefined });
  malformed({ urgent: answers.urgent, tone, severity, extra: { type: 'noul', noul: 0.5 } });
  malformed({ ...answers, urgent: { type: 'noul', noul: 1.2 } });
  malformed({ ...answers, urgent: { type: 'noul', noul: Number.NaN } });
  malformed({ ...answers, tone: { type: 'choice', choice: 'evil' } });
  malformed({ ...answers, tone: { type: 'choice', choice: 'calm', probabilities: { calm: 2 } } });
  malformed({ ...answers, severity: { type: 'score', score: -1 } });
  malformed({ ...answers, severity: { type: 'score', score: 3 } });

  const tokens = estimateRequestTokens(normalized.state, normalized.questions);
  assert.ok(tokens > 0);
  const bigTokens = estimateRequestTokens('x'.repeat(35_000), normalized.questions);
  assert.ok(bigTokens > tokens);
});

test('errorClassifierDistinguishesQuotaOverflowOutageAndAuth', () => {
  const classify = (err, context) => classifyDecisionFailure(err, context);

  assert.equal(classify({ status: 402, message: 'insufficient funds' }).kind, 'quota');
  assert.equal(
    classify({ status: 429, body: { error: { message: 'RESOURCE_EXHAUSTED' } } }).kind,
    'quota',
  );
  assert.equal(
    classify({ status: 429, body: { error: { code: 'insufficient_quota', message: 'no credit' } } }).kind,
    'quota',
  );
  assert.equal(classify({ status: 429, message: 'rate limit exceeded' }).kind, 'rate_limit');
  assert.equal(classify({ status: 413, message: 'request too large' }).kind, 'context_overflow');
  assert.equal(classify({ status: 400, message: 'context_length_exceeded' }).kind, 'context_overflow');
  assert.equal(
    classify({ status: 400, message: 'prompt is too long for this model' }).kind,
    'context_overflow',
  );
  assert.equal(
    classify({ status: 422, message: 'Upstream request failed: Endpoint is unavailable' }).kind,
    'outage',
  );
  assert.equal(classify({ status: 503, message: 'service unavailable' }).kind, 'outage');
  assert.equal(classify({ status: 401, message: 'invalid credentials' }).kind, 'credential');
  assert.equal(classify({ status: 403, message: 'FreeTierError' }).kind, 'gate');
  assert.equal(classify({ status: 400, message: 'unknown model: gpt-x' }).kind, 'model');
  assert.equal(classify({ status: 400, message: 'invalid request payload' }).kind, 'invalid_request');
  assert.equal(classify({ status: 408, message: 'request timeout' }).kind, 'timeout');
  assert.equal(classify({ status: 425, message: 'too early' }).kind, 'timeout');
  assert.equal(classify({ name: 'TimeoutError', message: 'signal timed out' }).kind, 'timeout');
  assert.equal(classify({ code: 'ECONNREFUSED', message: 'connect failed' }).kind, 'network');
  assert.equal(
    classify({ message: 'fetch failed', cause: { code: 'ENOTFOUND' } }).kind,
    'network',
  );
  assert.equal(classify({ message: 'socket', cause: { cause: { code: 'UND_ERR_SOCKET' } } }).kind, 'network');
  assert.equal(classify(new DOMException('aborted', 'AbortError')).kind, 'aborted');
  assert.equal(classify(new DecisionError('refused', { kind: 'refusal' })).kind, 'refusal');
  assert.equal(classify(new DecisionError('bad shape', { kind: 'malformed' })).kind, 'malformed');
  assert.equal(classify(new DecisionError('no endpoint', { kind: 'invalid_request' })).kind, 'invalid_request');
  assert.equal(classify(new DecisionError('context too big', { kind: 'context_overflow' })).kind, 'context_overflow');

  const retryable = ['quota', 'rate_limit', 'context_overflow', 'timeout', 'outage', 'network'];
  const nonRetryable = ['credential', 'gate', 'model', 'invalid_request', 'refusal', 'malformed', 'aborted'];
  for (const kind of retryable) {
    assert.equal(isRetryableFailure(kind), true, `${kind} retryable`);
    assert.equal(shouldCooldownFailure(kind), kind !== 'context_overflow', `${kind} cooldown`);
  }
  for (const kind of nonRetryable) {
    assert.equal(isRetryableFailure(kind), false, `${kind} non-retryable`);
    assert.equal(shouldCooldownFailure(kind), false, `${kind} no cooldown`);
  }

  const net = classify(new DecisionError('fallback', { kind: 'network', status: 503, detail: 'ECONNRESET' }));
  assert.equal(net.kind, 'network');
  assert.equal(net.retryable, true);
  assert.equal(net.status, 503);
  assert.match(net.detail, /ECONNRESET/);
});

test('redactSecretsStripsTokensFromErrorAndJson', () => {
  const apiKey = 'sk-live-secret-1234567890';
  const oauthToken = 'oauth-super-secret-token-value';
  const googleKey = 'AIzaSecretKeyValue123456';
  const raw = `failed with ${apiKey} and Bearer secret-tok and x-goog-api-key: ${googleKey}`;

  const redacted = redactSecrets(raw, [apiKey]);
  assert.doesNotMatch(redacted, /sk-live-secret|secret-tok|AIza/);
  assert.match(redacted, /\[REDACTED\]/);
  assert.equal(redactSecrets(`token=${oauthToken}`, [oauthToken]), 'token=[REDACTED]');

  const err = new DecisionError(`decision: 500 - ${raw}`, {
    kind: 'outage',
    status: 500,
    providerID: 'openai',
    model: 'gpt-6-luna',
    detail: `upstream body: ${raw} plus ${oauthToken}`,
    knownSecrets: [oauthToken],
    attempts: [
      { model: 'openai/gpt-6-luna', message: `Bearer ${oauthToken}`, detail: raw },
    ],
  });

  const serialized = JSON.stringify(err);
  for (const secret of [apiKey, 'secret-tok', googleKey, oauthToken]) {
    assert.equal(err.message.includes(secret), false, 'message leaks secret');
    assert.equal(err.detail.includes(secret), false, 'detail leaks secret');
    assert.equal(serialized.includes(secret), false, 'json leaks secret');
  }
  assert.equal(err.message.includes('[REDACTED]'), true);
  assert.equal(err.detail.includes('[REDACTED]'), true);
  assert.equal(serialized.includes('[REDACTED]'), true);

  const json = JSON.parse(serialized);
  assert.equal(json.kind, 'outage');
  assert.equal(json.status, 500);
  assert.equal(json.providerID, 'openai');
  assert.equal(json.model, 'gpt-6-luna');
  assert.equal(json.retryable, true);
  assert.ok(Array.isArray(json.attempts));
  assert.equal(serialized.includes(oauthToken), false);

  const built = new DecisionError('raw', {
    kind: 'credential',
    attempts: [{ message: `Authorization: Bearer abc.def.ghi` }],
  });
  assert.equal(JSON.stringify(built).includes('abc.def.ghi'), false);
  assert.equal(built.retryable, false);
});

test('runModelChainHonorsCooldownKeepsLastAndPreservesPrimaryFault', async () => {
  let now = 1_000;
  const clock = { now: () => now };
  const tracker = createCooldownTracker({ cooldownMs: 1_000, clock });
  const outage = (label) => new DecisionError(label, { kind: 'outage', status: 503 });

  const primaryFault = outage('primary-503');
  const seen = [];
  const result = await runModelChain({
    chain: ['m1', 'm2'],
    cooldownTracker: tracker,
    attempt: async (model) => {
      seen.push(model);
      if (model === 'm1') throw primaryFault;
      return { ok: 'from-m2' };
    },
  });
  assert.deepEqual(result, { ok: 'from-m2' });
  assert.deepEqual(seen, ['m1', 'm2']);
  assert.equal(tracker.isCoolingDown('m1'), true);
  assert.equal(tracker.isCoolingDown('m2'), false);

  const selection = tracker.selectRunnableChain(['m1', 'm2']);
  assert.deepEqual(selection.chain, ['m2']);
  assert.equal(selection.skippedPrimary, true);

  const secondSeen = [];
  const second = await runModelChain({
    chain: ['m1', 'm2'],
    cooldownTracker: tracker,
    attempt: async (model) => {
      secondSeen.push(model);
      return 'ok';
    },
  });
  assert.equal(second, 'ok');
  assert.deepEqual(secondSeen, ['m2'], 'cooled primary must be skipped');

  now += 1_001;
  assert.equal(tracker.isCoolingDown('m1'), false);
  const thirdSeen = [];
  await runModelChain({
    chain: ['m1', 'm2'],
    cooldownTracker: tracker,
    attempt: async (model) => {
      thirdSeen.push(model);
      return 'ok';
    },
  });
  assert.deepEqual(thirdSeen, ['m1'], 'expired cooldown becomes runnable again');

  // Single-element chain is always attempted even while cooling down.
  const singleTracker = createCooldownTracker({ cooldownMs: 10_000, clock });
  singleTracker.noteFailure('only', 'outage', outage('only-fault'));
  const singleSelection = singleTracker.selectRunnableChain(['only']);
  assert.deepEqual(singleSelection.chain, ['only']);
  const singleSeen = [];
  await runModelChain({
    chain: ['only'],
    cooldownTracker: singleTracker,
    attempt: async (model) => {
      singleSeen.push(model);
      return 'single-ok';
    },
  });
  assert.deepEqual(singleSeen, ['only']);

  // All-cooled chain keeps its final element.
  const allTracker = createCooldownTracker({ cooldownMs: 10_000, clock });
  allTracker.noteFailure('a', 'outage');
  allTracker.noteFailure('b', 'outage');
  assert.deepEqual(allTracker.selectRunnableChain(['a', 'b']).chain, ['b']);

  // Exhausted chain after the primary was demoted preserves the primary fault.
  const faultTracker = createCooldownTracker({ cooldownMs: 10_000, clock });
  const firstA = outage('first-primary');
  const firstB = outage('first-fallback');
  await assert.rejects(
    runModelChain({
      chain: ['p', 'f'],
      cooldownTracker: faultTracker,
      attempt: async (model) => {
        if (model === 'p') throw firstA;
        throw firstB;
      },
    }),
    (err) => err === firstB,
  );
  assert.equal(faultTracker.isCoolingDown('p'), true);
  assert.equal(faultTracker.isCoolingDown('f'), true);
  const laterFallback = outage('later-fallback');
  await assert.rejects(
    runModelChain({
      chain: ['p', 'f'],
      cooldownTracker: faultTracker,
      attempt: async () => {
        throw laterFallback;
      },
    }),
    (err) => err === firstA,
    'must surface the original primary fault',
  );

  // context_overflow falls back without cooldown.
  const overflowTracker = createCooldownTracker({ cooldownMs: 10_000, clock });
  const overflowSeen = [];
  const overflowResult = await runModelChain({
    chain: ['small', 'large'],
    cooldownTracker: overflowTracker,
    attempt: async (model) => {
      overflowSeen.push(model);
      if (model === 'small') throw new DecisionError('context too large', { kind: 'context_overflow' });
      return 'large-ok';
    },
  });
  assert.equal(overflowResult, 'large-ok');
  assert.deepEqual(overflowSeen, ['small', 'large']);
  assert.equal(overflowTracker.isCoolingDown('small'), false);
  const repeatSeen = [];
  await runModelChain({
    chain: ['small', 'large'],
    cooldownTracker: overflowTracker,
    attempt: async (model) => {
      repeatSeen.push(model);
      return 'small-again';
    },
  });
  assert.deepEqual(repeatSeen, ['small']);

  // Non-retryable stops immediately without cooldown.
  const authTracker = createCooldownTracker({ cooldownMs: 10_000, clock });
  const authSeen = [];
  await assert.rejects(
    runModelChain({
      chain: ['p', 'f'],
      cooldownTracker: authTracker,
      attempt: async (model) => {
        authSeen.push(model);
        throw new DecisionError('bad key', { kind: 'credential', status: 401 });
      },
    }),
    (err) => err.kind === 'credential',
  );
  assert.deepEqual(authSeen, ['p']);
  assert.equal(authTracker.isCoolingDown('p'), false);

  // Caller abort stops immediately.
  const controller = new AbortController();
  controller.abort();
  const abortSeen = [];
  await assert.rejects(
    runModelChain({
      chain: ['p', 'f'],
      signal: controller.signal,
      cooldownTracker: createCooldownTracker({ cooldownMs: 10_000, clock }),
      attempt: async (model) => {
        abortSeen.push(model);
        return 'never';
      },
    }),
    (err) => err.kind === 'aborted',
  );
  assert.deepEqual(abortSeen, []);

  const snapshot = tracker.snapshot();
  const keys = Object.keys(snapshot);
  assert.ok(Array.isArray(keys));
  tracker.clear();
  assert.equal(tracker.isCoolingDown('anything'), false);
});
