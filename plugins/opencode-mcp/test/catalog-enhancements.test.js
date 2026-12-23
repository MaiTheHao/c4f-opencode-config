import test from 'node:test';
import assert from 'node:assert/strict';

import { getCatalog, oneLine } from '../src/tools/catalog.js';

function makeCatalog() {
  return {
    directory: null,
    models: [
      {
        ref: 'provA/deepseek-v4.1-flash-fast',
        providerID: 'provA',
        id: 'deepseek-v4.1-flash-fast',
        name: 'DeepSeek V4.1 Flash Fast',
        variants: ['low', 'high'],
      },
      {
        ref: 'provA/claude-opus-4',
        providerID: 'provA',
        id: 'claude-opus-4',
        name: 'Claude Opus 4',
        variants: [],
      },
      {
        ref: 'provB/mystery-model',
        providerID: 'provB',
        id: 'mystery-model',
        name: 'Mystery Model',
        variants: ['x'],
      },
    ],
    agents: [
      {
        id: 'general',
        name: 'General',
        mode: 'primary',
        description: 'General-purpose\n   agent with a very long description ' +
          'that should be collapsed and truncated cleanly by the compact catalog projection',
      },
      { id: 'helper', name: 'Helper', mode: 'subagent', description: 'Helps out' },
    ],
    commands: [{ name: 'swarm', description: 'Manage the swarm' }],
    skills: [
      { id: 'opencode', name: 'OpenCode', description: 'Delegate to OpenCode' },
    ],
    mcp: [{ name: 'other-mcp', status: 'connected' }],
  };
}

function makeCtx() {
  const bridge = { getCatalog: async () => makeCatalog() };
  return { bridge };
}

test('getCatalog defaults to compact format', async () => {
  const result = await getCatalog({}, makeCtx());
  assert.equal(result.format, 'compact');
  assert.equal(result.directory, null);

  assert.deepEqual(result.models, [
    {
      id: 'deepseek-v4.1-flash-fast',
      ref: 'provA/deepseek-v4.1-flash-fast',
      speedTier: 'fast',
      latencyHint: 'low',
      recommendedFor: ['ops', 'code', 'docs'],
    },
    {
      id: 'claude-opus-4',
      ref: 'provA/claude-opus-4',
      speedTier: 'slow',
      latencyHint: 'high',
      recommendedFor: ['review', 'architecture', 'planning'],
    },
    {
      id: 'mystery-model',
      ref: 'provB/mystery-model',
      speedTier: 'balanced',
      latencyHint: 'medium',
      recommendedFor: ['code', 'review'],
    },
  ]);

  const general = result.agents[0];
  assert.deepEqual(Object.keys(general).sort(), ['description', 'id']);
  assert.equal(general.id, 'general');
  assert.ok(!general.description.includes('\n'));
  assert.ok(general.description.length <= 120);
  assert.ok(general.description.endsWith('…'));

  assert.deepEqual(result.commands, [
    { name: 'swarm', description: 'Manage the swarm' },
  ]);
  assert.deepEqual(result.skills, [
    { id: 'opencode', description: 'Delegate to OpenCode' },
  ]);
  assert.deepEqual(result.mcp, [
    { name: 'other-mcp', status: 'connected' },
  ]);
});

test('verbose: true overrides format to full and returns verbose fields', async () => {
  const result = await getCatalog({ verbose: true }, makeCtx());
  assert.equal(result.format, 'full');

  assert.deepEqual(result.models[0], {
    ref: 'provA/deepseek-v4.1-flash-fast',
    providerID: 'provA',
    id: 'deepseek-v4.1-flash-fast',
    name: 'DeepSeek V4.1 Flash Fast',
    variants: ['low', 'high'],
    reasoning: null,
    supportsPersistent: false,
    speedTier: 'fast',
    latencyHint: 'low',
    recommendedFor: ['ops', 'code', 'docs'],
  });

  assert.deepEqual(result.agents.map((a) => Object.keys(a).sort()), [
    ['description', 'id', 'mode', 'name'],
    ['description', 'id', 'mode', 'name'],
  ]);
  assert.equal(result.agents[0].name, 'General');
  assert.equal(result.agents[0].mode, 'primary');
  assert.ok(result.agents[0].description.includes('\n'));

  assert.deepEqual(result.skills, [
    { id: 'opencode', name: 'OpenCode', description: 'Delegate to OpenCode' },
  ]);
  assert.deepEqual(result.mcp, [
    { name: 'other-mcp', status: 'connected' },
  ]);
});

