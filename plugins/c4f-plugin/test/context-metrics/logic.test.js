import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveContextStatus } from '../../src/modules/context-metrics/context.js';
import { normalizeMessage, latestCompletedMessage, promptTokensOf } from '../../src/modules/context-metrics/messages.js';
import { latencyData, throughputData, tokenDeltaData } from '../../src/modules/context-metrics/metrics.js';

function rawMessage({
  id,
  created,
  firstToken,
  streamed,
  completed,
  input = 0,
  output = 0,
  reasoning = 0,
  cacheRead = 0,
  cacheWrite = 0,
  tokens = true,
}) {
  const time = { created };
  if (firstToken !== undefined) time.firstToken = firstToken;
  if (streamed !== undefined) time.streamed = streamed;
  if (completed !== undefined) time.completed = completed;
  const message = { id, type: 'assistant', time };
  if (tokens) {
    message.tokens = {
      input,
      output,
      reasoning,
      cache: { read: cacheRead, write: cacheWrite },
    };
  }
  return message;
}

test('normalizeMessage and latestCompletedMessage handle in-progress and recent ordering', () => {
  const completed = normalizeMessage('ses_1', rawMessage({
    id: 'm1', created: 1000, firstToken: 1200, completed: 2200,
    input: 100, output: 20, reasoning: 10, cacheRead: 900,
  }));
  assert.equal(completed.hasTokens, true);
  assert.equal(completed.totalTokens, 1030);
  assert.equal(promptTokensOf(completed), 1000);

  const inProgress = normalizeMessage('ses_1', rawMessage({
    id: 'm2', created: 3000, firstToken: 3200, tokens: false,
  }));
  assert.equal(inProgress.hasTokens, false);
  assert.equal(latestCompletedMessage([inProgress, completed]), completed);
  assert.equal(latestCompletedMessage([completed, inProgress]), completed);
  assert.equal(latestCompletedMessage([inProgress]), null);
});

test('deriveContextStatus uses prompt tokens and model limit, with safe fallbacks', () => {
  const first = normalizeMessage('ses_1', rawMessage({
    id: 'm1', created: 1000, firstToken: 1200, completed: 2200,
    input: 100, output: 200, reasoning: 100, cacheRead: 900,
  }));
  const second = normalizeMessage('ses_1', rawMessage({
    id: 'm2', created: 3000, firstToken: 3500, streamed: 4500,
    input: 50, output: 10, cacheRead: 50, cacheWrite: 20,
  }));
  const inProgress = normalizeMessage('ses_1', rawMessage({
    id: 'm3', created: 5000, firstToken: 5200, tokens: false,
  }));

  const status = deriveContextStatus([first, second, inProgress], 4800);
  assert.equal(status.available, true);
  assert.equal(status.used, 120);
  assert.equal(status.limit, 4800);
  assert.equal(status.pct, 2.5);
  assert.equal(status.messageId, 'm2');

  const noLimit = deriveContextStatus([first, second], null);
  assert.equal(noLimit.available, true);
  assert.equal(noLimit.used, 120);
  assert.equal(noLimit.limit, null);
  assert.equal(noLimit.pct, null);

  const empty = deriveContextStatus([inProgress], 4800);
  assert.equal(empty.available, false);
  assert.equal(empty.used, null);
  assert.equal(empty.pct, null);
});

test('token, throughput and latency aggregation preserve the metric skill formulas', () => {
  const messages = [
    normalizeMessage('ses_a', rawMessage({
      id: 'm1', created: 1000, firstToken: 1200, completed: 2200,
      input: 100, output: 20, reasoning: 10, cacheRead: 900,
    })),
    normalizeMessage('ses_a', rawMessage({
      id: 'm2', created: 3000, firstToken: 3500, streamed: 4500,
      input: 50, output: 10, cacheRead: 50, cacheWrite: 20,
    })),
    normalizeMessage('ses_a', rawMessage({
      id: 'm3', created: 5000, firstToken: 5200, tokens: false,
    })),
  ];
  const entries = [{ sessionId: 'ses_a', label: 'ses_a' }];

  const tokens = tokenDeltaData(entries, messages);
  assert.equal(tokens.total.requests, 2);
  assert.equal(tokens.total.input, 150);
  assert.equal(tokens.total.output, 30);
  assert.equal(tokens.total.reasoning, 10);
  assert.equal(tokens.total.cache_read, 950);
  assert.equal(tokens.total.cache_write, 20);
  assert.equal(tokens.total.total_tokens, 1160);

  const throughput = throughputData(entries, messages);
  assert.equal(throughput.total.requests, 2);
  assert.equal(throughput.total.output_tokens, 30);
  assert.equal(throughput.total.reasoning_tokens, 10);
  assert.equal(throughput.total.decode_seconds, 2);
  assert.equal(throughput.total.output_tps, 15);
  assert.equal(throughput.total.combined_tps, 20);
  assert.ok(Math.abs(throughput.total.e2e_output_tps - 30 / 2.7) < 1e-9);
  assert.equal(throughput.total.p50_combined_tps, 20);
  assert.equal(throughput.total.p95_combined_tps, 29);

  const latency = latencyData(entries, messages);
  assert.equal(latency.total.requests, 2);
  assert.equal(latency.total.ttft.avg, 350);
  assert.equal(latency.total.ttft.p50, 350);
  assert.equal(latency.total.ttft.p95, 485);
  assert.equal(latency.total.decode.avg, 1000);
  assert.equal(latency.total.total.avg, 1350);
  assert.equal(latency.total.total.p95, 1485);
});
