import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import {
  createOpencodeTransport,
  isOpencodeShapeError,
} from '../../src/modules/decision/transports/opencode.js';
import { executeOpenAIDecisions } from '../../src/modules/decision/transports/openai.js';
import { executeGoogleDecisions } from '../../src/modules/decision/transports/google.js';
import { DecisionError } from '../../src/modules/decision/core/errors/index.js';
import { normalizeDecisionRequest } from '../../src/modules/decision/core/schema/index.js';

async function startServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${port}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function standardRequest() {
  return normalizeDecisionRequest({
    state: 'The customer was double charged',
    questions: {
      urgent: { type: 'noul', instructions: 'Is it urgent?', criteria: { true: 'Needs action now', false: 'Can wait' } },
      tone: { type: 'choice', instructions: 'Pick a tone', criteria: { calm: 'Calm', firm: 'Firm' } },
      severity: { type: 'score', instructions: 'How severe?', criteria: ['low', 'mid', 'high'] },
    },
  });
}

test('openAIDecisionsMapsPredicateChoiceScoreArrayWireFormat', async (t) => {
  const received = [];
  const baseUrl = await startServer(t, async (req, res) => {
    const body = await readBody(req);
    received.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      answers: [
        { name: 'urgent', predicate: { probability: 0.9 } },
        { name: 'tone', choice: { value: 'calm', probabilities: { calm: 0.75, firm: 0.25 }, confidence: 0.75 } },
        { name: 'severity', score: { value: 1, probabilities: { level_0: 0.2, level_1: 0.5, level_2: 0.3 }, legend: { 0: 'low', 1: 'mid', 2: 'high' } } },
      ],
      usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 },
    }));
  });

  const normalized = standardRequest();
  const result = await executeOpenAIDecisions({
    target: { providerID: 'openai', id: 'gpt-6-luna', endpoint: `${baseUrl}/decisions`, headers: {} },
    key: 'sk-openai-secret-1234567890',
    state: normalized.state,
    questions: normalized.questions,
    timeoutMs: 5_000,
  });

  assert.equal(received.length, 1);
  const request = received[0];
  assert.equal(request.url, '/decisions');
  assert.equal(request.headers.authorization, 'Bearer sk-openai-secret-1234567890');
  assert.equal(request.body.model, 'gpt-6-luna');
  assert.equal(typeof request.body.input, 'string');
  assert.ok(Array.isArray(request.body.questions));
  assert.deepEqual(request.body.questions.map((q) => [q.type, q.name]), [
    ['predicate', 'urgent'],
    ['choice', 'tone'],
    ['score', 'severity'],
  ]);
  assert.match(request.body.questions[0].instructions, /Needs action now/);
  assert.ok(Array.isArray(request.body.questions[1].choices));
  assert.deepEqual(request.body.questions[1].choices, [
    { value: 'calm', description: 'Calm' },
    { value: 'firm', description: 'Firm' },
  ]);
  assert.deepEqual(request.body.questions[2].levels, [
    { label: 'low' },
    { label: 'mid' },
    { label: 'high' },
  ]);

  assert.equal(result.answers.urgent.value, true);
  assert.equal(result.answers.urgent.probability, 0.9);
  assert.equal(result.answers.tone.choice, 'calm');
  assert.equal(result.answers.tone.confidence, 0.75);
  assert.equal(result.answers.severity.score, 1);
  assert.deepEqual(result.answers.severity.probabilities, { 0: 0.2, 1: 0.5, 2: 0.3 });
  assert.deepEqual(result.answers.severity.legend, { 0: 'low', 1: 'mid', 2: 'high' });
  assert.deepEqual(result.usage, { inputTokens: 200, outputTokens: 10, totalTokens: 210 });

  // flat variant is also accepted
  const flatBase = await startServer(t, async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      answers: [
        { name: 'urgent', type: 'predicate', probability: 0.2 },
        { name: 'tone', type: 'choice', value: 'firm' },
        { name: 'severity', type: 'score', score: 2 },
      ],
      usage: { input_tokens: 5, output_tokens: 2 },
    }));
  });
  const flatResult = await executeOpenAIDecisions({
    target: { providerID: 'openai', id: 'gpt-6-luna', endpoint: `${flatBase}/decisions` },
    key: 'sk-flat-key-1234567890',
    state: normalized.state,
    questions: normalized.questions,
    timeoutMs: 5_000,
  });
  assert.equal(flatResult.answers.urgent.value, false);
  assert.equal(flatResult.answers.tone.choice, 'firm');
  assert.equal(flatResult.answers.severity.score, 2);
  assert.deepEqual(flatResult.usage, { inputTokens: 5, outputTokens: 2, totalTokens: 7 });
});

