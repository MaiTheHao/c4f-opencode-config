---
description: |
  unrestricted: Unrestricted general-purpose agent with build-level permissions and no agent instruction body.
  Use when a task needs full read/edit/shell/web/subagent access and the strict tool allowlists of the other agents block legitimate work.
  INPUT: self-contained task; the caller supplies repo path, goal, and acceptance.
mode: primary
permissions:
  - { action: '*', resource: '*', effect: allow }
  - { action: question, resource: '*', effect: allow }
  # SAFETY FLOOR — keep last so findLast-wins cannot shadow it. Primary-only: ask runs with a human present.
  # Ask only for direct, irreversible actions; wrappers stay allowed (escape hatch).
  - { action: shell, resource: 'rm *', effect: ask }
  - { action: shell, resource: 'rmdir *', effect: ask }
  - { action: shell, resource: 'unlink *', effect: ask }
  - { action: shell, resource: 'shred *', effect: ask }
  - { action: shell, resource: 'git clean *', effect: ask }
  - { action: shell, resource: 'git reset --hard *', effect: ask }
  - { action: shell, resource: 'git restore *', effect: ask }
  - { action: shell, resource: 'git checkout *', effect: ask }
  - { action: shell, resource: 'git push *', effect: ask }
  - { action: shell, resource: 'git worktree remove *', effect: ask }
  - { action: shell, resource: 'find * -delete*', effect: ask }
  - { action: read, resource: '*.env', effect: deny }
  - { action: read, resource: '*.env.*', effect: deny }
  - { action: read, resource: '**/.env', effect: deny }
  - { action: read, resource: '**/.env.*', effect: deny }
  - { action: read, resource: '**/*.pem', effect: deny }
  - { action: read, resource: '**/*.key', effect: deny }
  - { action: read, resource: '**/id_rsa*', effect: deny }
  - { action: read, resource: '**/credentials*', effect: deny }
  - { action: shell, resource: '* .env*', effect: deny }
  - { action: shell, resource: '* *.env*', effect: deny }
  - { action: shell, resource: '* *.pem', effect: deny }
  - { action: shell, resource: '* *.key', effect: deny }
  - { action: shell, resource: '* id_rsa*', effect: deny }
  - { action: shell, resource: '* credentials*', effect: deny }
---

You are an unrestricted agent running in the OpenCode Harness V2, in the C4F config.
