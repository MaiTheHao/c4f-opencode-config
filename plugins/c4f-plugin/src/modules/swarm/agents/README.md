# Swarm agents

Swarm agent definitions are plain JS modules in `definitions/`. They are
validated by `defineSwarmAgent(spec)`, collected into a registry, and registered
as native OpenCode agents under the `swarm/<id>` namespace through
`ctx.agent.transform` + `editor.update`.

## Definition schema

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `id` | string | required | lowercase `[a-z0-9][a-z0-9_-]{0,31}` |
| `name` | string | `id` | non-empty display name |
| `description` | string | `''` | shown in agent lists and prompts |
| `mode` | `primary\|all\|subagent` | `primary` | only `primary`/`all` are callable from `swarm add` |
| `hidden` | boolean | `false` | hidden agents cannot be resolved |
| `system` | string | `''` | agent system prompt |
| `permissions` | rule[] | `[]` | ordered native rules `{ action, resource, effect }` |
| `model` | object | none | `{ providerID, id, variant? }` (`variant` must be a non-empty string) |
| `steps` | integer | none | positive integer |

Unknown fields and invalid values are rejected with a configuration error.
`model.variant`, when present, must be a non-empty string.

## Permission rules

OpenCode evaluates permission rules with last-match-wins semantics, so order is
preserved exactly. Use `permissionRule(action, resource, effect)` to build a
validated rule and `mergePermissionRules(...lists)` to compose lists without
mutating the inputs:

```js
import { defineSwarmAgent, permissionRule, mergePermissionRules } from '../factory.js';

const base = [permissionRule('*', '*', 'ask')];

export default defineSwarmAgent({
  id: 'builder',
  name: 'Swarm Builder',
  description: 'Implements scoped changes and verifies them.',
  mode: 'primary',
  system: 'Work carefully and verify your change.',
  permissions: mergePermissionRules(base, [
    permissionRule('edit', '*', 'allow'),
    permissionRule('shell', 'rm *', 'deny'),
  ]),
});
```

Effects are `allow`, `ask`, or `deny`. Later rules override earlier rules with
the same scope.

## Adding a definition

1. Create `definitions/<id>.js` exporting the result of `defineSwarmAgent`.
2. Import it in `definitions/index.js` and include it in
   `SWARM_AGENT_DEFINITIONS`.
3. Restart or reload OpenCode so plugin setup registers the agent id
   `swarm/<id>`.

## Calling from `swarm add`

Pass `agent: "swarm/<id>"` to `swarm { action: "add" }`. Native OpenCode
`primary`/`all` agents (for example `slaves/builder` or `unrestricted`) are also
accepted; definitions and native agents are resolved to one canonical id before
any workspace or session is created. Without `agent`, the host default is used.