test('googleDecisionsUsesXGoogApiKeyHeaderNeverQueryParam', async (t) => {
  const received = [];
  const baseUrl = await startServer(t, async (req, res) => {
    const body = await readBody(req);
    received.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      answers: {
        urgent: { type: 'noul', noul: 0.65 },
        tone: { type: 'choice', choice: 'calm', probabilities: { calm: 0.8, firm: 0.2 } },
        severity: { type: 'score', score: 1, probabilities: { level_0: 0.3, level_1: 0.4, level_2: 0.3 } },
      },
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 4, totalTokenCount: 54 },
    }));
  });

  const normalized = standardRequest();
  const key = 'AIzaGoogleSecretKey123456789';
  const result = await executeGoogleDecisions({
    target: { providerID: 'google', id: 'gemini-decision-1', endpoint: `${baseUrl}/decisions`, headers: {} },
    key,
    state: normalized.state,
    questions: normalized.questions,
    timeoutMs: 5_000,
  });

  assert.equal(received.length, 1);
  const request = received[0];
  assert.equal(request.url, '/decisions');
  assert.equal(request.url.includes('key='), false);
  assert.equal(request.url.includes(key), false);
  assert.equal(request.headers['x-goog-api-key'], key);
  assert.equal(request.body.model, 'gemini-decision-1');
  assert.equal(request.body.questions.urgent.type, 'noul');
  assert.match(request.body.questions.urgent.instructions, /Needs action now/);
  assert.equal(request.body.questions.tone.type, 'choice');
  assert.deepEqual(request.body.questions.tone.criteria, { calm: 'Calm', firm: 'Firm' });
  assert.deepEqual(request.body.questions.severity.criteria, ['low', 'mid', 'high']);

  assert.equal(result.answers.urgent.probability, 0.65);
  assert.equal(result.answers.tone.choice, 'calm');
  assert.equal(result.answers.severity.score, 1);
  assert.deepEqual(result.usage, { inputTokens: 50, outputTokens: 4, totalTokens: 54 });
});

test('opencodeTransportDemotesOnShapeErrorButFailsClosedOnRefusal', async () => {
  const normalized = standardRequest();
  const availableCtx = {
    experimental: {
      generate: {
        decisions: async () => ({ answers: [] }),
      },
    },
  };
  const transport = createOpencodeTransport({ ctx: availableCtx });
  assert.equal(transport.status(), 'available');
  assert.equal(transport.isAvailable(), true);

  let shapeError;
  try {
    await transport.execute({
      model: { providerID: 'opencode', id: 'jev-1.13-free' },
      state: normalized.state,
      questions: normalized.questions,
      timeoutMs: 1_000,
    });
  } catch (err) {
    shapeError = err;
  }
  assert.ok(shapeError);
  assert.equal(isOpencodeShapeError(shapeError), true);
  assert.equal(transport.status(), 'demoted');
  assert.equal(transport.isAvailable(), false);

  const refusingCtx = {
    experimental: {
      generate: {
        decisions: async (request) => {
          assert.deepEqual(request.model, { providerID: 'opencode', id: 'jev-1.13-free' });
          assert.ok(Array.isArray(request.input));
          assert.equal(request.questions[0].type, 'predicate');
          return {
            answers: [{ name: 'urgent', type: 'error', reason: 'policy' }],
          };
        },
      },
    },
  };
  const refusing = createOpencodeTransport({ ctx: refusingCtx });
  await assert.rejects(
    refusing.execute({
      model: { providerID: 'opencode', id: 'jev-1.13-free' },
      state: normalized.state,
      questions: { urgent: normalized.questions.urgent },
      timeoutMs: 1_000,
    }),
    (err) => err instanceof DecisionError && err.kind === 'refusal',
  );
  assert.equal(refusing.status(), 'available', 'refusal must not demote opencode API');

  // Missing opencode API reports unavailable; missing answers array demotes.
  assert.equal(createOpencodeTransport({ ctx: {} }).status(), 'unavailable');
  const shortTransport = createOpencodeTransport({
    ctx: {
      experimental: { generate: { decisions: async () => ({ answers: [{ name: 'urgent', type: 'predicate', probability: 0.5 }] }) } },
    },
  });
  await assert.rejects(shortTransport.execute({
    model: { providerID: 'opencode', id: 'x' },
    state: normalized.state,
    questions: { urgent: normalized.questions.urgent, tone: normalized.questions.tone },
    timeoutMs: 1_000,
  }), (err) => isOpencodeShapeError(err));
  assert.equal(shortTransport.status(), 'demoted');
});

