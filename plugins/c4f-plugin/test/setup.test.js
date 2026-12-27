import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { setup } from '../src/setup.js';
import { registry } from '../src/modules/registry.js';

test('runs modules sequentially in registry order with namespaced options and disposes in reverse', async () => {
  const calls = [];
  let active = 0;
  let maxActive = 0;

  const track = async (name, options, delay) => {
    calls.push([`run:${name}`, options]);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, delay));
    active -= 1;
    return { id: name, dispose: async () => calls.push([`dispose:${name}`]) };
  };

  const registry = {
    first: { id: 'first', run: (_ctx, options) => track('first', options, 5) },
    second: { id: 'second', run: (_ctx, options) => track('second', options, 0) },
  };

  const dispose = await setup({ options: { first: { a: 1 }, second: { b: 2 } } }, registry);
  assert.equal(maxActive, 1, 'modules must not overlap');
  assert.deepEqual(calls, [
    ['run:first', { a: 1 }],
    ['run:second', { b: 2 }],
  ]);

  await dispose();
  assert.deepEqual(calls.slice(-2), [['dispose:second'], ['dispose:first']]);
});

test('a failing module does not block later modules; partial resources are disposed and recorded', async () => {
  const started = [];
  const disposed = [];
  const registry = {
    broken: {
      id: 'broken',
      run: async (_ctx, _options, deps) => {
        started.push('broken');
        deps.onCleanup(() => disposed.push('broken:first'));
        deps.onCleanup(() => disposed.push('broken:second'));
        throw new Error('boom');
      },
    },
    healthy: {
      id: 'healthy',
      run: async () => {
        started.push('healthy');
        return { id: 'healthy', dispose: async () => disposed.push('healthy') };
      },
    },
  };

  const dispose = await setup({ options: {} }, registry);
  assert.deepEqual(started, ['broken', 'healthy']);
  assert.deepEqual(disposed, ['broken:second', 'broken:first'], 'partial cleanup must be LIFO');
  const entries = dispose.diagnostics.list({ module: 'broken' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].phase, 'run');
  assert.equal(entries[0].code, 'run-failed');
  assert.match(entries[0].message, /boom/);

  await dispose();
  assert.ok(disposed.includes('healthy'));
});

test('a failing dispose does not block earlier disposals and records a diagnostic', async () => {
  const disposed = [];
  const registry = {
    first: { id: 'first', run: async () => ({ id: 'first', dispose: async () => disposed.push('first') }) },
    second: {
      id: 'second',
      run: async () => ({
        id: 'second',
        dispose: async () => {
          disposed.push('second');
          throw new Error('boom');
        },
      }),
    },
  };

  const dispose = await setup({ options: {} }, registry);
  await dispose();
  assert.deepEqual(disposed, ['second', 'first']);
  const cleanupErrors = dispose.diagnostics.list({ phase: 'cleanup' });
  assert.equal(cleanupErrors.length, 1);
  assert.equal(cleanupErrors[0].module, 'second');
  assert.match(cleanupErrors[0].message, /boom/);
});

test('contract validation rejects missing id or run with diagnostics and skips them', async () => {
  const started = [];
  const registry = {
    missingRun: { id: 'missing-run' },
    missingId: { run: async () => started.push('missing-id') },
    emptyId: { id: '', run: async () => started.push('empty-id') },
    notObject: null,
    healthy: {
      id: 'healthy',
      run: async () => {
        started.push('healthy');
        return { id: 'healthy', dispose: async () => {} };
      },
    },
  };

  const dispose = await setup({ options: {} }, registry);
  assert.deepEqual(started, ['healthy']);
  const invalid = dispose.diagnostics.list({ code: 'invalid-module' });
  assert.deepEqual(invalid.map((entry) => entry.module), ['missingRun', 'missingId', 'emptyId', 'notObject']);
  await dispose();
});

