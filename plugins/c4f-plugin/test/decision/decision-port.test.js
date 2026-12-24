import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setup } from '../../src/setup.js';
import { registry } from '../../src/modules/registry.js';
import * as decisionModule from '../../src/modules/decision/index.js';
import {
  createDecisionPort,
  getDecisionPort,
  run as runDecision,
} from '../../src/modules/decision/index.js';
import { DecisionError } from '../../src/modules/decision/core/errors/index.js';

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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function openAIAnswersFor(questions) {
  return (questions ?? []).map((question) => {
    if (question.type === 'predicate') {
      return { name: question.name, predicate: { probability: 0.8 } };
    }
    if (question.type === 'choice') {
      return { name: question.name, choice: { value: question.choices?.[0]?.value ?? 'a' } };
    }
    const levels = question.levels?.length ?? 2;
    return { name: question.name, score: { value: levels > 2 ? 1 : 0, probabilities: {} } };
  });
}

function googleAnswersFor(questions) {
  const answers = {};
  for (const [id, question] of Object.entries(questions ?? {})) {
    if (question.type === 'noul') {
      answers[id] = { type: 'noul', noul: 0.7 };
    } else if (question.type === 'choice') {
      const first = Object.keys(question.criteria ?? { a: '' })[0];
      answers[id] = { type: 'choice', choice: first, probabilities: { [first]: 0.8 } };
    } else if (question.type === 'score') {
      answers[id] = { type: 'score', score: 1, probabilities: {} };
    }
  }
  return answers;
}

function opencodeAnswersFor(questions) {
  return (questions ?? []).map((question) => {
    if (question.type === 'predicate') {
      return { name: question.name, type: 'predicate', probability: 0.8 };
    }
    if (question.type === 'choice') {
      return {
        name: question.name,
        type: 'choice',
        choice: question.choices?.[0]?.value ?? 'a',
        probabilities: (question.choices ?? []).map((choice, index) => ({
          value: choice.value,
          probability: index === 0 ? 0.9 : 0.1,
        })),
        confidence: 0.9,
      };
    }
    const levels = question.levels ?? [];
    return {
      name: question.name,
      type: 'score',
      score: levels.length > 2 ? 1 : 0,
      probabilities: levels.map((level, index) => ({
        value: index,
        label: level.label,
        probability: index === 0 ? 0.8 : 0.2,
      })),
      confidence: 0.8,
    };
  });
}

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'c4f-decision-port-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function offlineDeps(root, extra = {}) {
  return {
    env: {
      XDG_DATA_HOME: join(root, 'empty-xdg'),
      HOME: root,
      OPENCODE_VERSION: '2.6.5',
    },
    fetchFn: async () => {
      throw new Error('offline catalog');
    },
    execFileFn: async () => ({ stdout: '[]' }),
    readStoreDb: async () => undefined,
    ...extra,
  };
}

test('pluginRegistryExposesDecisionPortToDownstreamModulesWithoutRegisteringTools', async (t) => {
  const root = await tempRoot(t);
  assert.equal(Object.keys(registry)[0], 'decision', 'decision must be the first registry entry');
  assert.equal(registry.decision, decisionModule);

  let toolTransformCalls = 0;
  let seenPort = null;
  const ctx = {
    env: { XDG_DATA_HOME: join(root, 'empty-xdg'), HOME: root },
    options: {},
    location: { directory: root },
    tool: {
      transform() {
        toolTransformCalls += 1;
        throw new Error('decision module must never register tools');
      },
    },
  };
  const consumer = {
    id: 'consumer',
    async run(innerCtx) {
      seenPort = getDecisionPort(innerCtx);
      return { id: 'consumer', dispose: async () => {} };
    },
  };

  const dispose = await setup(ctx, {
    decision: decisionModule,
    consumer,
  });
  assert.ok(seenPort);
  assert.equal(typeof seenPort.decide, 'function');
  assert.equal(getDecisionPort(ctx), seenPort);
  assert.equal(toolTransformCalls, 0);

  await dispose();
  assert.equal(getDecisionPort(ctx), null);

  const disabledCtx = {
    env: { XDG_DATA_HOME: join(root, 'empty-xdg'), HOME: root },
    options: {},
    location: { directory: root },
    tool: { transform: () => { toolTransformCalls += 1; } },
  };
  const disabledHandle = await decisionModule.run(disabledCtx, { enabled: false });
  assert.equal(disabledHandle.port, null);
  assert.equal(getDecisionPort(disabledCtx), null);

  const envDisabledCtx = {
    env: { C4F_DECISION: '0', XDG_DATA_HOME: join(root, 'empty-xdg'), HOME: root },
    options: {},
    location: { directory: root },
    tool: { transform: () => { toolTransformCalls += 1; } },
  };
  const envDisabled = await runDecision(envDisabledCtx, {});
  assert.equal(envDisabled.port, null);
  assert.equal(getDecisionPort(envDisabledCtx), null);
  assert.equal(toolTransformCalls, 0);
});

