import test from 'node:test';
import assert from 'node:assert/strict';

import {
  recordSessionStart,
  recordSessionEnd,
  getSessionMeta,
  clearSessionMeta,
  computeTotalElapsedMs,
  extractTelemetryFromMessages,
} from '../src/session-telemetry.js';

import {
  parseOutputOptions,
  buildSummary,
  applyOutputFormatting,
} from '../src/output-formatter.js';

// ---------------------------------------------------------------------------
// session-telemetry.js
// ---------------------------------------------------------------------------

test('session registry records, reads, and clears metadata', () => {
  clearSessionMeta('telemetry-test-basic');
  assert.equal(getSessionMeta('telemetry-test-basic'), null);

  recordSessionStart('telemetry-test-basic', { startedAt: 1000, dir: '/repo' });
  assert.deepEqual(getSessionMeta('telemetry-test-basic'), {
    startedAt: 1000,
    dir: '/repo',
  });

  // Returned metadata is a copy.
  const meta = getSessionMeta('telemetry-test-basic');
  meta.startedAt = 9999;
  assert.equal(getSessionMeta('telemetry-test-basic').startedAt, 1000);

  clearSessionMeta('telemetry-test-basic');
  assert.equal(getSessionMeta('telemetry-test-basic'), null);
});

test('session registry defaults startedAt to now and dir to null', () => {
  const id = 'telemetry-test-defaults';
  clearSessionMeta(id);
  const before = Date.now();
  recordSessionStart(id);
  const meta = getSessionMeta(id);
  assert.equal(meta.dir, null);
  assert.ok(meta.startedAt >= before && meta.startedAt <= Date.now());
  clearSessionMeta(id);
});

test('session registry evicts oldest entry beyond 500 entries', () => {
  const prefix = 'telemetry-test-evict-';
  for (let i = 0; i < 500; i += 1) {
    recordSessionStart(`${prefix}${i}`, { startedAt: i });
  }
  assert.ok(getSessionMeta(`${prefix}0`));

  // Touch entry 0 to refresh it before adding the 501st.
  recordSessionStart(`${prefix}0`, { startedAt: 1000 });
  recordSessionStart(`${prefix}500`, { startedAt: 500 });

  assert.ok(getSessionMeta(`${prefix}0`), 'refreshed entry should survive');
  assert.equal(getSessionMeta(`${prefix}1`), null, 'oldest untouched entry evicted');
  assert.ok(getSessionMeta(`${prefix}499`));
  assert.ok(getSessionMeta(`${prefix}500`));

  for (let i = 0; i <= 500; i += 1) {
    clearSessionMeta(`${prefix}${i}`);
  }
});

test('session registry ignores empty session IDs', () => {
  recordSessionStart(undefined);
  recordSessionStart(null);
  recordSessionStart('');
  assert.equal(getSessionMeta(undefined), null);
  assert.equal(getSessionMeta(''), null);
});

test('computeTotalElapsedMs uses recorded session start', () => {
  const id = 'telemetry-test-elapsed-recorded';
  clearSessionMeta(id);
  recordSessionStart(id, { startedAt: 1_000 });
  assert.equal(computeTotalElapsedMs(id, { fallbackElapsedMs: 50, now: 5_000 }), 4_000);
  assert.equal(computeTotalElapsedMs(id, { fallbackElapsedMs: 9_000, now: 5_000 }), 9_000);
  assert.equal(computeTotalElapsedMs(id, { now: 500 }), 0, 'clamps negative elapsed to 0');
  clearSessionMeta(id);
});

test('computeTotalElapsedMs falls back to session.time.created numeric or string', () => {
  const id = 'telemetry-test-elapsed-session';
  clearSessionMeta(id);

  assert.equal(
    computeTotalElapsedMs(id, {
      session: { time: { created: 2_000 } },
      now: 5_000,
    }),
    3_000,
  );
  assert.equal(
    computeTotalElapsedMs(id, {
      session: { time: { created: '2000' } },
      fallbackElapsedMs: 100,
      now: 5_000,
    }),
    3_000,
  );
  assert.equal(
    computeTotalElapsedMs(id, {
      session: { time: { created: 'not-a-number' } },
      fallbackElapsedMs: 123,
      now: 5_000,
    }),
    123,
  );
  assert.equal(
    computeTotalElapsedMs(id, { fallbackElapsedMs: 456, now: 5_000 }),
    456,
  );
});