test('double cleanup is idempotent (sequential and concurrent)', async () => {
  let disposeCount = 0;
  const registry = {
    only: {
      id: 'only',
      run: async () => ({
        id: 'only',
        dispose: async () => {
          disposeCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
        },
      }),
    },
  };

  const dispose = await setup({ options: {} }, registry);
  const first = dispose();
  const second = dispose();
  await Promise.all([first, second]);
  await dispose();
  assert.equal(disposeCount, 1);
});

test('bare function handles and close-only handles are normalized', async () => {
  const disposed = [];
  const registry = {
    fn: {
      id: 'fn',
      run: async () => async () => disposed.push('fn'),
    },
    closer: {
      id: 'closer',
      run: async () => ({ close: async () => disposed.push('closer') }),
    },
  };
  const dispose = await setup({ options: {} }, registry);
  await dispose();
  assert.deepEqual(disposed, ['closer', 'fn']);
});

test('handle id mismatch is recorded and recorded diagnostics expose snapshots', async () => {
  const registry = {
    weird: {
      id: 'weird',
      run: async () => ({ id: 'different', dispose: async () => {} }),
    },
  };
  const ctx = {
    options: {},
    session: {
      hook() {
        return { dispose: async () => {} };
      },
    },
  };
  const dispose = await setup(ctx, registry);
  const mismatches = dispose.diagnostics.list({ code: 'id-mismatch' });
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].module, 'weird');
  const snapshot = dispose.diagnostics.snapshot();
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.entries.length, 1);
  await dispose();
});

test('legacy option aliases map configFile/overrideFile and update-check', async () => {
  const seen = {};
  const module = (key) => ({
    id: key,
    run: async (_ctx, options) => {
      seen[key] = options;
      return { id: key, dispose: async () => {} };
    },
  });
  const registry = {
    decision: module('decision'),
    updateCheck: module('update-check'),
    modelInsights: module('model-insights'),
    contextMetrics: module('context-metrics'),
    swarm: module('swarm'),
  };
  const legacyRetrievalKey = ['code', 'Retrieval'].join('');
  const options = {
    configFile: '/tmp/base.json',
    overrideFile: '/tmp/override.json',
    'update-check': { ttlMs: 123 },
    retrieval: { root: '/repo' },
    [legacyRetrievalKey]: { enabled: true },
    modelInsights: undefined,
  };
  const dispose = await setup({ options }, registry);
  assert.deepEqual(seen['model-insights'], {
    configFile: '/tmp/base.json',
    overrideFile: '/tmp/override.json',
  });
  assert.deepEqual(seen['update-check'], { ttlMs: 123 });
  assert.deepEqual(seen.decision, {});
  assert.deepEqual(seen['context-metrics'], {});
  assert.deepEqual(seen.swarm, {});
  const aliases = dispose.diagnostics.list({ code: 'legacy-options-alias' });
  assert.deepEqual(aliases.map((entry) => entry.module).sort(), [
    'modelInsights',
    'updateCheck',
  ]);
  await dispose();

  // Canonical namespaced options win and suppress aliases/diagnostics.
  const seenCanonical = {};
  const canonicalRegistry = {
    modelInsights: {
      id: 'model-insights',
      run: async (_ctx, options) => {
        seenCanonical.modelInsights = options;
        return { id: 'model-insights', dispose: async () => {} };
      },
    },
    updateCheck: {
      id: 'update-check',
      run: async (_ctx, options) => {
        seenCanonical.updateCheck = options;
        return { id: 'update-check', dispose: async () => {} };
      },
    },
  };
  const disposeCanonical = await setup({
    options: {
      modelInsights: { configFile: '/canonical.json' },
      configFile: '/legacy.json',
      overrideFile: '/legacy-override.json',
      updateCheck: { ttlMs: 1 },
      'update-check': { ttlMs: 2 },
    },
  }, canonicalRegistry);
  assert.deepEqual(seenCanonical.modelInsights, { configFile: '/canonical.json' });
  assert.deepEqual(seenCanonical.updateCheck, { ttlMs: 1 });
  assert.equal(disposeCanonical.diagnostics.list({ code: 'legacy-options-alias' }).length, 0);
  await disposeCanonical();
});

