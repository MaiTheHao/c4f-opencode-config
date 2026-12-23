# decision - Usage Guide

Detailed documentation for the [decision module](README.md): how to get the port, call a decision model, configure
providers and options, handle errors, lifecycle, and experimental API dependencies.

## Getting the port

### In another plugin module

The decision module is initialized before other modules, so later modules get the port via `ctx`:

```js
export async function run(ctx) {
  const port = getDecisionPort(ctx);
  if (!port) return; // decision is disabled or not wired yet

  const { value } = await port.predicate({
    state: 'Customer requested a refund.',
    instructions: 'Is this request urgent?',
  });

  if (value) {
    // ...
  }

  return { dispose: async () => {} };
}
```

`getDecisionPort(ctx)` returns `null` if the module is disabled or after the plugin has `dispose()`d.

### Standalone

Standalone has no `ctx.experimental.generate.decisions`, so use a direct provider (`openai`,
`google`, or a custom provider):

```js
const port = createDecisionPort({
  models: ['openai/gpt-6-luna', 'google/gemini-decision-1'],
  timeoutMs: 15_000,
});

const result = await port.predicate({
  state: 'Refund requested',
  instructions: 'Is this urgent?',
});

await port.dispose();
```

> Models `opencode/*` and `opencode-go/*` go through the OpenCode Decision API
> (`ctx.experimental.generate.decisions`), so they can only be used when there is `ctx` from the plugin runtime (or a
> fake `deps.ctx` in tests). If the OpenCode API is unavailable, these models fail-closed.

## Quick calls

### Predicate (yes/no)

```js
const res = await port.predicate({
  state: 'Refund requested',
  instructions: 'Is this urgent?',
  threshold: 0.7, // default 0.5
});

console.log(res.value);       // boolean
console.log(res.probability); // 0..1
console.log(res.noul);        // 0..1
```

### Choice

```js
const res = await port.choice({
  state: 'Refund requested',
  instructions: 'Choose a reply tone',
  criteria: {
    calm: 'Calm',
    firm: 'Firm',
  },
});

console.log(res.choice);        // selected key
console.log(res.probabilities); // { calm: 0.8, firm: 0.2 }
```

### Score

```js
const res = await port.score({
  state: 'Refund requested',
  instructions: 'Rate the severity',
  levels: ['low', 'mid', 'high'],
});

console.log(res.score);         // index of the selected level
console.log(res.probabilities); // { 0: 0.1, 1: 0.2, 2: 0.7 }
```

### `decide()` — multiple questions at once

```js
const res = await port.decide({
  state: 'Customer was double charged and wants a refund',
  questions: {
    urgent: {
      type: 'noul',
      instructions: 'Is this urgent?',
      threshold: 0.6,
    },
    tone: {
      type: 'choice',
      instructions: 'Pick a tone',
      criteria: { calm: 'Calm', firm: 'Firm' },
    },
    severity: {
      type: 'score',
      instructions: 'Rate severity',
      criteria: ['low', 'mid', 'high'],
    },
  },
});

console.log(res.answers.urgent.value);
console.log(res.answers.tone.choice);
console.log(res.answers.severity.score);
```

## Request schema

`decide(request)` accepts these fields:

| Field | Type | Description |
| --- | --- | --- |
| `state` | non-empty string, object, or array | Content for the model to evaluate. Alias: `input` |
| `questions` | object `{ [id]: question }` or array `[{ id, ... }]` | Question list, must be non-empty |
| `model` | string | Override the primary model for this call |
| `models` | string or string[] | Exact model chain for this call |
| `fallbacks` | string or string[] | Append fallback models |
| `profile` | string | Use a configured profile's chain |
| `longContext` | boolean | Use the `longContextMaxContextTokens` limit during request precheck |
| `timeoutMs` | number | Timeout for this call |
| `signal` | `AbortSignal` | Cancel the request |

### Question types

| `type` | Alias | Required field | Optional field | Returned answer |
| --- | --- | --- | --- | --- |
| `noul` | `boolean`, `predicate` | `instructions` | `criteria: { true?, false? }`, `threshold` | `{ type: 'noul', noul, probability, value }` |
| `choice` | — | `instructions`, `criteria` or `choices` | — | `{ type: 'choice', choice, probabilities, confidence? }` |
| `score` | — | `instructions`, `criteria` or `levels` | — | `{ type: 'score', score, probabilities, legend?, confidence? }` |

- `instructions`: non-empty string, object, or array.
- `criteria` for `choice`: map `{ value: description | null }` or array `string` / `{ value, description }`; up to 255 choices.
- `criteria` / `levels` for `score`: non-empty array of labels, 2 to 10 levels (up to 255 if the entire chain is Google).
- `answers` is validated 1-1 against `questions`: missing, extra, wrong type, or probability outside `[0, 1]` all throw.

