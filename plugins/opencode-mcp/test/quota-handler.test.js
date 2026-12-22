import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildQuotaHint,
  classifyQuotaError,
  isQuotaError,
  parseFallbackModels,
} from '../src/quota-handler.js';
import { OpenCodeBridgeError } from '../src/opencode-bridge.js';

test('classifyQuotaError detects HTTP 429 rate limits and retry-after headers', () => {
  const plain = classifyQuotaError({
    status: 429,
    message: 'Too Many Requests',
    headers: { 'Retry-After': '30' },
  });
  assert.equal(plain.isQuotaError, true);
  assert.equal(plain.kind, 'rate_limit');
  assert.equal(plain.retryAfterSeconds, 30);
  assert.equal(plain.message, 'Too Many Requests');

  const bridgeErr = new OpenCodeBridgeError('rate limited', {
    status: 429,
    body: { error: { message: 'rate limit exceeded' } },
  });
  assert.equal(isQuotaError(bridgeErr), true);
  assert.equal(classifyQuotaError(bridgeErr).kind, 'rate_limit');
});

test('classifyQuotaError detects 402 billing and credit-balance errors', () => {
  const byStatus = classifyQuotaError({ status: 402, message: 'Payment Required' });
  assert.equal(byStatus.isQuotaError, true);
  assert.equal(byStatus.kind, 'billing');

  const credits = classifyQuotaError('Your credit balance is too low');
  assert.equal(credits.isQuotaError, true);
  assert.equal(credits.kind, 'billing');

  const out = classifyQuotaError('400 out of credits');
  assert.equal(out.isQuotaError, true);
  assert.equal(out.kind, 'billing');
});

test('classifyQuotaError detects quota and resource-exhausted error codes', () => {
  const insufficient = classifyQuotaError({
    error: { code: 'insufficient_quota', message: 'quota exhausted' },
  });
  assert.equal(insufficient.isQuotaError, true);
  assert.equal(insufficient.kind, 'quota_exceeded');

  const resource = classifyQuotaError('RESOURCE_EXHAUSTED: limit reached');
  assert.equal(resource.isQuotaError, true);
  assert.equal(resource.kind, 'quota_exceeded');

  const usage = classifyQuotaError('usage limit exceeded for this workspace');
  assert.equal(usage.isQuotaError, true);
  assert.equal(usage.kind, 'quota_exceeded');

  const capacity = classifyQuotaError('capacity exhausted');
  assert.equal(capacity.isQuotaError, true);
  assert.equal(capacity.kind, 'quota_exceeded');

  const overloaded = classifyQuotaError('overloaded_error');
  assert.equal(overloaded.isQuotaError, true);
  assert.equal(overloaded.kind, 'rate_limit');
});

test('classifyQuotaError extracts retryAfterSeconds from objects and text patterns', () => {
  assert.equal(
    classifyQuotaError({ message: 'rate limit', retry_after: 12 }).retryAfterSeconds,
    12,
  );
  assert.equal(
    classifyQuotaError('quota exceeded, retry after 30s').retryAfterSeconds,
    30,
  );
  assert.equal(
    classifyQuotaError('rate limit hit, retry in 45 seconds').retryAfterSeconds,
    45,
  );
  assert.equal(
    classifyQuotaError('too many requests, try again in 2m').retryAfterSeconds,
    120,
  );
  const plain = classifyQuotaError('quota exceeded');
  assert.equal(plain.retryAfterSeconds, null);
});

test('classifyQuotaError handles live OpenCode FreeLimitGoActiveError with retryAfterMs', () => {
  const liveErr = {
    type: 'provider.go-active',
    message: 'OpenCode Go is active. Switch to an OpenCode Go model to keep going.',
    status: 429,
    response: {
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'FreeLimitGoActiveError',
          message: 'Free usage limit reached.',
        },
      }),
    },
    retryAfterMs: 4119000,
  };
  const info = classifyQuotaError(liveErr);
  assert.equal(info.isQuotaError, true);
  assert.equal(info.kind, 'quota_exceeded');
  assert.equal(info.retryAfterSeconds, 4119);
});

test('classifyQuotaError ignores non-quota errors', () => {
  const invalid = classifyQuotaError(new Error('invalid model name'));
  assert.equal(invalid.isQuotaError, false);
  assert.equal(invalid.kind, null);
  assert.equal(invalid.retryAfterSeconds, null);
  assert.equal(invalid.message, 'invalid model name');

  const server = classifyQuotaError({ status: 500, message: 'internal server error' });
  assert.equal(server.isQuotaError, false);
  assert.equal(server.kind, null);

  assert.equal(isQuotaError(''), false);
  assert.equal(isQuotaError(null), false);
});

test('buildQuotaHint produces concise actionable hints', () => {
  const withRetry = buildQuotaHint({ kind: 'quota_exceeded', retryAfterSeconds: 30 });
  assert.match(withRetry, /quota_exceeded/);
  assert.match(withRetry, /Retry after 30s/);
  assert.match(withRetry, /fallbackModels/);

  const noRetry = buildQuotaHint({ kind: 'rate_limit', retryAfterSeconds: null });
  assert.match(noRetry, /rate_limit/);
  assert.match(noRetry, /fallbackModels/);
  assert.doesNotMatch(noRetry, /Retry after/);
});

test('parseFallbackModels validates, dedupes, and preserves order', () => {
  assert.deepEqual(parseFallbackModels(undefined), []);
  assert.deepEqual(parseFallbackModels(null), []);
  assert.deepEqual(
    parseFallbackModels([
      'provA/m1#high',
      'provB/m2',
      'provA/m1#high',
      ' provC/m3#low ',
    ]),
    ['provA/m1#high', 'provB/m2', 'provC/m3#low'],
  );

  assert.throws(() => parseFallbackModels('provA/m1'), /must be an array/);
  assert.throws(() => parseFallbackModels(['']), /must be a non-empty/);
  assert.throws(() => parseFallbackModels([123]), /must be a non-empty/);
  assert.throws(() => parseFallbackModels(['not-a-model']), /provider\/model#variant/);
  assert.throws(
    () => parseFallbackModels(['bad'], 'jobs[0].fallbackModels'),
    /provider\/model#variant/,
  );
});