test('format: "full" returns full fields', async () => {
  const result = await getCatalog({ format: 'full' }, makeCtx());
  assert.equal(result.format, 'full');
  assert.deepEqual(Object.keys(result.models[0]).sort(), [
    'id',
    'latencyHint',
    'name',
    'providerID',
    'reasoning',
    'recommendedFor',
    'ref',
    'speedTier',
    'supportsPersistent',
    'variants',
  ]);
  assert.equal(result.models[0].providerID, 'provA');
  assert.deepEqual(result.models[0].variants, ['low', 'high']);
  assert.equal(result.models[0].supportsPersistent, false);
  assert.equal(result.models[0].reasoning, null);
});

test('verbose: false keeps compact format and accepts explicit format', async () => {
  const compact = await getCatalog({ verbose: false }, makeCtx());
  assert.equal(compact.format, 'compact');
  const full = await getCatalog({ format: 'full', verbose: false }, makeCtx());
  assert.equal(full.format, 'full');
  const verboseOverrides = await getCatalog({ format: 'compact', verbose: true }, makeCtx());
  assert.equal(verboseOverrides.format, 'full');
});

test('getCatalog validates format and verbose', async () => {
  await assert.rejects(() => getCatalog({ format: 'tiny' }, makeCtx()), /format must be one of compact, full/);
  await assert.rejects(() => getCatalog({ format: 1 }, makeCtx()), /format must be one of compact, full/);
  await assert.rejects(() => getCatalog({ verbose: 'yes' }, makeCtx()), /verbose must be a boolean/);
  await assert.rejects(() => getCatalog({ verbose: 1 }, makeCtx()), /verbose must be a boolean/);
});

test('filtering by provider and query works before compact projection', async () => {
  const byProvider = await getCatalog({ provider: 'provA' }, makeCtx());
  assert.equal(byProvider.format, 'compact');
  assert.deepEqual(byProvider.models.map((m) => m.id), [
    'deepseek-v4.1-flash-fast',
    'claude-opus-4',
  ]);

  // Query matches full model name, which is omitted from compact output.
  const byModelName = await getCatalog({ query: 'Mystery Model' }, makeCtx());
  assert.equal(byModelName.format, 'compact');
  assert.deepEqual(byModelName.models.map((m) => m.id), ['mystery-model']);

  // Query matches agent display name, which is omitted from compact output.
  const byAgentName = await getCatalog({ query: 'Helper' }, makeCtx());
  assert.deepEqual(byAgentName.agents.map((a) => a.id), ['helper']);
  assert.deepEqual(byAgentName.models, []);

  const byCommand = await getCatalog({ query: 'SWARM' }, makeCtx());
  assert.deepEqual(byCommand.commands.map((c) => c.name), ['swarm']);
  assert.deepEqual(byCommand.models, []);
});

test('oneLine collapses whitespace and truncates cleanly with ellipsis', () => {
  assert.equal(oneLine('  a\n  b\t c  '), 'a b c');
  assert.equal(oneLine('short', 120), 'short');
  assert.equal(oneLine('abcdefghij', 10), 'abcdefghij');
  const truncated = oneLine('abcdefghij', 5);
  assert.equal(truncated, 'abcd…');
  assert.equal(truncated.length, 5);
  assert.equal(oneLine(null), '');
});