### Response schema

```js
{
  answers,       // map of answers normalized by question id
  usage,         // { inputTokens, outputTokens, totalTokens } (if the provider returned it)
  model,         // canonical ref, e.g. 'opencode/jev-1.16'
  modelRef,
  canonicalRef,
  providerID,
  id,
  transport,     // 'opencode' | 'direct'
  fallbackUsed,  // true if more than the first model had to be tried
  attempts,      // list of attempts, secrets redacted
}
```

## Choosing models and fallbacks

Model ref syntax: `<provider>/<model-id>`. If only `<model-id>` is passed, the provider defaults to
`opencode`.

```js
// Change the primary for this call
await port.predicate({
  model: 'opencode/jev-1.16',
  state: '...',
  instructions: '...',
});

// Exact chain for this call
await port.decide({
  models: ['opencode/jev-1.16', 'google/gemini-decision-1'],
  state: '...',
  questions: { /* ... */ },
});

// Append fallbacks after the current chain
await port.decide({
  fallbacks: ['openai/gpt-6-luna'],
  state: '...',
  questions: { /* ... */ },
});
```

- `model: 'X'` puts `X` first and keeps the default chain behind it.
- `models: ['X']` uses exactly this chain, without keeping the default chain.
- `gemini/<id>` automatically maps to `google/<id>`, unless you configure a provider named `gemini`.
- See the models advertised by providers: `await port.listModels()`.

### Default configuration

```js
const port = createDecisionPort({
  model: 'opencode/jev-1.16',              // primary
  models: ['opencode/jev-1.16'],           // or full chain
  fallbacks: ['opencode-go/jev-1.14'],     // appended after models
  profiles: {
    fast: {
      models: ['opencode/jev-1.13-free'],
      timeoutMs: 10_000,
    },
    long: {
      models: ['opencode/jev-1.16'],
      longContext: true,
      timeoutMs: 60_000,
    },
  },
});
```

Call by profile:

```js
await port.decide({
  profile: 'long',
  state: '...',
  questions: { /* ... */ },
});
```

Default when nothing is configured: `opencode/jev-1.13-free`.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Disable the module (`enabled: false` or env `C4F_DECISION=0`) |
| `model` | — | Primary model |
| `models` | `['opencode/jev-1.13-free']` | Model chain |
| `fallbacks` | `[]` | Appended after `models` |
| `profiles` | `{}` | Named chains with `models`, `longContext?`, `timeoutMs?` |
| `providers` | built-in preset | Override `baseURL`, `protocol`, `apiKey`, `apiKeyEnv`, `headers`, `maxContextTokens`, ... |
| `preferOpencodeApi` | `true` | Prefer the OpenCode Decision API (`ctx.experimental.generate.decisions`) when available at runtime |
| `cooldownMs` | `3600000` | Cooldown duration for retryable-failed models (max `86400000`, `0` = disabled) |
| `timeoutMs` | `30000` | Timeout per attempt |
| `allowInsecureHttp` | `false` | Allow `http://` to non-loopback hosts |

### Environment variables

```bash
C4F_DECISION=0                                  # disable module
C4F_DECISION_MODELS='opencode/jev-1.16,opencode-go/jev-1.14'
DECISION_MODEL='opencode/jev-1.16'
```

`C4F_DECISION_MODELS` / `DECISION_MODEL` are only used when options do not pass `model` / `models`
/ `fallbacks`.

## Providers and credentials

### Built-in providers

| Provider | Transport | Default base URL (metadata) | Credential |
| --- | --- | --- | --- |
| `opencode` | OpenCode Decision API (no direct) | `https://opencode.ai/inference/systemone/v1` | Managed by OpenCode host |
| `opencode-go` | OpenCode Decision API (no direct) | `https://opencode.ai/inference/go/v1` | Managed by OpenCode host |
| `openai` | direct `openai-decisions` | `https://api.openai.com/v1` | `OPENAI_API_KEY` or options/CLI/auth.json |
| `google` | direct `google-decisions` | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or options/CLI/auth.json |

For direct providers (`openai`, `google`, custom), credentials are resolved separately per provider
in this order:

1. `options.providers[id].apiKey` (supports `{env:VAR}`) or `settings.apiKey` from the provider registry.
2. OpenCode host integration, then `opencode auth export`, then the SQLite credential store (read-only).
3. Legacy `auth.json` file.
4. Provider-specific environment variable (table above, or `apiKeyEnv` for custom providers).

`opencode` / `opencode-go` do not use the module's credential resolver; the OpenCode Decision API
handles auth on the host side.

### Credentials via options

```js
createDecisionPort({
  models: ['openai/gpt-6-luna'],
  providers: {
    openai: {
      apiKey: '{env:OPENAI_API_KEY}',
    },
  },
});
```

