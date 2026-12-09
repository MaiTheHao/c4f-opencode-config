---
description: |
  slaves/sub/unrestricted: Unrestricted general-purpose subagent with build-level permissions and no agent instruction body.
  Use when a task needs full read/edit/shell/web/subagent access and the strict tool allowlists of the other subagents block legitimate work.
  INPUT: self-contained task; caller supplies repo path, goal, and acceptance.
mode: subagent
permissions:
  - { action: '*', resource: '*', effect: allow }
  - { action: read, resource: '*.env', effect: ask }
  - { action: read, resource: '*.env.*', effect: ask }
  - { action: read, resource: '*.env.example', effect: allow }
  - { action: question, resource: '*', effect: allow }
  - { action: shell, resource: 'git push *', effect: deny }
  - { action: shell, resource: 'git reset --hard *', effect: deny }
  - { action: shell, resource: 'git clean *', effect: deny }
  - { action: shell, resource: 'rm -rf *', effect: deny }
---

You are a subagent running in the OpenCode Harness V2, in the slaves team of the C4F config.