test('endToEndMultiProviderFallbackAcrossOpencodeApiOpenAIAndGoogle', async (t) => {
  const root = await tempRoot(t);
  const opencode = { mode: 'quota', calls: 0 };
  const openai = { mode: 'ok', requests: [] };
  const google = { mode: 'ok', requests: [] };

  const ctx = {
    env: { XDG_DATA_HOME: join(root, 'empty-xdg'), HOME: root, OPENCODE_VERSION: '2.6.5' },
    location: { directory: root },
    experimental: {
      generate: {
        decisions: async (request) => {
          opencode.calls += 1;
          if (opencode.mode === 'quota') {
            const error = new Error('insufficient funds');
            error.status = 402;
            throw error;
          }
          return {
            answers: opencodeAnswersFor(request.questions),
            tokens: { input: 10, output: 2 },
          };
        },
      },
    },
  };

  const openaiBase = await startServer(t, async (req, res) => {
    const body = await readJsonBody(req);
    openai.requests.push({ url: req.url, headers: req.headers, body });
    if (openai.mode === 'outage') {
      sendJson(res, 503, { error: { message: 'upstream unavailable' } });
      return;
    }
    sendJson(res, 200, {
      answers: openAIAnswersFor(body.questions),
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
  });
  const googleBase = await startServer(t, async (req, res) => {
    const body = await readJsonBody(req);
    google.requests.push({ url: req.url, headers: req.headers, body });
    if (google.mode === 'outage') {
      sendJson(res, 503, { error: { message: 'unavailable' } });
      return;
    }
    sendJson(res, 200, {
      answers: googleAnswersFor(body.questions),
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 3, totalTokenCount: 14 },
    });
  });

  const input = {
    models: ['opencode-go/jev-1.14', 'openai/gpt-6-luna', 'google/gemini-decision-1'],
    providers: {
      openai: {
        allowOpencodeApi: false,
        baseURL: `${openaiBase}/v1`,
        apiKey: 'sk-e2e-openai-secret-222222',
      },
      google: {
        allowOpencodeApi: false,
        baseURL: `${googleBase}/v1beta`,
        apiKey: 'AIzaE2eGoogleSecret33333333',
      },
    },
    cooldownMs: 60_000,
  };
  const deps = offlineDeps(root, { ctx });

  const port = createDecisionPort(input, deps);
  t.after(() => port.dispose());

  const request = {
    state: 'Customer was double charged and wants a refund',
    questions: {
      urgent: { type: 'noul', instructions: 'Is this urgent?' },
    },
  };

  // Scenario 1: OpenCode API quota for opencode-go -> fallback to OpenAI succeeds.
  const first = await port.decide(request);
  assert.equal(first.model, 'openai/gpt-6-luna');
  assert.equal(first.fallbackUsed, true);
  assert.equal(first.answers.urgent.value, true);
  assert.equal(opencode.calls, 1);
  assert.equal(openai.requests.length, 1);
  assert.equal(openai.requests[0].url, '/v1/decisions');
  assert.equal(openai.requests[0].headers.authorization, 'Bearer sk-e2e-openai-secret-222222');
  assert.equal(port.health().cooldowns['opencode-go/jev-1.14']?.kind, 'quota');

  // Scenario 2: OpenAI outage -> fallback to Google succeeds; cooled primary is skipped.
  openai.mode = 'outage';
  const second = await port.decide(request);
  assert.equal(second.model, 'google/gemini-decision-1');
  assert.equal(second.fallbackUsed, true);
  assert.equal(second.answers.urgent.value, true);
  assert.equal(opencode.calls, 1, 'cooled OpenCode primary is skipped');
  assert.equal(openai.requests.length, 2);
  assert.equal(google.requests.length, 1);
  assert.equal(google.requests[0].url, '/v1beta/decisions');
  assert.equal(google.requests[0].headers['x-goog-api-key'], 'AIzaE2eGoogleSecret33333333');
  assert.equal(google.requests[0].url.includes('key='), false);

  // Scenario 3: oversized request on opencode-go -> context_overflow without cooldown.
  const freshPort = createDecisionPort(input, deps);
  t.after(() => freshPort.dispose());
  const opencodeCallsBefore = opencode.calls;
  const googleRequestsBefore = google.requests.length;
  const huge = await freshPort.decide({
    state: 'x'.repeat(220_000),
    questions: {
      urgent: { type: 'noul', instructions: 'Is this urgent?' },
    },
  });
  assert.equal(huge.model, 'google/gemini-decision-1');
  assert.equal(huge.fallbackUsed, true);
  assert.equal(opencode.calls, opencodeCallsBefore, 'precheck overflows before calling OpenCode API');
  assert.equal(google.requests.length, googleRequestsBefore + 1);
  assert.equal(Object.hasOwn(freshPort.health().cooldowns, 'opencode-go/jev-1.14'), false);
});

test('cliCredentialRefreshRetriesOnceOn401ThenFailsClosedWithoutCrossProviderFallback', async (t) => {
  const root = await tempRoot(t);
  const tokenV1 = 'cli-token-v1-zzzzzzzzzzzzzzzzzzzz';
  const tokenV2 = 'cli-token-v2-zzzzzzzzzzzzzzzzzzzz';
  const openai = { acceptV2: true, requests: [] };
  const google = { requests: [] };

  const openaiBase = await startServer(t, async (req, res) => {
    const body = await readJsonBody(req);
    const auth = req.headers.authorization ?? '';
    openai.requests.push({ url: req.url, auth, body });
    if (auth === `Bearer ${tokenV1}`) {
      sendJson(res, 401, { error: { message: 'token expired' } });
      return;
    }
    if (openai.acceptV2 && auth === `Bearer ${tokenV2}`) {
      sendJson(res, 200, { answers: openAIAnswersFor(body.questions) });
      return;
    }
    sendJson(res, 401, { error: { message: 'API key expired' } });
  });
  const googleBase = await startServer(t, async (req, res) => {
    const body = await readJsonBody(req);
    google.requests.push({ url: req.url, body });
    sendJson(res, 200, { answers: googleAnswersFor(body.questions) });
  });

  let execCalls = 0;
  const execFileFn = async (bin, args) => {
    if (args?.[0] === 'auth' && args?.[1] === 'export') {
      execCalls += 1;
      const token = execCalls === 1 ? tokenV1 : tokenV2;
      return {
        stdout: JSON.stringify([
          {
            integrationID: 'openai',
            active: true,
            value: { type: 'key', key: token },
          },
        ]),
      };
    }
    return { stdout: 'opencode 2.6.5\n' };
  };

  const input = {
    models: ['openai/gpt-6-luna', 'google/gemini-decision-1'],
    providers: {
      openai: { baseURL: `${openaiBase}/v1` },
      google: { baseURL: `${googleBase}/v1beta`, apiKey: 'AIzaGoogleShouldNotBeUsedZZZZ' },
    },
    cooldownMs: 60_000,
  };
  const request = {
    state: 'refund please',
    questions: {
      urgent: { type: 'noul', instructions: 'Is this urgent?' },
    },
  };

  const port = createDecisionPort(input, offlineDeps(root, { execFileFn }));
  t.after(() => port.dispose());

  const first = await port.decide(request);
  assert.equal(first.model, 'openai/gpt-6-luna');
  assert.equal(first.fallbackUsed, false);
  assert.equal(openai.requests.length, 2);
  assert.deepEqual(openai.requests.map((entry) => entry.auth), [`Bearer ${tokenV1}`, `Bearer ${tokenV2}`]);
  assert.equal(execCalls, 2);
  assert.equal(google.requests.length, 0);
  assert.equal(JSON.stringify(first).includes(tokenV1), false);
  assert.equal(JSON.stringify(first).includes(tokenV2), false);

  // Second scenario: refreshed token is also rejected -> fail closed, no cross-provider fallback.
  openai.acceptV2 = false;
  execCalls = 0;
  const failingPort = createDecisionPort(input, offlineDeps(root, { execFileFn }));
  t.after(() => failingPort.dispose());
  const before = openai.requests.length;
  const googleBefore = google.requests.length;
  let caught;
  try {
    await failingPort.decide(request);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(caught instanceof DecisionError, true);
  assert.equal(caught.kind, 'credential');
  assert.equal(caught.retryable, false);
  assert.equal(openai.requests.length, before + 2);
  assert.deepEqual(
    openai.requests.slice(before).map((entry) => entry.auth),
    [`Bearer ${tokenV1}`, `Bearer ${tokenV2}`],
  );
  assert.equal(execCalls, 2, 'only one re-read after the first 401');
  assert.equal(google.requests.length, googleBefore, 'must not fallback to another provider on auth failure');
  const serialized = JSON.stringify(caught);
  assert.equal(serialized.includes(tokenV1), false);
  assert.equal(serialized.includes(tokenV2), false);
  assert.ok(Array.isArray(caught.attempts));
  assert.equal(serialized.includes('Authorization'), false);
});

test('opencodeApiDemotesOnShapeFaultAndFallsThroughToDirectAdapterInSameCall', async (t) => {
  const root = await tempRoot(t);
  let opencodeCalls = 0;
  const direct = { requests: [] };

  const directBase = await startServer(t, async (req, res) => {
    const body = await readJsonBody(req);
    direct.requests.push({ url: req.url, body });
    sendJson(res, 200, { answers: openAIAnswersFor(body.questions) });
  });

  const ctx = {
    env: { XDG_DATA_HOME: join(root, 'empty-xdg'), HOME: root, OPENCODE_VERSION: '2.6.5' },
    location: { directory: root },
    experimental: {
      generate: {
        decisions: async () => {
          opencodeCalls += 1;
          return { answers: 'not-an-array' };
        },
      },
    },
  };
  const input = {
    models: ['openai/gpt-6-luna'],
    providers: {
      openai: { baseURL: `${directBase}/v1`, apiKey: 'sk-opencode-direct-key-11111111111' },
    },
  };
  const port = createDecisionPort(input, offlineDeps(root, { ctx }));
  t.after(() => port.dispose());

  const request = {
    state: 'refund please',
    questions: {
      urgent: { type: 'noul', instructions: 'Is this urgent?' },
    },
  };

  const first = await port.decide(request);
  assert.equal(first.model, 'openai/gpt-6-luna');
  assert.equal(first.transport, 'direct');
  assert.equal(first.fallbackUsed, false, 'OpenCode API demotion within the same model is not a fallback');
  assert.equal(opencodeCalls, 1);
  assert.equal(direct.requests.length, 1);
  assert.equal(direct.requests[0].url, '/v1/decisions');
  assert.equal(port.health().opencodeApiStatus, 'demoted');

  const second = await port.decide(request);
  assert.equal(second.transport, 'direct');
  assert.equal(opencodeCalls, 1, 'demoted OpenCode API is not called again');
  assert.equal(direct.requests.length, 2);
});

test('opencodeApiTransportServesOpencodeModelsThroughExperimentalDecisions', async (t) => {
  const root = await tempRoot(t);
  const seen = [];
  const ctx = {
    env: { XDG_DATA_HOME: join(root, 'empty-xdg'), HOME: root, OPENCODE_VERSION: '2.6.5' },
    location: { directory: root },
    experimental: {
      generate: {
        decisions: async (request) => {
          seen.push(request);
          return {
            answers: opencodeAnswersFor(request.questions),
            tokens: { input: 12, output: 3 },
          };
        },
      },
    },
  };
  const input = { models: ['opencode/jev-1.16'] };
  const port = createDecisionPort(input, offlineDeps(root, { ctx }));
  t.after(() => port.dispose());

  const result = await port.decide({
    state: 'refund please',
    longContext: true,
    questions: {
      urgent: { type: 'noul', instructions: 'Is this urgent?' },
    },
  });
  assert.equal(result.model, 'opencode/jev-1.16');
  assert.equal(result.transport, 'opencode');
  assert.equal(result.fallbackUsed, false);
  assert.equal(result.answers.urgent.value, true);
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 3, totalTokens: 15 });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].model, { providerID: 'opencode', id: 'jev-1.16' });
  assert.deepEqual(seen[0].input, [{ type: 'text', text: 'refund please' }]);
  assert.equal(port.health().opencodeApiStatus, 'available');
});

