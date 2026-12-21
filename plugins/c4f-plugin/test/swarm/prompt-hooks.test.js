import test from 'node:test';
import assert from 'node:assert/strict';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';
import { registerTools } from '../../src/modules/swarm/adapters/opencode-plugin/tools.js';
import { registerEventRecovery } from '../../src/modules/swarm/adapters/opencode-plugin/hooks.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function eventSource(events, { throwOnNext = false } = {}) {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      let threw = false;
      return {
        async next() {
          if (throwOnNext && !threw) {
            threw = true;
            throw new Error('iterator failed');
          }
          if (index >= events.length) return { done: true, value: undefined };
          const value = events[index];
          index += 1;
          return { done: false, value };
        },
        async return() {
          return { done: true, value: undefined };
        },
      };
    },
  };
}

test('systemPromptReportsToAssigner', () => {
  const system = prompts.swarmSystemPrompt({
    availableAgents: [
      { id: 'swarm/builder', mode: 'primary', source: 'swarm', description: 'Builds' },
    ],
  });
  assert.match(system, /assigner named in your brief/i);
  assert.match(system, /owner-assigned/i);
  assert.doesNotMatch(system, /finish with @coordinator \[done\]/i);
  assert.match(system, /escalate to @coordinator/i);
  assert.match(system, /report to your assigner/i);

  const briefing = prompts.peerBriefing({
    name: 'builder',
    from: 'lead',
    brief: 'Implement X',
    space: 'sw-1',
    channels: ['main'],
    seq: 4,
  });
  assert.match(briefing, /finish with @lead \[done\] <summary>/);
});

test('toolModelDescriptionDocumentsHostDefaultAndVariant', () => {
  const tools = [];
  const ctx = {
    tool: {
      transform: (callback) => {
        callback({
          add(tool) {
            tools.push(tool);
          },
        });
      },
    },
  };
  registerTools(ctx, { boardService: {}, runtime: {} });
  const swarmTool = tools.find((tool) => tool.name === 'swarm');
  const description = swarmTool.input.properties.model.description;
  assert.match(description, /host default/i);
  assert.match(description, /provider\/id#variant/);
  assert.doesNotMatch(description, /not supported/i);
  assert.doesNotMatch(description, /caller/i);

  const variant = swarmTool.input.properties.variant;
  assert.equal(variant.type, 'string');
  assert.match(variant.description, /optional model variant/i);
  assert.match(variant.description, /requires model on add/i);
});

test('eventRecoveryReconnectsAfterIteratorError', async (t) => {
  const subscribeCalls = [];
  const markCalls = [];
  let resolveSeen;
  const seen = new Promise((resolve) => {
    resolveSeen = resolve;
  });
  const sources = [
    eventSource([], { throwOnNext: true }),
    eventSource([
      {
        type: 'session.execution.failed',
        sessionID: 'ses-1',
        data: { reason: 'boom' },
      },
    ]),
  ];
  const ctx = {
    event: {
      subscribe: async (opts) => {
        subscribeCalls.push(opts);
        const source = sources[subscribeCalls.length - 1];
        if (!source) return eventSource([]);
        return source;
      },
    },
  };
  const cleanup = registerEventRecovery(ctx, {
    boardService: {
      async markSessionStopped(sessionID, reason) {
        markCalls.push({ sessionID, reason });
        resolveSeen();
      },
    },
  });
  t.after(() => cleanup());
  await Promise.race([
    seen,
    sleep(1000).then(() => {
      throw new Error('event recovery did not reconnect after iterator error');
    }),
  ]);
  assert.equal(markCalls.length, 1);
  assert.deepEqual(markCalls[0], { sessionID: 'ses-1', reason: 'boom' });
  assert.equal(subscribeCalls.length, 2);
  assert.deepEqual(subscribeCalls[0], {
    types: ['session.execution.failed', 'session.execution.interrupted'],
  });

  await cleanup();
  const afterCleanup = subscribeCalls.length;
  await sleep(120);
  assert.equal(subscribeCalls.length, afterCleanup);
});

test('eventRecoveryRetriesRejectedSubscription', async (t) => {
  const subscribeCalls = [];
  const markCalls = [];
  let resolveSeen;
  const seen = new Promise((resolve) => {
    resolveSeen = resolve;
  });
  let attempt = 0;
  const ctx = {
    event: {
      subscribe: async (opts) => {
        subscribeCalls.push(opts);
        attempt += 1;
        if (attempt === 1) throw new Error('subscribe failed');
        return eventSource([
          {
            type: 'session.execution.interrupted',
            sessionID: 'ses-2',
            data: { reason: 'stopped' },
          },
        ]);
      },
    },
  };
  const cleanup = registerEventRecovery(ctx, {
    boardService: {
      async markSessionStopped(sessionID, reason) {
        markCalls.push({ sessionID, reason });
        resolveSeen();
      },
    },
  });
  t.after(() => cleanup());
  await Promise.race([
    seen,
    sleep(1000).then(() => {
      throw new Error('event recovery did not retry rejected subscription');
    }),
  ]);
  assert.equal(subscribeCalls.length, 2);
  assert.deepEqual(markCalls, [{ sessionID: 'ses-2', reason: 'stopped' }]);

  await cleanup();
  const afterCleanup = subscribeCalls.length;
  await sleep(120);
  assert.equal(subscribeCalls.length, afterCleanup);
});