test('opencodeTransportAcceptsPlugin266DecisionContract', async () => {
  const normalized = standardRequest();
  let seenRequest;
  const ctx = {
    experimental: {
      generate: {
        decisions: async (request) => {
          seenRequest = request;
          return {
            answers: [
              { name: 'urgent', type: 'predicate', probability: 0.85 },
              {
                name: 'tone',
                type: 'choice',
                choice: 'calm',
                probabilities: [
                  { value: 'calm', probability: 0.7 },
                  { value: 'firm', probability: 0.3 },
                ],
                confidence: 0.7,
              },
              {
                name: 'severity',
                type: 'score',
                score: 1.5,
                probabilities: [
                  { value: 0, label: 'low', probability: 0.1 },
                  { value: 1, label: 'mid', probability: 0.3 },
                  { value: 2, label: 'high', probability: 0.6 },
                ],
                confidence: 0.6,
              },
            ],
            tokens: { input: 42, output: 7 },
            cost: 0.001,
            native: { provider: 'test' },
          };
        },
      },
    },
  };
  const transport = createOpencodeTransport({ ctx });
  assert.equal(transport.status(), 'available');
  const result = await transport.execute({
    model: { providerID: 'opencode', id: 'jev-1.16' },
    state: normalized.state,
    questions: normalized.questions,
    timeoutMs: 1_000,
  });
  assert.deepEqual(seenRequest.model, { providerID: 'opencode', id: 'jev-1.16' });
  assert.deepEqual(seenRequest.input, [{ type: 'text', text: normalized.state }]);
  assert.deepEqual(seenRequest.questions.map((question) => question.type), ['predicate', 'choice', 'score']);
  assert.equal(result.answers.urgent.value, true);
  assert.equal(result.answers.urgent.probability, 0.85);
  assert.equal(result.answers.tone.choice, 'calm');
  assert.deepEqual(result.answers.tone.probabilities, { calm: 0.7, firm: 0.3 });
  assert.equal(result.answers.tone.confidence, 0.7);
  assert.equal(result.answers.severity.score, 1.5);
  assert.deepEqual(result.answers.severity.probabilities, { '0': 0.1, '1': 0.3, '2': 0.6 });
  assert.deepEqual(result.usage, { inputTokens: 42, outputTokens: 7, totalTokens: 49 });
  assert.equal(transport.status(), 'available');

  // Invalid answer values also count as a OpenCode API contract fault and demote it.
  const invalid = createOpencodeTransport({
    ctx: {
      experimental: {
        generate: {
          decisions: async () => ({
            answers: [{ name: 'urgent', type: 'predicate', probability: 2 }],
          }),
        },
      },
    },
  });
  await assert.rejects(
    invalid.execute({
      model: { providerID: 'opencode', id: 'jev-1.16' },
      state: normalized.state,
      questions: { urgent: normalized.questions.urgent },
      timeoutMs: 1_000,
    }),
    (err) => isOpencodeShapeError(err),
  );
  assert.equal(invalid.status(), 'demoted');
});

test('transportsDistinguishCallerAbortFromAttemptTimeout', async (t) => {
  const normalized = standardRequest();
  const hangingBase = await startServer(t, async (req) => {
    await readBody(req);
    // intentionally never respond
  });

  const timeoutStart = Date.now();
  await assert.rejects(
    executeOpenAIDecisions({
      target: { providerID: 'openai', id: 'gpt-6-luna', endpoint: `${hangingBase}/decisions` },
      key: 'sk-timeout-key-1234567890',
      state: normalized.state,
      questions: normalized.questions,
      timeoutMs: 40,
    }),
    (err) => err instanceof DecisionError && err.kind === 'timeout' && err.retryable === true,
  );
  assert.ok(Date.now() - timeoutStart < 2_000);

  const controller = new AbortController();
  const abortPromise = executeOpenAIDecisions({
    target: { providerID: 'openai', id: 'gpt-6-luna', endpoint: `${hangingBase}/decisions` },
    key: 'sk-abort-key-1234567890',
    state: normalized.state,
    questions: normalized.questions,
    timeoutMs: 5_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(
    abortPromise,
    (err) => err instanceof DecisionError && err.kind === 'aborted' && err.retryable === false,
  );

  // Key never leaks through HTTP error messages after redaction.
  const leakingBase = await startServer(t, async (req, res) => {
    await readBody(req);
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'bad key sk-http-error-secret-999999' } }));
  });
  await assert.rejects(
    executeGoogleDecisions({
      target: { providerID: 'google', id: 'gemini-decision-1', endpoint: `${leakingBase}/decisions` },
      key: 'AIzaLeakingKey999999999999',
      state: normalized.state,
      questions: normalized.questions,
      timeoutMs: 2_000,
    }),
    (err) => {
      assert.equal(err instanceof DecisionError, true);
      assert.equal(err.kind, 'credential');
      assert.equal(JSON.stringify(err).includes('sk-http-error-secret'), false);
      assert.equal(JSON.stringify(err).includes('AIzaLeakingKey'), false);
      return true;
    },
  );
});