test('pingDeduplicatesConcurrentCallsAndHealthExposesZeroSecrets', async (t) => {
  const root = await tempRoot(t);
  const apiKey = 'sk-ping-secret-zzzzzzzzzzzzzzzzzzzz';
  const googleKey = 'AIzaPingGoogleSecretZZZZZZZZZZZZ';
  const openai = { requests: [] };
  const google = { requests: [] };

  const openBase = await startServer(t, async (req, res) => {
    const body = await readJsonBody(req);
    openai.requests.push({ url: req.url, headers: req.headers, body });
    sendJson(res, 200, { answers: openAIAnswersFor(body.questions) });
  });
  const googleBase = await startServer(t, async (req, res) => {
    const body = await readJsonBody(req);
    google.requests.push({ url: req.url, headers: req.headers, body });
    sendJson(res, 200, { answers: googleAnswersFor(body.questions) });
  });

  const input = {
    models: ['openai/gpt-6-luna', 'google/gemini-decision-1'],
    providers: {
      openai: { baseURL: `${openBase}/v1`, apiKey },
      google: { baseURL: `${googleBase}/v1beta`, apiKey: googleKey },
    },
    cooldownMs: 1_000,
  };
  const port = createDecisionPort(input, offlineDeps(root));
  t.after(() => port.dispose());

  const results = await Promise.all(Array.from({ length: 5 }, () => port.ping()));
  assert.equal(results.length, 5);
  assert.equal(openai.requests.length, 1, 'concurrent pings share one inflight POST');
  for (const result of results) {
    assert.equal(result.ok, true);
    assert.equal(result.answers['deploy-check'].value, true);
  }
  const pingBody = openai.requests[0].body;
  const pingQuestion = pingBody.questions.find((question) => question.name === 'deploy-check');
  assert.equal(
    pingQuestion.instructions,
    'Availability ping - not a judgment. Reply yes.',
  );
  assert.match(pingBody.input ?? pingBody.state, /Availability|deployment|confirm/i);
  assert.equal(google.requests.length, 0, 'ping only probes the primary deployment');

  // Resolve google credential metadata and check listModels / health redaction.
  const googleResult = await port.predicate({
    model: 'google/gemini-decision-1',
    state: 'short summary',
    instructions: 'Is this clear?',
  });
  assert.equal(googleResult.model, 'google/gemini-decision-1');
  assert.equal(google.requests.length, 1);
  assert.equal(google.requests[0].headers['x-goog-api-key'], googleKey);

  const models = await port.listModels();
  const refs = new Set(models.map((entry) => entry.canonicalRef));
  assert.equal(refs.has('openai/gpt-6-luna'), true);
  assert.equal(refs.has('google/gemini-decision-1'), true);

  const health = port.health();
  assert.deepEqual(health.defaultChain, ['openai/gpt-6-luna', 'google/gemini-decision-1']);
  assert.deepEqual(health.profiles, {});
  assert.equal(health.opencodeApiStatus, 'unavailable');
  assert.equal(typeof health.cooldowns, 'object');
  assert.equal(health.providers.openai.configured, true);
  assert.equal(health.providers.openai.source, 'registry');
  assert.equal(health.providers.openai.kind, 'key');
  assert.equal(health.providers.google.configured, true);
  assert.equal(health.providers.google.source, 'registry');
  assert.equal(health.providers.google.kind, 'key');

  const serialized = JSON.stringify(health);
  assert.equal(serialized.includes(apiKey), false);
  assert.equal(serialized.includes(googleKey), false);
  assert.equal(serialized.includes('sk-ping'), false);
  assert.equal(serialized.includes('AIzaPing'), false);
  assert.equal(Object.hasOwn(health.providers.openai, 'key'), false);
  assert.equal(Object.hasOwn(health.providers.openai, 'apiKey'), false);
  assert.equal(Object.hasOwn(health.providers.google, 'token'), false);
  assert.equal(Object.hasOwn(health.providers.google, 'key'), false);
});