test('default registry wires update check and honours enabled: false', async () => {
  const dispose = await setup({ options: { updateCheck: { enabled: false } } });
  assert.equal(typeof dispose, 'function');
  await dispose();
});

test('registry order, canonical ids and compatibility fallback are deterministic', () => {
  assert.deepEqual(Object.keys(registry), [
    'decision',
    'updateCheck',
    'modelInsights',
    'contextMetrics',
    'swarm',
  ]);
  assert.equal(registry.decision.id, 'decision');
  assert.equal(registry.updateCheck.id, 'update-check');
  assert.equal(registry.modelInsights.id, 'model-insights');
  assert.equal(registry.contextMetrics.id, 'context-metrics');
  assert.equal(registry.swarm.id, 'swarm');
  for (const [key, module] of Object.entries(registry)) {
    assert.equal(typeof module.run, 'function', `${key} must export run`);
  }
});

test('legacy model-insights fallback routes its context hook through the pipeline (pre-merge)', async () => {
  const canonicalExists = existsSync(new URL('../src/modules/model-insights/index.js', import.meta.url));
  if (canonicalExists) return;

  const hooks = [];
  const ctx = {
    options: {},
    session: {
      hook(name, callback) {
        hooks.push({ name, callback });
        return { dispose: async () => {} };
      },
    },
  };
  const dispose = await setup(ctx, { modelInsights: registry.modelInsights });
  const contextHooks = hooks.filter((entry) => entry.name === 'context');
  assert.equal(contextHooks.length, 1, 'only the pipeline registers the context hook');
  assert.equal(typeof contextHooks[0].callback, 'function');

  const event = { sessionID: 'sess-1', agent: 'main', system: [] };
  await contextHooks[0].callback(event);
  assert.ok(Array.isArray(event.system));
  await dispose();
});

test('five enabled modules register exactly one context hook via the pipeline', async () => {
  let contextRegistrations = 0;
  let disposeCalls = 0;
  const ctx = {
    options: {},
    session: {
      hook(name) {
        if (name === 'context') contextRegistrations += 1;
        return {
          dispose: async () => {
            disposeCalls += 1;
          },
        };
      },
    },
  };
  const module = (id) => ({
    id,
    run: async (_ctx, _options, deps) => {
      const contributor = deps.context.addContributor({
        id,
        slot: 20,
        onContext: () => {},
      });
      return {
        id,
        dispose: async () => {
          await contributor.dispose();
        },
      };
    },
  });
  const registryWithFive = {
    decision: module('decision'),
    updateCheck: module('update-check'),
    modelInsights: module('model-insights'),
    contextMetrics: module('context-metrics'),
    swarm: module('swarm'),
  };

  const dispose = await setup(ctx, registryWithFive);
  assert.equal(contextRegistrations, 1);
  await dispose();
  assert.equal(disposeCalls, 1, 'context hook disposed exactly once');
});

test('missing ctx.session.hook is safe and records one diagnostic', async () => {
  const dispose = await setup({ options: {} }, {
    decision: { id: 'decision', run: async () => ({ id: 'decision', dispose: async () => {} }) },
  });
  const entries = dispose.diagnostics.list({ code: 'hook-unavailable' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].module, 'context-pipeline');
  await dispose();
});

test('debug diagnostics write one line per entry to the sink', async () => {
  const lines = [];
  const { createDiagnostics } = await import('../src/shared/diagnostics.js');
  const diagnostics = createDiagnostics({
    debug: true,
    sink: (line) => lines.push(line),
    now: () => 42,
  });
  const entry = diagnostics.record({ module: 'm', phase: 'p', code: 'c', message: 'hello' });
  assert.deepEqual(entry, { module: 'm', phase: 'p', code: 'c', message: 'hello', at: 42 });
  assert.deepEqual(lines, ['[c4f-plugin] m p c: hello']);
});