test('computeTotalElapsedMs prefers recorded meta over session.time.created', () => {
  const id = 'telemetry-test-elapsed-priority';
  recordSessionStart(id, { startedAt: 4_000 });
  assert.equal(
    computeTotalElapsedMs(id, {
      session: { time: { created: 1_000 } },
      now: 9_000,
    }),
    5_000,
  );
  clearSessionMeta(id);
});

test('computeTotalElapsedMs stops growing once the session is recorded as settled', () => {
  const id = 'telemetry-test-elapsed-finished';
  clearSessionMeta(id);
  recordSessionStart(id, { startedAt: 1_000 });
  recordSessionEnd(id, 4_000);
  assert.equal(computeTotalElapsedMs(id, { now: 9_000 }), 3_000);
  recordSessionEnd(id, 8_000);
  assert.equal(
    computeTotalElapsedMs(id, { now: 20_000 }),
    3_000,
    'first recorded finish time wins',
  );
  clearSessionMeta(id);
});

test('extractTelemetryFromMessages handles empty or invalid input', () => {
  const expected = {
    toolCallCount: 0,
    tokenUsage: null,
    changedFiles: [],
    completedTools: [],
  };
  assert.deepEqual(extractTelemetryFromMessages([]), expected);
  assert.deepEqual(extractTelemetryFromMessages(null), expected);
  assert.deepEqual(extractTelemetryFromMessages('nope'), expected);
});

test('extractTelemetryFromMessages counts tool blocks and collects completedTools', () => {
  const messages = [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'tool_use', name: 'read', input: { path: 'a.txt' } },
        { type: 'tool_call', name: 'grep', args: { pattern: 'x' } },
        { type: 'tool', tool: 'bash', arguments: '{"command":"ls"}' },
      ],
    },
    {
      role: 'assistant',
      toolCalls: [
        'glob',
        { name: 'list', input: {} },
        { tool: 'read', args: {} },
      ],
    },
  ];

  const telemetry = extractTelemetryFromMessages(messages);
  assert.equal(telemetry.toolCallCount, 6);
  assert.deepEqual(telemetry.completedTools, [
    'read',
    'grep',
    'bash',
    'glob',
    'list',
    'read',
  ]);
  assert.equal(telemetry.tokenUsage, null);
  assert.deepEqual(telemetry.changedFiles, []);
});

test('extractTelemetryFromMessages sums token usage across field naming variants', () => {
  const messages = [
    { role: 'assistant', usage: { input: 10, output: 5, reasoning: 2, total: 17 } },
    { role: 'assistant', usage: { inputTokens: 20, outputTokens: 7, reasoningTokens: 3 } },
    { role: 'assistant', tokens: { prompt_tokens: 1, completion_tokens: 4, totalTokens: 5 } },
    { role: 'assistant', content: [{ type: 'text', text: 'no tokens here' }] },
  ];

  const telemetry = extractTelemetryFromMessages(messages);
  assert.deepEqual(telemetry.tokenUsage, {
    input: 31,
    output: 16,
    reasoning: 5,
    total: 52,
  });
});

test('extractTelemetryFromMessages handles string token values and info.tokens', () => {
  const telemetry = extractTelemetryFromMessages([
    { info: { tokens: { input: '10', output: '4', reasoning: '1' } } },
  ]);
  assert.deepEqual(telemetry.tokenUsage, {
    input: 10,
    output: 4,
    reasoning: 1,
    total: 15,
  });
});

test('extractTelemetryFromMessages returns null tokenUsage when usage is empty', () => {
  const telemetry = extractTelemetryFromMessages([
    { usage: {} },
    { tokens: { cache: { read: 5 } } },
  ]);
  assert.equal(telemetry.tokenUsage, null);
});

