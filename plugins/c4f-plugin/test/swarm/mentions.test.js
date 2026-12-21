import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMentions, parseCodeMentions } from '../../src/modules/swarm/core/mentions.js';

test('parses plain mentions, channels, all, and word boundaries', () => {
  const parsed = parseMentions('Hi @Be-Facility and @dev-1, cc @#Review, @#main, @all; foo@bar');
  assert.deepEqual(parsed.names.sort(), ['be-facility', 'dev-1']);
  assert.deepEqual(parsed.channels, ['review']);
  assert.equal(parsed.all, true);

  const deduped = parseMentions('@be-facility and @BE-FACILITY');
  assert.deepEqual(deduped.names, ['be-facility']);

  const grouped = parseMentions('@dev and @dev-1');
  assert.deepEqual(grouped.names.sort(), ['dev', 'dev-1']);
});

test('ignores inline backtick spans and keeps mentions outside', () => {
  assert.deepEqual(parseMentions('`@be-facility`'), { names: [], channels: [], all: false });
  assert.deepEqual(parseMentions('``@be-facility``'), { names: [], channels: [], all: false });
  assert.deepEqual(parseMentions('`@all`'), { names: [], channels: [], all: false });
  assert.deepEqual(parseMentions('`@#ops`'), { names: [], channels: [], all: false });

  const mixed = parseMentions('Check @be-facility and `@planner-critique`');
  assert.deepEqual(mixed.names, ['be-facility']);
});

test('unmatched backtick stays literal and later mentions parse', () => {
  assert.deepEqual(parseMentions('`oops @peer1').names, ['peer1']);
});

test('ignores fenced code blocks with backticks and tildes', () => {
  const backticks = '```\n@be-facility\n```\nafter @peer1';
  assert.deepEqual(parseMentions(backticks).names, ['peer1']);

  const tildes = '~~~js\n@be-facility\n~~~\n@peer2';
  assert.deepEqual(parseMentions(tildes).names, ['peer2']);

  const unclosed = '```\n@be-facility\n@peer1';
  assert.deepEqual(parseMentions(unclosed).names, []);
});

test('backslash escapes suppress mentions and code spans', () => {
  assert.deepEqual(parseMentions('\\@be-facility').names, []);
  assert.deepEqual(parseMentions('\\@all').all, false);
  assert.deepEqual(parseMentions('\\`not code @peer1').names, ['peer1']);
  assert.deepEqual(parseMentions('\\\\@peer1').names, ['peer1']);
});

test('parseCodeMentions finds mentions hidden in code formatting', () => {
  assert.deepEqual(parseCodeMentions('`@be-facility` and @peer1'), {
    names: ['be-facility'],
    channels: [],
    all: false,
  });
  assert.deepEqual(parseCodeMentions('```\n@be-facility\n@#ops\n```\n@peer1'), {
    names: ['be-facility'],
    channels: ['ops'],
    all: false,
  });
  assert.deepEqual(parseCodeMentions('plain @peer1'), { names: [], channels: [], all: false });
  assert.deepEqual(parseCodeMentions('\\@peer1'), { names: [], channels: [], all: false });
  assert.deepEqual(parseCodeMentions('`@be-facility` @be-facility'), {
    names: ['be-facility'],
    channels: [],
    all: false,
  });
});