### Custom provider

A custom provider uses a direct HTTP adapter (`openai-decisions` or `google-decisions`):

```js
createDecisionPort({
  models: ['myapi/fev'],
  providers: {
    myapi: {
      protocol: 'openai-decisions', // 'openai-decisions' | 'google-decisions'
      baseURL: 'https://api.example.com/v1',
      apiKey: '{env:MYAPI_KEY}',
      apiKeyEnv: 'MYAPI_KEY',
      maxContextTokens: 64_000,
      headers: {
        'x-organization': 'acme',
      },
    },
  },
});
```

- `https://` is always allowed; `http://` is only allowed for loopback (`127.0.0.1`, `localhost`, `[::1]`) or when `allowInsecureHttp: true` is enabled.
- A `baseURL` containing an unresolved `${VAR}` placeholder is rejected.
- Google always sends the key via the `x-goog-api-key` header, never putting the key in the URL.
- A custom provider that wants to go through the OpenCode Decision API does not need a direct adapter; just configure the provider in OpenCode and declare the model ref in the module (OpenCode host handles endpoint/credential).
- Disable the OpenCode API for individual direct providers: `providers.<id>.allowOpencodeApi: false`.

## Other methods

### `listModels()`

```js
const models = await port.listModels();
```

Each element has the form:

```js
{
  canonicalRef,    // 'opencode/jev-1.16'
  providerID,
  id,
  name,
  protocol,
  endpoint,
  maxContextTokens,
  configured,      // whether it is in options.models / profiles
  source,          // discovery source (if any)
}
```

### `ping(opts?)`

Probes the first model in the chain; concurrent `ping()` calls on the same model/endpoint are merged
into one.

```js
const ping = await port.ping();
console.log(ping.ok); // true
```

You can pass overrides like `decide()`:

```js
await port.ping({ model: 'opencode/jev-1.16' });
```

### `health()`

Returns a status snapshot without keys/tokens:

```js
const health = port.health();
// {
//   defaultChain: ['opencode/jev-1.16', ...],
//   profiles: { fast: { models: [...], timeoutMs: 10000 } },
//   opencodeApiStatus: 'available' | 'demoted' | 'unavailable',
//   cooldowns: { ... },
//   providers: {
//     opencode: {
//       protocol, endpoint, maxContextTokens, allowOpencodeApi,
//       configured, source, kind, expiresAt,
//     },
//   },
// }
```

### `dispose()`

Releases caches/cooldowns and stops event subscriptions:

```js
await port.dispose();
```

If the module is loaded via the plugin, the plugin's `dispose()` calls this step automatically.

## Error handling and fallback

Every thrown error is a `DecisionError`:

```js
try {
  await port.predicate({ state: '...', instructions: '...' });
} catch (err) {
  if (err instanceof DecisionError) {
    console.log(err.kind);       // 'quota' | 'rate_limit' | ...
    console.log(err.status);     // HTTP status if present
    console.log(err.retryable);  // boolean
    console.log(err.attempts);   // attempts, secrets redacted
    console.log(err.providerID);
    console.log(err.model);
  }
}
```

- **Automatic fallback to the next model:** quota exhausted (`402`, quota `429`), rate-limit (`429`), context overflow (`413`, `400` context length, or exceeding `maxContextTokens`), timeout (`408`, `425`), network errors, `5xx` / upstream outage (`422`).
- **No fallback (fail-closed):** `401` (only refresh CLI/integration credential once then retry), `403`, unknown model (`400`), refusal, malformed response, invalid request, caller abort.
- **Cooldown:** set for `quota`, `rate_limit`, `timeout`, `outage`, `network`; **not** set for `context_overflow`.
- `err.message`, `err.detail`, `err.attempts`, and `JSON.stringify(err)` all have secrets redacted.

## Experimental API dependency (`ctx.experimental.generate.decisions`)

> **Warning:** this is an experimental OpenCode API. If OpenCode renames it, changes the
> request/response shape, or changes behavior, the OpenCode API path may break. The module uses exactly one
> experimental API; everything else uses `ctx.provider`, `ctx.model`, `ctx.integration`,
> `ctx.storage`, `ctx.event` (not under `ctx.experimental`).
>
> Verified with `@opencode/plugin@2.6.6`: `ctx.experimental.generate.decisions` is exposed
> (the earlier `2.1.4` release did not have it). The client returns an unwrapped `GenerateDecisionResult`
> (no more `{ data }` wrapper).

The module feature-detects `typeof ctx?.experimental?.generate?.decisions === 'function'` when creating the port
and calls `ctx.experimental.generate.decisions(request)` when the OpenCode API is selected. The OpenCode API is
used when `options.preferOpencodeApi` is enabled, the OpenCode transport has not been demoted, and the target allows
`allowOpencodeApi`.