test('extractTelemetryFromMessages extracts changedFiles from write tools with baseDir', () => {
  const baseDir = '/workspace/project';
  const messages = [
    {
      content: [
        {
          type: 'tool_use',
          name: 'write',
          input: { filePath: '/workspace/project/src/b.js' },
        },
        {
          type: 'tool_use',
          name: 'edit',
          input: { path: '/workspace/project/src/a.js' },
        },
        {
          type: 'tool_call',
          name: 'read',
          input: { path: '/workspace/project/ignored.js' },
        },
        {
          type: 'tool_call',
          name: 'bash',
          args: { file: '/workspace/project/also-ignored.js' },
        },
        {
          type: 'tool_use',
          name: 'apply_patch',
          input: { file_path: '/outside/other.txt' },
        },
        {
          type: 'tool',
          name: 'str_replace_editor',
          args: { path: '/workspace/project/docs/readme.md' },
        },
      ],
    },
  ];

  const telemetry = extractTelemetryFromMessages(messages, { baseDir });
  assert.equal(telemetry.toolCallCount, 6);
  assert.deepEqual(telemetry.changedFiles, [
    '/outside/other.txt',
    'docs/readme.md',
    'src/a.js',
    'src/b.js',
  ]);
});

test('extractTelemetryFromMessages supports path key aliases, JSON args, and resources', () => {
  const baseDir = '/repo';
  const messages = [
    {
      toolCalls: [
        { name: 'write_file', arguments: '{"target_file":"/repo/z.js"}' },
        { name: 'create_file', args: { TargetFile: '/repo/m.js' } },
        { name: 'edit_file', input: { filename: '/repo/a.js' } },
        { name: 'delete_file', input: { file: '/repo/old.js' } },
        { name: 'multiedit', input: { edits: [{ file_path: '/repo/b.js' }, { path: '/repo/c.js' }] } },
        {
          name: 'patch',
          input: { resources: ['/repo/r1.js', { path: '/repo/r2.js' }, 'file:///repo/r3.js'] },
        },
      ],
    },
  ];

  const telemetry = extractTelemetryFromMessages(messages, { baseDir });
  assert.equal(telemetry.toolCallCount, 6);
  assert.deepEqual(telemetry.changedFiles, [
    'a.js',
    'b.js',
    'c.js',
    'm.js',
    'old.js',
    'r1.js',
    'r2.js',
    'r3.js',
    'z.js',
  ]);
});

test('extractTelemetryFromMessages keeps paths unchanged without baseDir and dedupes', () => {
  const telemetry = extractTelemetryFromMessages([
    {
      content: [
        { type: 'tool_use', name: 'write', input: { path: 'src/a.js' } },
        { type: 'tool_use', name: 'edit', input: { filePath: 'src/a.js' } },
        { type: 'tool_use', name: 'write', input: { path: 'src/b.js' } },
      ],
    },
  ]);
  assert.deepEqual(telemetry.changedFiles, ['src/a.js', 'src/b.js']);
});

// ---------------------------------------------------------------------------
// output-formatter.js
// ---------------------------------------------------------------------------

test('parseOutputOptions returns defaults', () => {
  assert.deepEqual(parseOutputOptions(), { outputFormat: 'full', maxTextChars: null });
  assert.deepEqual(parseOutputOptions({}), { outputFormat: 'full', maxTextChars: null });
  assert.deepEqual(parseOutputOptions({ outputFormat: 'compact' }), {
    outputFormat: 'compact',
    maxTextChars: null,
  });
  assert.deepEqual(parseOutputOptions({ outputFormat: 'full', maxTextChars: 120 }), {
    outputFormat: 'full',
    maxTextChars: 120,
  });
  assert.deepEqual(parseOutputOptions({ maxTextChars: null }), {
    outputFormat: 'full',
    maxTextChars: null,
  });
});

test('parseOutputOptions throws on invalid outputFormat', () => {
  for (const bad of ['json', 'short', '', 'COMPACT', null, 42]) {
    assert.throws(() => parseOutputOptions({ outputFormat: bad }), /outputFormat/i);
  }
});

test('parseOutputOptions throws on invalid maxTextChars', () => {
  for (const bad of [0, -1, -100, 1.5, '600', NaN, Infinity, {}, []]) {
    assert.throws(() => parseOutputOptions({ maxTextChars: bad }), /maxTextChars/i);
  }
});

test('buildSummary returns empty string for empty or non-string input', () => {
  assert.equal(buildSummary(''), '');
  assert.equal(buildSummary('   \n\n  '), '');
  assert.equal(buildSummary(null), '');
  assert.equal(buildSummary(undefined), '');
  assert.equal(buildSummary(123), '');
});

