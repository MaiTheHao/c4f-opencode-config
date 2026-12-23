import test from 'node:test';
import assert from 'node:assert/strict';
import { ADVISORY_KEY, advisorySignature, buildInstruction, MARKER } from '../src/modules/check-for-update/warn.js';

const behind = {
  version: 1,
  checkedAt: Date.UTC(2026, 10, 13, 21, 40, 0),
  repos: [
    {
      name: 'c4f-opencode-config',
      label: '~/.config/opencode',
      branch: 'master',
      upstream: 'origin/master',
      state: 'behind',
      ahead: 0,
      behind: 3,
    },
    {
      name: 'c4f-agent-skills',
      label: '~/.agents/skills',
      state: 'not-installed',
    },
  ],
};

test('instruction is a marked block that names every pending repo', () => {
  const text = buildInstruction(behind);
  assert.match(text, new RegExp(`^${MARKER}`));
  assert.match(text, /<\/c4f-update-check>$/);
  assert.match(text, /~\/\.config\/opencode: 3 commit\(s\) behind origin\/master/);
  assert.match(text, /~\/\.agents\/skills: not installed/);
  assert.match(text, /c4f-update/);
});

test('instruction carries no timestamp and no slash-command reference', () => {
  const text = buildInstruction(behind);
  assert.doesNotMatch(text, /2026-11-13|checked /);
  assert.doesNotMatch(text, /Run \/c4f-update|toast/);
});

test('offline repos are labelled with the last known count', () => {
  const offline = {
    repos: [{ ...behind.repos[0], offline: true }],
  };
  const text = buildInstruction(offline);
  assert.match(text, /3 commit\(s\) behind origin\/master \(offline, last known\)/);
});

test('instruction is silent when everything is current', () => {
  const current = {
    checkedAt: Date.now(),
    repos: [{ name: 'a', label: '~/a', state: 'up-to-date' }],
  };
  assert.equal(buildInstruction(current), undefined);
  assert.equal(buildInstruction(undefined), undefined);
});

test('advisory key is a slash-free instruction entry key', () => {
  assert.equal(ADVISORY_KEY, 'c4f.update-check');
  assert.match(ADVISORY_KEY, /^[a-z0-9][a-z0-9._-]*$/);
  assert.ok(!ADVISORY_KEY.includes('/'));
});

test('signature tracks repo identity, state and count only', () => {
  assert.equal(advisorySignature(behind), 'c4f-opencode-config:behind:3|c4f-agent-skills:not-installed:0');
  assert.equal(advisorySignature({ repos: [{ ...behind.repos[0], behind: 4 }] }), 'c4f-opencode-config:behind:4');
  assert.equal(advisorySignature({ repos: [{ name: 'a', state: 'up-to-date' }] }), '');
  assert.equal(advisorySignature(undefined), '');
});

test('instruction names new agent changelog files and follow-up guidance', () => {
  const state = {
    repos: [
      {
        ...behind.repos[0],
        newChanges: ['changes/3.4.1.agent.md', 'changes/foo.agent.md'],
      },
      behind.repos[1],
    ],
  };
  const text = buildInstruction(state);
  assert.match(
    text,
    /- ~\/\.config\/opencode: 3 commit\(s\) behind origin\/master\n {2}New agent changelog files: changes\/3\.4\.1\.agent\.md, changes\/foo\.agent\.md/,
  );
  assert.match(text, /After the approved update succeeds, read the listed agent changelog files/);
  assert.match(text, /instead of the human changelog/);
  assert.match(text, /step-by-step tasks/);
  assert.match(text, /breaking or multi-step/);
  assert.doesNotMatch(buildInstruction(behind), /New agent changelog files:/);
});

test('signature changes with new agent changelog files and stays legacy when absent', () => {
  const repo = behind.repos[0];
  assert.equal(advisorySignature({ repos: [repo] }), 'c4f-opencode-config:behind:3');
  assert.equal(
    advisorySignature({ repos: [{ ...repo, newChanges: [] }] }),
    'c4f-opencode-config:behind:3',
  );
  assert.equal(
    advisorySignature({ repos: [{ ...repo, newChanges: ['changes/3.4.1.agent.md'] }] }),
    'c4f-opencode-config:behind:3:changes/3.4.1.agent.md',
  );
  const two = advisorySignature({
    repos: [{ ...repo, newChanges: ['changes/3.4.1.agent.md', 'changes/foo.agent.md'] }],
  });
  assert.equal(two, 'c4f-opencode-config:behind:3:changes/3.4.1.agent.md,changes/foo.agent.md');
  assert.equal(
    advisorySignature({ repos: [{ ...repo, newChanges: ['changes/foo.agent.md', 'changes/3.4.1.agent.md'] }] }),
    two,
    'signature order is deterministic',
  );
  assert.notEqual(two, advisorySignature({ repos: [{ ...repo, newChanges: ['changes/3.4.1.agent.md'] }] }));
});
