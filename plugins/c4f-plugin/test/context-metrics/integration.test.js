import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOptions, run } from '../../src/modules/context-metrics/index.js';

test('normalizeOptions handles env, bin and maxSessions bounds', () => {
  const defaults = normalizeOptions({}, {});
  assert.deepEqual(defaults, { enabled: true, opencodeBin: 'opencode', maxSessions: 32 });

  const fromEnv = normalizeOptions({}, {
    C4F_CONTEXT_METRICS: 'off',
    OPENCODE_BIN: '/usr/local/bin/opencode',
  });
  assert.deepEqual(fromEnv, {
    enabled: false,
    opencodeBin: '/usr/local/bin/opencode',
    maxSessions: 32,
  });

  const explicit = normalizeOptions(
    { opencodeBin: ' /bin/oc ', maxSessions: 4 },
    { OPENCODE_BIN: '/ignored' },
  );
  assert.deepEqual(explicit, { enabled: true, opencodeBin: '/bin/oc', maxSessions: 4 });

  assert.equal(normalizeOptions({ enabled: false }, {}).enabled, false);

  assert.equal(normalizeOptions({ maxSessions: 500 }, {}).maxSessions, 32);
  assert.equal(normalizeOptions({ maxSessions: 0 }, {}).maxSessions, 32);
});

test('run respects enabled:false and registers/disposes both tools', async () => {
  const tools = [];
  let disposeCalls = 0;
  const ctx = {
    model: { list: async () => ({ data: [] }) },
    tool: {
      transform: async (callback) => {
        callback({ add(tool) { tools.push(tool); } });
        return {
          dispose: async () => {
            disposeCalls += 1;
          },
        };
      },
    },
  };

  const disabled = await run(ctx, { enabled: false }, {});
  assert.equal(tools.length, 0);
  await disabled.dispose();

  const fakeApi = {
    async getSession() { throw new Error('not used'); },
    async listMessages() { return []; },
    async listRecentAssistantMessages() { return []; },
    async listModels() { return []; },
  };
  const handle = await run(ctx, {}, { api: fakeApi });
  assert.equal(handle.id, 'context-metrics');
  assert.deepEqual(tools.map((tool) => tool.name), ['context_status', 'context_metric']);
  await handle.dispose();
  await handle.dispose();
  assert.equal(disposeCalls, 1);
});

test('run survives missing ctx.tool.transform', async () => {
  const handle = await run({}, {}, { api: {} });
  assert.equal(handle.id, 'context-metrics');
  await handle.dispose();
});
