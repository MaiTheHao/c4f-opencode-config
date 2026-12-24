import test from 'node:test';
import assert from 'node:assert/strict';
import * as prompts from '../../src/modules/swarm/adapters/opencode-plugin/prompts.js';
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
  const peer = prompts.swarmSystemPrompt({ role: 'peer' });
  assert.match(peer, /Your assignment is your first message/);
  assert.match(peer, /@<assigner> \[done\]/);
  assert.match(peer, /escalate to @coordinator/);
  assert.equal(peer.split('[done]').length - 1, 1);
  assert.doesNotMatch(peer, /^Owner:/m);
  assert.match(peer, /never cherry-pick/);
  assert.doesNotMatch(peer, /refs\/swarm/);
  assert.doesNotMatch(peer, /Available agents/);
  assert.doesNotMatch(peer, /\r/);

  const owner = prompts.swarmSystemPrompt({ role: 'owner' });
  assert.match(owner, /Owner:/);
  assert.match(owner, /Keep \[done\] peers alive/);
  assert.match(owner, /You do not call swarm_wait/);
  assert.doesNotMatch(owner, /End your turn or call swarm_wait/);
  assert.match(owner, /Report to the user with a synthesis citing board #seq/);
  assert.doesNotMatch(owner, /^Peer:/m);

  const briefing = prompts.peerBriefing({
    name: 'builder',
    from: 'lead',
    brief: 'Implement X',
    space: 'sw-1',
    channels: ['main'],
    seq: 4,
  });
  assert.match(briefing, /Finish with @lead \[done\] <summary>/);
});

test('rolePromptsContainToolReference', () => {
  const reference = prompts.SWARM_TOOL_REFERENCE;
  assert.equal(typeof reference, 'string');
  const owner = prompts.swarmSystemPrompt({ role: 'owner' });
  const peer = prompts.swarmSystemPrompt({ role: 'peer' });
  assert.equal(owner.includes(reference), true);
  assert.equal(peer.includes(reference), true);
  assert.equal(owner.split(reference).length - 1, 1);
  assert.equal(peer.split(reference).length - 1, 1);

  const taskPrompt = prompts.swarmTaskPrompt({ task: 'ship it', space: 'sw-1' });
  assert.equal(taskPrompt.includes(reference), false);
  assert.match(taskPrompt, /The user's task:/);
  assert.match(taskPrompt, /swarm tools/i);
});

test('toolReferenceCoversEveryActionWorkspaceModeAndChannelOp', () => {
  const reference = prompts.SWARM_TOOL_REFERENCE;
  for (const action of ['status', 'models', 'title', 'add', 'kill', 'model', 'channel']) {
    assert.match(reference, new RegExp(`\\b${action}\\b`), `missing action ${action}`);
  }
  for (const workspace of ['inherit', 'share']) {
    assert.match(reference, new RegExp(`\\b${workspace}\\b`), `missing workspace ${workspace}`);
  }
  assert.doesNotMatch(reference, /inherit\|share\|branch/);
  for (const op of ['create', 'archive', 'subscribe', 'unsubscribe', 'list']) {
    assert.match(reference, new RegExp(`\\b${op}\\b`), `missing channel op ${op}`);
  }
  assert.match(reference, /provider\/id#variant/);
  assert.match(reference, /discard_changes/);
  assert.match(reference, /agent/);
  assert.match(reference, /workspaceLanding/);
  assert.match(reference, /primaryAgents/);
  assert.match(reference, /post_message/);
  assert.match(reference, /read_board/);
  assert.match(reference, /swarm_wait/);
  assert.match(reference, /mentions_only/);
  assert.match(reference, /owner/i);
  assert.match(reference, /peer/i);
});

test('toolReferenceDocumentsHostDefaultAndVariant', () => {
  const reference = prompts.SWARM_TOOL_REFERENCE;
  assert.match(reference, /host default/i);
  assert.match(reference, /provider\/id#variant/);
  assert.doesNotMatch(reference, /not supported/i);
  assert.match(reference, /optional .*model variant/i);
  assert.match(reference, /requires model on add/i);
});

test('rolePromptsAndReferenceContainNoPointerPhrases', () => {
  const texts = [
    prompts.SWARM_TOOL_REFERENCE,
    prompts.swarmSystemPrompt({ role: 'owner' }),
    prompts.swarmSystemPrompt({ role: 'peer' }),
    prompts.swarmTaskPrompt({ task: 'ship it', space: 'sw-1' }),
  ];
  for (const text of texts) {
    assert.doesNotMatch(text, /refs\/swarm/);
    assert.doesNotMatch(text, /branch is an isolated clone/i);
    assert.doesNotMatch(text, /Reference is in/i);
    assert.doesNotMatch(text, /action=help|action="help"/i);
    assert.doesNotMatch(text, /see instructions|see docs|see the docs|see the instructions/i);
  }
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

test('eventRecoveryIgnoresNonMemberSessionsWithoutDbWork', async (t) => {
  const markCalls = [];
  let resolveSeen;
  const seen = new Promise((resolve) => { resolveSeen = resolve; });
  const ctx = {
    event: {
      subscribe: async () => eventSource([
        { type: 'session.execution.failed', sessionID: 'ses-ghost', data: { reason: 'nope' } },
        { type: 'session.execution.failed', sessionID: 'ses-active', data: { reason: 'boom' } },
      ]),
    },
  };
  const cleanup = registerEventRecovery(ctx, {
    isActiveSession: (sessionID) => sessionID === 'ses-active',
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
    sleep(1000).then(() => { throw new Error('active event was not processed'); }),
  ]);
  assert.deepEqual(markCalls, [{ sessionID: 'ses-active', reason: 'boom' }]);
  await cleanup();
});