test('buildSummary collapses blank lines and trims', () => {
  const input = '\n\n  first line\n\n\n\nsecond line\t \n\n\n';
  assert.equal(buildSummary(input, 100), 'first line\n\nsecond line');
});

test('buildSummary truncates at word boundary within maxChars', () => {
  const input = 'alpha beta gamma delta epsilon zeta eta theta';
  const summary = buildSummary(input, 20);
  assert.ok(summary.length <= 20, `length ${summary.length} should be <= 20`);
  assert.ok(summary.endsWith('…'));
  assert.equal(summary, 'alpha beta gamma…');
});

test('buildSummary truncates at line boundary and handles unbroken text', () => {
  const multiline = 'line one content\nline two content\nline three content';
  const lineSummary = buildSummary(multiline, 28);
  assert.ok(lineSummary.length <= 28);
  assert.ok(lineSummary.endsWith('…'));
  assert.equal(lineSummary, 'line one content\nline two…');

  const unbroken = 'a'.repeat(50);
  const hardSummary = buildSummary(unbroken, 10);
  assert.equal(hardSummary, `${'a'.repeat(9)}…`);
  assert.equal(hardSummary.length, 10);
});

test('buildSummary handles tiny maxChars edge cases', () => {
  assert.equal(buildSummary('hello world', 1), '…');
  assert.equal(buildSummary('hello world', 0), '');
  assert.equal(buildSummary('hi', 2), 'hi');
  assert.ok(buildSummary('hello world', 2).length <= 2);
});

test('applyOutputFormatting never mutates payload and returns shallow copy', () => {
  const payload = { text: 'short text', status: 'ok', nested: { a: 1 } };
  const formatted = applyOutputFormatting(payload, { outputFormat: 'full' });
  assert.notEqual(formatted, payload);
  assert.equal(formatted.nested, payload.nested);
  assert.deepEqual(payload, { text: 'short text', status: 'ok', nested: { a: 1 } });
  assert.equal(formatted.text, 'short text');
  assert.equal('summary' in formatted, false);
  assert.equal('textTruncated' in formatted, false);
});

test('applyOutputFormatting compact uses 600-char default limit', () => {
  const longText = `${'word '.repeat(200)}end`;
  const payload = { text: longText, status: 'done' };

  const formatted = applyOutputFormatting(payload, { outputFormat: 'compact' });
  assert.equal(formatted.status, 'done');
  assert.equal(formatted.textTruncated, true);
  assert.equal(formatted.fullTextLength, longText.length);
  assert.ok(formatted.text.length <= 600);
  assert.ok(formatted.text.endsWith('…'));
  assert.ok(formatted.summary.length <= 600);
  assert.ok(formatted.summary.endsWith('…'));
  assert.equal(payload.text, longText);
  assert.equal('textTruncated' in payload, false);
});

test('applyOutputFormatting compact respects custom maxTextChars and marks non-truncated', () => {
  const shortPayload = { text: 'hello world' };
  const compactShort = applyOutputFormatting(shortPayload, {
    outputFormat: 'compact',
    maxTextChars: 100,
  });
  assert.equal(compactShort.text, 'hello world');
  assert.equal(compactShort.summary, 'hello world');
  assert.equal(compactShort.fullTextLength, 11);
  assert.equal(compactShort.textTruncated, false);

  const longText = 'word '.repeat(100).trim();
  const compactLong = applyOutputFormatting({ text: longText }, {
    outputFormat: 'compact',
    maxTextChars: 50,
  });
  assert.ok(compactLong.text.length <= 50);
  assert.ok(compactLong.summary.length <= 50, 'summary is capped at min(limit, 600)');
  assert.equal(compactLong.textTruncated, true);
  assert.equal(compactLong.fullTextLength, longText.length);
});

test('applyOutputFormatting compact caps summary at 600 even with larger limit', () => {
  const longText = 'word '.repeat(400).trim();
  const formatted = applyOutputFormatting({ text: longText }, {
    outputFormat: 'compact',
    maxTextChars: 2000,
  });
  assert.equal(formatted.textTruncated, false);
  assert.equal(formatted.text, longText);
  assert.ok(formatted.summary.length <= 600);
  assert.ok(formatted.summary.endsWith('…'));
});