`opencode/*` and `opencode-go/*` only have this transport; if the OpenCode API is unavailable for those models,
the call fails closed with `DecisionError(kind: 'invalid_request')`. For providers with a direct adapter
(`openai`, `google`, custom), when the OpenCode transport is demoted due to a shape fault, the current call
automatically falls through to the direct adapter.

### Request/response contract sent by the module

Request sent to the OpenCode API:

```js
{
  model: { providerID, id },
  // state as a string:
  input: [{ type: 'text', text: state }],
  // or state as an object/array:
  // input: [{ type: 'json', value: state }],
  questions: [
    { type: 'predicate', name, instructions, criteria? },
    { type: 'choice', name, instructions, choices: [{ value, description }] },
    { type: 'score', name, instructions, levels: [{ label }] },
  ],
}
```

Actual response from `@opencode/plugin@2.6.6` (`GenerateDecisionResult`):

```js
{
  answers: [
    { name, type: 'predicate', probability },
    {
      name,
      type: 'choice',
      choice, // string | boolean
      probabilities: [{ value, probability }],
      confidence,
    },
    {
      name,
      type: 'score',
      score,
      probabilities: [{ value, label, probability }],
      confidence,
    },
    { name, type: 'error', reason, message? }, // refusal -> fail-closed
  ],
  tokens: { input?, output? },
  cost?,
  native?,
}
```

The module converts array-shaped `choice.probabilities` / `score.probabilities` into a map keyed by value so it can
validate 1-1 against `criteria`; it still accepts the old shape (`probabilities` as an object map or `noul`,
`usage`) so old data does not break. `answers` must be an array, exactly 1-1 by `name` for every
entry in `questions`, with valid fields. `tokens` is normalized to
`{ inputTokens, outputTokens, totalTokens }`.

### When OpenCode changes the Experimental API

- **Missing / renamed / no longer a function:** the OpenCode API is marked unavailable; the module does not call it. Direct providers (`openai`, `google`, custom) still work via the Direct HTTP adapter; `opencode/*` / `opencode-go/*` models fail-closed because there is no direct transport left. No crash at startup.
- **Request/response shape mismatch, missing fields, extra/missing answers, wrong type, wrong probability/choice/score:** throws `OpencodeDecisionApiShapeError`; the OpenCode transport is **permanently demoted for that port instance**, the current call **falls through to the Direct adapter within the same request** if the provider has a direct adapter, and later calls skip the OpenCode API; `health().opencodeApiStatus === 'demoted'`.
- **Refusal (`answer.type === 'error'`):** throws `DecisionError` of kind `refusal`, does **not** demote the OpenCode API and does **not** fallback.
- **Other errors (auth, timeout, network, quota, 5xx,...):** classified like normal errors, no demotion; the fallback/cooldown table applies.
- **Behavior changes but the shape remains valid:** the module cannot detect this on its own. Complete workaround:

```js
// Disable the OpenCode API for all direct providers (openai/google/custom)
createDecisionPort({ preferOpencodeApi: false, /* ... */ });

// Or disable it for a specific provider (openai/google/custom)
createDecisionPort({
  models: ['openai/gpt-6-luna'],
  providers: {
    openai: { allowOpencodeApi: false },
  },
});
```

- For `opencode/*` / `opencode-go/*`: there is no `preferOpencodeApi: false` substitute because there is no System One direct transport left; the OpenCode Decision API is the only option.
- The OpenCode API contract is locked by tests for the transport and decision port; if OpenCode changes the API, update the request/response translation and corresponding tests.

## Lifecycle

- The module is wired via `run(ctx, options)` and exposes the port via `getDecisionPort(ctx)`.
- When the runtime has `ctx.event.subscribe`, the events `credential.updated`, `credential.switched`, `provider.updated`, `model.updated` automatically clear the related credential/catalog caches.
- The module does not call `ctx.tool.transform`, and does not create commands/hooks/servers.

## Running tests / injecting fake environments

`createDecisionPort(options, deps)` and `run(ctx, options, deps)` accept `deps` for testing or integration:

```js
const port = createDecisionPort(
  { models: ['opencode/jev-1.16'] },
  {
    env: { OPENCODE_API_KEY: 'test-key' },
    ctx,                 // OpenCode runtime if available
    clock: () => Date.now(),
    fetchFn: myFetch,            // used for catalog discovery
    transportFetchFn: myFetch,   // used for direct HTTP transports
    execFileFn: myExecFile,      // simulates `opencode auth export` / `--version`
    readStoreDb: myStoreDb,      // simulates the SQLite credential store
    storage: myStorage,          // storage snapshot for catalog
  },
);
```

## Verification

```bash
node --check plugins/c4f-plugin/index.js
node --test "plugins/c4f-plugin/test/**/*.test.js"
```
