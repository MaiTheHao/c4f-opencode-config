import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildQuotaHint,
  classifyQuotaError,
  clearModelCooldown,
  clearModelCooldowns,
  getModelCooldown,
  isModelCoolingDown,
  isQuotaError,
  parseFallbackModels,
  recordModelCooldown,
} from '../src/quota-handler.js';
import { formatModel, parseModel } from '../src/model-ref.js';
import {
  formatModel as waitFormatModel,
  parseModel as waitParseModel,
} from '../src/wait-engine.js';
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

test('classifyQuotaError ignores context-window and step-limit false positives', () => {
  for (const text of [
    'context limit reached',
    'context length exceeded',
    'maximum context window exceeded',
    'token limit exceeded',
    'max steps limit reached',
    'max_steps limit exceeded',
    'maximum context length reached',
  ]) {
    const info = classifyQuotaError(text);
    assert.equal(info.isQuotaError, false, text);
    assert.equal(info.kind, null, text);
  }

  // Explicit HTTP quota/billing status or explicit quota wording still wins.
  assert.equal(
    classifyQuotaError({ status: 429, message: 'context limit reached' }).isQuotaError,
    true,
  );
  assert.equal(
    classifyQuotaError({ status: 402, message: 'max steps limit reached' }).isQuotaError,
    true,
  );
  const explicitQuota = classifyQuotaError(
    'context length exceeded: insufficient_quota',
  );
  assert.equal(explicitQuota.isQuotaError, true);
  assert.equal(explicitQuota.kind, 'quota_exceeded');
});

test('classifyQuotaError requires rate/quota/usage/request context for weak limit wording', () => {
  assert.equal(classifyQuotaError('limit reached').isQuotaError, false);
  assert.equal(classifyQuotaError('limit exceeded').isQuotaError, false);
  assert.equal(classifyQuotaError('model limit reached for this model').isQuotaError, false);

  const request = classifyQuotaError('request limit reached');
  assert.equal(request.isQuotaError, true);

  const rate = classifyQuotaError('rate limit exceeded');
  assert.equal(rate.isQuotaError, true);
  assert.equal(rate.kind, 'rate_limit');

  const usage = classifyQuotaError('usage limit exceeded');
  assert.equal(usage.isQuotaError, true);
  assert.equal(usage.kind, 'quota_exceeded');
});

test('model cooldown registry records, expires, defaults, caps and clears cooldowns', async () => {
  clearModelCooldowns();
  try {
    assert.equal(isModelCoolingDown('provA/m1#high'), false);
    assert.equal(getModelCooldown(null), null);

    const recorded = recordModelCooldown('provA/m1#high', {
      retryAfterSeconds: 12,
      kind: 'quota_exceeded',
    });
    assert.equal(recorded.model, 'provA/m1#high');
    assert.equal(recorded.retryAfterSeconds, 12);
    assert.equal(recorded.kind, 'quota_exceeded');
    assert.equal(isModelCoolingDown('provA/m1#high'), true);
    const active = getModelCooldown('provA/m1#high');
    assert.equal(active.model, 'provA/m1#high');
    assert.equal(active.kind, 'quota_exceeded');
    assert.ok(active.remainingSeconds >= 11 && active.remainingSeconds <= 12);
    assert.ok(active.until > Date.now());

    // Default cooldown is 30s when retryAfterSeconds is absent.
    recordModelCooldown('provB/m2');
    assert.equal(getModelCooldown('provB/m2').retryAfterSeconds, 30);

    // Cooldown is capped at 300s.
    recordModelCooldown('provC/m3', { retryAfterSeconds: 9999 });
    assert.equal(getModelCooldown('provC/m3').retryAfterSeconds, 300);

    // Expiry removes the entry.
    recordModelCooldown('provD/m4', { retryAfterSeconds: 0.05 });
    assert.equal(isModelCoolingDown('provD/m4'), true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(isModelCoolingDown('provD/m4'), false);
    assert.equal(getModelCooldown('provD/m4'), null);

    assert.equal(clearModelCooldown('provA/m1#high'), true);
    assert.equal(isModelCoolingDown('provA/m1#high'), false);
    clearModelCooldowns();
    assert.equal(getModelCooldown('provB/m2'), null);
  } finally {
    clearModelCooldowns();
  }
});

test('model cooldown default duration is shorter for rate_limit than quota/billing', () => {
  clearModelCooldowns();
  try {
    const rate = recordModelCooldown('provR/r1', { kind: 'rate_limit' });
    assert.equal(rate.retryAfterSeconds, 8);
    const quota = recordModelCooldown('provQ/q1', { kind: 'quota_exceeded' });
    assert.equal(quota.retryAfterSeconds, 30);
    const billing = recordModelCooldown('provB/b1', { kind: 'billing' });
    assert.equal(billing.retryAfterSeconds, 30);
    const unknown = recordModelCooldown('provU/u1');
    assert.equal(unknown.retryAfterSeconds, 30);
    const explicit = recordModelCooldown('provR/r2', {
      kind: 'rate_limit',
      retryAfterSeconds: 45,
    });
    assert.equal(explicit.retryAfterSeconds, 45);
  } finally {
    clearModelCooldowns();
  }
});

test('model cooldown registry is bounded and evicts oldest entries', () => {
  clearModelCooldowns();
  try {
    for (let i = 0; i < 520; i += 1) {
      recordModelCooldown(`prov/m${i}`, { retryAfterSeconds: 60 });
    }
    assert.equal(getModelCooldown('prov/m0'), null);
    assert.equal(getModelCooldown('prov/m519') !== null, true);
  } finally {
    clearModelCooldowns();
  }
});

test('model-ref is a pure leaf and wait-engine re-exports identical helpers', async () => {
  const { readFile } = await import('node:fs/promises');
  const quotaSrc = await readFile(
    new URL('../src/quota-handler.js', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(quotaSrc, /from\s+['"]\.\/wait-engine\.js['"]/);
  const modelRefSrc = await readFile(
    new URL('../src/model-ref.js', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(modelRefSrc, /^\s*import\s/m);
  assert.equal(waitParseModel, parseModel);
  assert.equal(waitFormatModel, formatModel);
  assert.deepEqual(parseModel('acme/m1#persistent'), {
    providerID: 'acme',
    id: 'm1',
    variant: 'persistent',
  });
  assert.equal(formatModel({ providerID: 'acme', id: 'm1', variant: 'persistent' }), 'acme/m1#persistent');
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
