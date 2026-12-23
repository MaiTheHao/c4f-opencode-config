import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDecisionPort, DecisionError } from '../../src/modules/decision/index.js';
import {
  createOpencodeTransport,
  isOpencodeShapeError,
} from '../../src/modules/decision/transports/opencode.js';
import { normalizeDecisionRequest } from '../../src/modules/decision/core/schema/index.js';

function callInput() {
  const normalized = normalizeDecisionRequest({
    state: 'The customer was double charged',
    questions: {
      urgent: {
        type: 'noul',
        instructions: 'Is it urgent?',
        criteria: { true: 'Needs action now', false: 'Can wait' },
      },
    },
  });
  return {
    model: { providerID: 'opencode', id: 'jev-1.16' },
    state: normalized.state,
    questions: normalized.questions,
    timeoutMs: 1_000,
  };
}

test('opencodeTransportUnavailableWhenExperimentalDecisionsAbsentOrNotFunction', async () => {
  const variants = [
    ['ctx missing', undefined],
    ['ctx empty', {}],
    ['experimental missing generate', { experimental: {} }],
    ['generate null', { experimental: { generate: null } }],
    ['decisions missing', { experimental: { generate: {} } }],
    ['decisions null', { experimental: { generate: { decisions: null } } }],
    ['decisions string', { experimental: { generate: { decisions: 'not-a-function' } } }],
  ];

  for (const [label, ctx] of variants) {
    const transport = createOpencodeTransport(ctx === undefined ? undefined : { ctx });
    assert.equal(transport.status(), 'unavailable', label);
    assert.equal(transport.isAvailable(), false, label);
    await assert.rejects(
      transport.execute(callInput()),
      (err) => err instanceof DecisionError && err.kind === 'invalid_request',
      `${label}: must fail closed with DecisionError, never a TypeError`,
    );
  }
});

test('opencodeTransportHandlesRejectedAndSynchronouslyThrowingDecisions', async () => {
  const boom = new Error('experimental decisions removed');
  let calls = 0;

  const rejecting = createOpencodeTransport({
    ctx: {
      experimental: {
        generate: {
          decisions: () => {
            calls += 1;
            return Promise.reject(boom);
          },
        },
      },
    },
  });
  assert.equal(rejecting.status(), 'available');
  const pending = rejecting.execute(callInput());
  assert.equal(typeof pending?.then, 'function', 'execute must return a promise, not throw synchronously');
  await assert.rejects(pending, (err) => err === boom);
  assert.equal(calls, 1);

  let syncCalls = 0;
  const throwing = createOpencodeTransport({
    ctx: {
      experimental: {
        generate: {
          decisions: () => {
            syncCalls += 1;
            throw boom;
          },
        },
      },
    },
  });
  await assert.rejects(throwing.execute(callInput()), (err) => err === boom);
  assert.equal(syncCalls, 1);
});

test('opencodeTransportDemotesAndLatchesOnUnexpectedResultShapes', async () => {
  const badResults = [
    ['null result', null],
    ['primitive result', 'not-an-object'],
    ['missing answers', {}],
    ['answers not array', { answers: 'nope' }],
    ['empty answers', { answers: [] }],
    ['malformed answer entry', { answers: [null] }],
    ['answer for unknown question', { answers: [{ name: 'other', type: 'predicate', probability: 0.5 }] }],
    ['invalid probability value', { answers: [{ name: 'urgent', type: 'predicate', probability: 3 }] }],
  ];

  for (const [label, result] of badResults) {
    let calls = 0;
    const transport = createOpencodeTransport({
      ctx: {
        experimental: {
          generate: {
            decisions: async () => {
              calls += 1;
              return result;
            },
          },
        },
      },
    });
    assert.equal(transport.status(), 'available', label);
    await assert.rejects(
      transport.execute(callInput()),
      (err) => isOpencodeShapeError(err),
      label,
    );
    assert.equal(transport.status(), 'demoted', label);
    await assert.rejects(
      transport.execute(callInput()),
      (err) => err instanceof DecisionError && err.kind === 'invalid_request',
      `${label}: demoted transport must fail closed`,
    );
    assert.equal(calls, 1, `${label}: demoted experimental API must not be called again`);
  }
});

test('decisionPortFailsClosedWhenExperimentalDecisionsRejects', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'c4f-decision-experimental-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const ctx = {
    env: {
      XDG_DATA_HOME: join(root, 'empty-xdg'),
      HOME: root,
      OPENCODE_VERSION: '2.6.5',
    },
    location: { directory: root },
    experimental: {
      generate: {
        decisions: async () => {
          throw new Error('decisions rejected mid-call');
        },
      },
    },
  };

  const port = createDecisionPort({ models: ['opencode/jev-1.16'] }, {
    env: ctx.env,
    fetchFn: async () => {
      throw new Error('offline catalog');
    },
    execFileFn: async () => ({ stdout: '[]' }),
    readStoreDb: async () => undefined,
    ctx,
  });
  t.after(() => port.dispose());

  await assert.rejects(
    port.decide({
      state: 'refund please',
      questions: { urgent: { type: 'noul', instructions: 'Is this urgent?' } },
    }),
    (err) => err instanceof DecisionError
      && err.kind === 'invalid_request'
      && err.message.includes('decisions rejected mid-call'),
  );
});
