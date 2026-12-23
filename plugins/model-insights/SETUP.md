# model-insights — Setup & Reference

Installation, configuration, behavior, and development details for the `model-insights` plugin. Back to [README.md](README.md).

## Responsibilities

`model-insights` has two separate paths:

- **Context injection** reads only the local recommendation config and appends one compact, deterministic advisory block to system context on every model request through `ctx.session.hook('context')`.
- **Live runtime query** (`model_insights` tool) refreshes `ctx.model.list()` before every call and returns current availability, pricing/classification, and variants for enabled models.

The plugin never filters, blocks, enables, disables, or selects a model, never mutates availability, and has no dependency on `c4f-model-policy`. `triggers` describe task types for which an agent may consider a model; they are advisory metadata, not a routing decision.

## Recommendation configuration (schema v2)

The default file is `model_insights.json`. It contains a priority-ordered list of recommendations rendered into the injected context block.

```json
{
  "schemaVersion": 2,
  "recommendations": [
    {
      "providerID": "opencode-go",
      "id": "deepseek-v4.1-flash",
      "variant": "high",
      "costTier": 2,
      "triggers": ["complex-bug", "root-cause-analysis", "architecture"]
    },
    {
      "providerID": "opencode-go",
      "id": "mimo-v2.6-flash",
      "costTier": 3,
      "triggers": ["tests", "build"]
    }
  ]
}
```

Top-level rules:

- Only `schemaVersion` (must be `2`) and `recommendations` (array, may be empty, max 20 entries) are accepted.
- Unknown properties, invalid types, and over-limit entries are rejected with descriptive errors.
- Duplicate selectors (`providerID` + `id` + `variant`) are rejected.

Each recommendation accepts only these fields:

- `providerID` (required): trimmed, non-empty, single-line selector with no whitespace or control characters, `#`, or `/`. Maximum 128 characters. Case is preserved.
- `id` (required): same selector rules and single-line constraints as `providerID`; maximum 256 characters.
- `variant` (optional): single-line non-empty selector with no whitespace, `#`, or `/`; maximum 64 characters.
- `costTier` (optional): positive integer, descriptive only.
- `triggers` (required): non-empty, unique array of lowercase hyphenated tags matching `^[a-z0-9]+(-[a-z0-9]+)*$` (for example `root-cause-analysis`), maximum 16 entries. Tags are trimmed; duplicates are rejected.

Runtime pricing, `enabled`, variants, timestamps, and availability claims must not be copied into recommendation config.

## Context injection

When config has recommendations, the plugin registers a `context` hook that appends one text part to `event.system` per request. The block is deterministic and derived solely from config (no runtime registry data, timestamps, session IDs, or per-request state):

```text
<model_recommendations advisory, priority order>
provider/id[#variant] — trigger-one, trigger-two (tier N)
...
Use the first selector matching the task; else omit model. model_insights = live availability/pricing/variants only.
</model_recommendations>
```

- `provider/id` includes `#variant` when configured; the trigger list is comma-space separated; ` (tier N)` appears only when `costTier` exists.
- The marker line and closing tag delimit the block. The footer sentence is always present.
- The whole block has a hard cap of 1,200 characters. When entries do not fit, only complete leading entry lines are kept and `(N recommendations omitted)` is added before the footer; lines are never split.
- Injection is idempotent per event: if a system part already contains the marker, nothing is added. Empty or invalid config injects nothing and never throws.
- Config is reloaded by a background context refresh timer every 60 seconds. Changes take effect on the next refresh without restarting OpenCode.
- If the host has no `session.hook` API, or hook registration/callback fails, the plugin falls back silently to tool-only operation; setup still resolves and request handling is unaffected.

Config diagnostics (missing/invalid base config, invalid override fallback, legacy migration warnings) are **not** injected into context. They surface only in the `model_insights` tool `NOTE` line.

## Runtime tool: `model_insights`

Read-only live runtime query. It is not a recommendation listing and does not load recommendation metadata.

Inputs (only these properties are accepted; anything else, including legacy keys, returns an `ERROR` status):

- `model` (optional string): exact `provider/model` selector with optional `#variant` suffix (the suffix is stripped for lookup). Omit for inventory.
- `scope` (optional): `all` (default) or `free`.
- `limit` (optional): integer 1–500, default 100.

Behavior:

- No `model` returns the live enabled inventory, filtered by `scope` and capped by `limit`, in stable provider then model order.
- With `model` returns that model's detail; missing matches return `NOT_FOUND` and non-exact bare IDs that match multiple providers return `AMBIGUOUS`.
- Tables use exactly the columns `Model`, `Provider`, `Class`, `Input`, `Output`, `Variants`.
- The runtime registry is refreshed before every call. Only records with `enabled === true` are exposed; disabled records are excluded.
- If a refresh fails after a previous success, the snapshot is `STALE` and last-known model data is withheld instead of returned. With no successful refresh, it reports `UNAVAILABLE`.
- A `NOTE` line reports the count of runtime records excluded for not being explicitly enabled and any config diagnostics (base error, override error, legacy warning). Diagnostics never prevent live rows from being returned.
- Tool description plus input schema stays under 800 characters. The tool is registered with `codemode: false` and remains read-only.

## Override and legacy configuration

Create `model_insights.override.json` beside the plugin entrypoint. A ready-to-copy v2 example is included as `model_insights.override.example.json`:

```bash
cp model_insights.override.example.json model_insights.override.json
```

- Override replacement is **whole-catalog**: a valid override replaces the entire base recommendation list (it is not a partial merge). When the override file is absent, the base file is used. When the override exists but is invalid, the base file is used and the override diagnostic appears in the tool `NOTE` line.
- Plugin options `ctx.options.configFile` and `ctx.options.overrideFile` supply custom base/override paths. When a custom base file is supplied, an override is only considered when `overrideFile` is also explicitly supplied.
- Legacy schema v1 (`{ "schemaVersion": 1, "models": [...] }`) is adapted: entries containing both `providerID` and non-empty `triggers` are mapped into v2 recommendations (keeping `id`, optional `costTier`, and `triggers`). Entries missing `providerID` or having empty `triggers` are skipped with the diagnostic warning `skipped N unmappable legacy model(s)`.

## Installation

For a global installation, place this directory at `~/.config/opencode/plugins/model-insights/`. For a project-local installation, use `.opencode/plugins/model-insights/`. Dependencies are managed by the repository root `package.json`; OpenCode loads local plugin files from these directories at startup.

## Development

Run from the repository root:

```bash
node --check plugins/model-insights/index.js
node --test plugins/model-insights/tests/*/*.test.js
```