test('applyOutputFormatting full attaches summary for long text over 800 chars', () => {
  const longText = 'sentence '.repeat(120).trim();
  assert.ok(longText.length > 800);
  const payload = { text: longText, status: 'ok' };
  const formatted = applyOutputFormatting(payload, { outputFormat: 'full' });

  assert.equal(formatted.text, longText);
  assert.equal(formatted.status, 'ok');
  assert.ok(formatted.summary.length <= 600);
  assert.ok(formatted.summary.endsWith('…'));
  assert.equal('textTruncated' in formatted, false);
  assert.equal('fullTextLength' in formatted, false);
});

test('applyOutputFormatting full with maxTextChars truncates only when over limit', () => {
  const longText = 'sentence '.repeat(120).trim();
  const formatted = applyOutputFormatting({ text: longText }, {
    outputFormat: 'full',
    maxTextChars: 100,
  });
  assert.ok(formatted.text.length <= 100);
  assert.ok(formatted.text.endsWith('…'));
  assert.ok(formatted.summary.length <= 600);
  assert.equal(formatted.fullTextLength, longText.length);
  assert.equal(formatted.textTruncated, true);

  const under = applyOutputFormatting({ text: 'small' }, {
    outputFormat: 'full',
    maxTextChars: 100,
  });
  assert.equal(under.text, 'small');
  assert.equal('summary' in under, false);
  assert.equal('textTruncated' in under, false);
});

test('applyOutputFormatting handles missing or non-string text safely', () => {
  const noText = applyOutputFormatting({ status: 'ok' }, { outputFormat: 'compact' });
  assert.equal(noText.text, '');
  assert.equal(noText.summary, '');
  assert.equal(noText.fullTextLength, 0);
  assert.equal(noText.textTruncated, false);
  assert.equal(noText.status, 'ok');

  const numericText = applyOutputFormatting({ text: 123 }, { outputFormat: 'full' });
  assert.equal(numericText.text, 123);
  assert.equal('summary' in numericText, false);

  assert.deepEqual(applyOutputFormatting(null, { outputFormat: 'full' }), {});
});

// ---------------------------------------------------------------------------
// Session registry extensions: identity fields + approvedPermissions
// ---------------------------------------------------------------------------

import {
  recordApprovedPermissions,
  getApprovedPermissions,
} from '../src/session-telemetry.js';

test('recordSessionStart stores optional identity metadata', () => {
  const id = 'telemetry-test-identity';
  clearSessionMeta(id);
  recordSessionStart(id, {
    startedAt: 1234,
    dir: '/repo',
    agent: 'general',
    model: 'provA/m1#high',
    title: 'My Title',
    label: 'job-1',
  });
  assert.deepEqual(getSessionMeta(id), {
    startedAt: 1234,
    dir: '/repo',
    agent: 'general',
    model: 'provA/m1#high',
    title: 'My Title',
    label: 'job-1',
  });
  clearSessionMeta(id);
});

test('approved permissions registry dedupes and bounds entries', () => {
  const id = 'telemetry-test-approved';
  clearSessionMeta(id);
  const entries = [
    { id: 'p1', tool: 'read', target: 'a.js', decision: 'once', timestamp: 100 },
    { id: 'p1', tool: 'read', target: 'a.js', decision: 'once', timestamp: 100 },
    { id: 'p2', tool: 'edit', target: 'b.js', decision: 'always', timestamp: 200 },
  ];
  const stored = recordApprovedPermissions(id, entries);
  assert.equal(stored.length, 2);
  assert.deepEqual(getApprovedPermissions(id), [
    { id: 'p1', tool: 'read', target: 'a.js', decision: 'once', timestamp: 100 },
    { id: 'p2', tool: 'edit', target: 'b.js', decision: 'always', timestamp: 200 },
  ]);

  const many = [];
  for (let i = 0; i < 150; i += 1) {
    many.push({ id: `bulk-${i}`, tool: 'read', target: `f${i}`, decision: 'once', timestamp: i + 1 });
  }
  recordApprovedPermissions(id, many);
  const bounded = getApprovedPermissions(id);
  assert.equal(bounded.length, 100);
  assert.equal(bounded[0].id, 'bulk-50');
  assert.equal(bounded[99].id, 'bulk-149');
  clearSessionMeta(id);
  assert.deepEqual(getApprovedPermissions(id), []);
});
