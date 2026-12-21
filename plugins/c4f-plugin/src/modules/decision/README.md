# decision — Hướng dẫn sử dụng

Module **Decision Port API** cho phép gọi decision model từ code JavaScript (ESM).
Module chỉ expose một port, **không** đăng ký tool, slash command hay server.

## Lấy port

### Trong module khác của `c4f-plugin`

`decision` chạy đầu tiên trong `registry.js`, nên mọi module phía sau lấy port bằng `ctx`:

```js
import { getDecisionPort } from '../decision/index.js';

export async function run(ctx) {
  const port = getDecisionPort(ctx);
  if (!port) return; // decision đang tắt hoặc chưa được wire

  const { value } = await port.predicate({
    state: 'Khách hàng yêu cầu hoàn tiền.',
    instructions: 'Yêu cầu này có khẩn cấp không?',
  });

  if (value) {
    // ...
  }

  return { dispose: async () => {} };
}
```

`getDecisionPort(ctx)` trả `null` nếu module bị tắt hoặc sau khi plugin đã `dispose()`.

### Standalone

Standalone không có `ctx.experimental.generate.decisions`, nên dùng provider direct
(`openai`, `google` hoặc custom provider):

```js
import { createDecisionPort } from './src/modules/decision/index.js';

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

> Model `opencode/*` và `opencode-go/*` đi qua OpenCode Decision API
> (`ctx.experimental.generate.decisions`), nên chỉ dùng được khi có `ctx` từ plugin runtime
> (hoặc `deps.ctx` giả trong test). Nếu OpenCode API không có, các model này fail-closed.

## Gọi nhanh

### Predicate (có/không)

```js
const res = await port.predicate({
  state: 'Refund requested',
  instructions: 'Is this urgent?',
  threshold: 0.7, // mặc định 0.5
});

console.log(res.value);       // boolean
console.log(res.probability); // 0..1
console.log(res.noul);        // 0..1
```

### Choice

```js
const res = await port.choice({
  state: 'Refund requested',
  instructions: 'Chọn giọng trả lời',
  criteria: {
    calm: 'Bình tĩnh',
    firm: 'Dứt khoát',
  },
});

console.log(res.choice);        // key được chọn
console.log(res.probabilities); // { calm: 0.8, firm: 0.2 }
```

### Score

```js
const res = await port.score({
  state: 'Refund requested',
  instructions: 'Đánh giá mức độ nghiêm trọng',
  levels: ['low', 'mid', 'high'],
});

console.log(res.score);         // index của level được chọn
console.log(res.probabilities); // { 0: 0.1, 1: 0.2, 2: 0.7 }
```

### `decide()` — nhiều câu hỏi cùng lúc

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

`decide(request)` nhận các field:

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `state` | string (không rỗng), object hoặc array | Nội dung để model đánh giá. Alias: `input` |
| `questions` | object `{ [id]: question }` hoặc array `[{ id, ... }]` | Danh sách câu hỏi, phải không rỗng |
| `model` | string | Override primary model cho call này |
| `models` | string hoặc string[] | Chuỗi model chính xác cho call này |
| `fallbacks` | string hoặc string[] | Nối thêm model dự phòng |
| `profile` | string | Dùng chain của profile đã cấu hình |
| `longContext` | boolean | Dùng giới hạn `longContextMaxContextTokens` khi precheck request |
| `timeoutMs` | number | Timeout cho call này |
| `signal` | `AbortSignal` | Huỷ request |

### Question types

| `type` | Alias | Field bắt buộc | Field tuỳ chọn | Answer trả về |
| --- | --- | --- | --- | --- |
| `noul` | `boolean`, `predicate` | `instructions` | `criteria: { true?, false? }`, `threshold` | `{ type: 'noul', noul, probability, value }` |
| `choice` | — | `instructions`, `criteria` hoặc `choices` | — | `{ type: 'choice', choice, probabilities, confidence? }` |
| `score` | — | `instructions`, `criteria` hoặc `levels` | — | `{ type: 'score', score, probabilities, legend?, confidence? }` |

- `instructions`: string không rỗng, object hoặc array.
- `criteria` cho `choice`: map `{ value: description | null }` hoặc array `string` / `{ value, description }`; tối đa 255 lựa chọn.
- `criteria` / `levels` cho `score`: array nhãn không rỗng, từ 2 đến 10 levels (tối đa 255 nếu toàn bộ chain là Google).
- `answers` được validate 1-1 với `questions`: thiếu, dư, sai type, xác suất ngoài `[0, 1]` đều ném lỗi.

### Response schema

```js
{
  answers,       // map câu trả lời đã chuẩn hoá theo question id
  usage,         // { inputTokens, outputTokens, totalTokens } (nếu provider trả về)
  model,         // canonical ref, vd 'opencode/jev-1.16'
  modelRef,
  canonicalRef,
  providerID,
  id,
  transport,     // 'opencode' | 'direct'
  fallbackUsed,  // true nếu phải thử nhiều hơn model đầu tiên
  attempts,      // danh sách các lần thử, đã redact secret
}
```

## Chọn model và fallback

Cú pháp model ref: `<provider>/<model-id>`. Nếu chỉ truyền `<model-id>`, provider mặc định là `opencode`.

```js
// Đổi primary cho call này
await port.predicate({
  model: 'opencode/jev-1.16',
  state: '...',
  instructions: '...',
});

// Chain chính xác cho call này
await port.decide({
  models: ['opencode/jev-1.16', 'google/gemini-decision-1'],
  state: '...',
  questions: { /* ... */ },
});

// Thêm fallback sau chain hiện tại
await port.decide({
  fallbacks: ['openai/gpt-6-luna'],
  state: '...',
  questions: { /* ... */ },
});
```

- `model: 'X'` đặt `X` lên đầu và vẫn giữ chain mặc định ở phía sau.
- `models: ['X']` dùng đúng chain này, không giữ chain mặc định.
- `gemini/<id>` tự map sang `google/<id>`, trừ khi bạn cấu hình provider tên `gemini`.
- Xem các model provider đang quảng bá: `await port.listModels()`.

### Cấu hình mặc định

```js
const port = createDecisionPort({
  model: 'opencode/jev-1.16',              // primary
  models: ['opencode/jev-1.16'],           // hoặc chain đầy đủ
  fallbacks: ['opencode-go/jev-1.14'],     // nối sau models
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

Gọi theo profile:

```js
await port.decide({
  profile: 'long',
  state: '...',
  questions: { /* ... */ },
});
```

Mặc định nếu không cấu hình gì: `opencode/jev-1.13-free`.

### Options

| Option | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `enabled` | `true` | Tắt module (`enabled: false` hoặc env `C4F_DECISION=0`) |
| `model` | — | Primary model |
| `models` | `['opencode/jev-1.13-free']` | Chain model |
| `fallbacks` | `[]` | Nối thêm sau `models` |
| `profiles` | `{}` | Named chain với `models`, `longContext?`, `timeoutMs?` |
| `providers` | preset built-in | Override `baseURL`, `protocol`, `apiKey`, `apiKeyEnv`, `headers`, `maxContextTokens`, ... |
| `preferOpencodeApi` | `true` | Ưu tiên OpenCode Decision API (`ctx.experimental.generate.decisions`) khi runtime có |
| `cooldownMs` | `3600000` | Thời gian cooldown model lỗi retryable (tối đa `86400000`, `0` = tắt) |
| `timeoutMs` | `30000` | Timeout mỗi attempt |
| `allowInsecureHttp` | `false` | Cho phép `http://` với host không phải loopback |

### Biến môi trường

```bash
C4F_DECISION=0                                  # tắt module
C4F_DECISION_MODELS='opencode/jev-1.16,opencode-go/jev-1.14'
DECISION_MODEL='opencode/jev-1.16'
```

`C4F_DECISION_MODELS` / `DECISION_MODEL` chỉ được dùng khi options không truyền `model` / `models` / `fallbacks`.

## Provider và credential

### Built-in providers

| Provider | Transport | Base URL mặc định (metadata) | Credential |
| --- | --- | --- | --- |
| `opencode` | OpenCode Decision API (không có direct) | `https://opencode.ai/inference/systemone/v1` | OpenCode host quản lý |
| `opencode-go` | OpenCode Decision API (không có direct) | `https://opencode.ai/inference/go/v1` | OpenCode host quản lý |
| `openai` | direct `openai-decisions` | `https://api.openai.com/v1` | `OPENAI_API_KEY` hoặc options/CLI/auth.json |
| `google` | direct `google-decisions` | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY`, `GOOGLE_API_KEY` hoặc options/CLI/auth.json |

Với provider direct (`openai`, `google`, custom), credential được resolve riêng theo từng
provider theo thứ tự:

1. `options.providers[id].apiKey` (hỗ trợ `{env:VAR}`) hoặc `settings.apiKey` từ provider registry.
2. OpenCode host integration → `opencode auth export` → SQLite credential store (read-only).
3. File legacy `auth.json`.
4. Biến môi trường riêng của provider (bảng trên, hoặc `apiKeyEnv` với custom provider).

`opencode` / `opencode-go` không dùng credential resolver của module; OpenCode Decision API
tự xử lý auth phía host.

### Credential qua options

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

Custom provider dùng direct HTTP adapter (`openai-decisions` hoặc `google-decisions`):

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

- `https://` luôn được phép; `http://` chỉ được phép với loopback (`127.0.0.1`, `localhost`, `[::1]`) hoặc khi bật `allowInsecureHttp: true`.
- `baseURL` chứa placeholder `${VAR}` chưa phân giải sẽ bị từ chối.
- Google luôn gửi key qua header `x-goog-api-key`, không đưa key lên URL.
- Custom provider muốn đi qua OpenCode Decision API thì không cần direct adapter; chỉ cần
  cấu hình provider trong OpenCode và khai báo model ref trong module (OpenCode host xử lý
  endpoint/credential).
- Tắt OpenCode API cho từng provider direct: `providers.<id>.allowOpencodeApi: false`.

## Method khác

### `listModels()`

```js
const models = await port.listModels();
```

Mỗi phần tử có dạng:

```js
{
  canonicalRef,    // 'opencode/jev-1.16'
  providerID,
  id,
  name,
  protocol,
  endpoint,
  maxContextTokens,
  configured,      // có nằm trong options.models / profiles không
  source,          // nguồn khám phá (nếu có)
}
```

### `ping(opts?)`

Probe model đầu tiên của chain; các call `ping()` đồng thời trên cùng model/endpoint được gộp làm một.

```js
const ping = await port.ping();
console.log(ping.ok); // true
```

Có thể truyền override giống `decide()`:

```js
await port.ping({ model: 'opencode/jev-1.16' });
```

### `health()`

Trả snapshot trạng thái hiện tại, không chứa key/token:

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

Giải phóng cache/cooldown và dừng event subscription:

```js
await port.dispose();
```

Nếu module được load qua plugin, `dispose()` của plugin sẽ tự gọi bước này.

## Xử lý lỗi và fallback

Mọi lỗi ném ra là `DecisionError`:

```js
import { DecisionError } from './src/modules/decision/index.js';

try {
  await port.predicate({ state: '...', instructions: '...' });
} catch (err) {
  if (err instanceof DecisionError) {
    console.log(err.kind);       // 'quota' | 'rate_limit' | ...
    console.log(err.status);     // HTTP status nếu có
    console.log(err.retryable);  // boolean
    console.log(err.attempts);   // các lần thử, secret đã redact
    console.log(err.providerID);
    console.log(err.model);
  }
}
```

- **Tự fallback sang model kế tiếp:** hết quota (`402`, quota `429`), rate-limit (`429`), context overflow (`413`, `400` context length, hoặc vượt `maxContextTokens`), timeout (`408`, `425`), lỗi mạng, `5xx` / upstream outage (`422`).
- **Không fallback (fail-closed):** `401` (chỉ refresh credential CLI/integration thêm 1 lần rồi thử lại), `403`, unknown model (`400`), refusal, response sai cấu trúc, request không hợp lệ, caller abort.
- **Cooldown:** đặt cho `quota`, `rate_limit`, `timeout`, `outage`, `network`; **không** đặt cooldown cho `context_overflow`.
- `err.message`, `err.detail`, `err.attempts` và `JSON.stringify(err)` đều đã redact secret.

## Phụ thuộc Experimental API (`ctx.experimental.generate.decisions`)

> **Cảnh báo:** đây là API experimental của OpenCode. Nếu OpenCode đổi tên, đổi shape
> request/response hoặc đổi hành vi, OpenCode API path có thể hỏng. Module chỉ dùng đúng một
> API experimental này; các phần còn lại dùng `ctx.provider`, `ctx.model`,
> `ctx.integration`, `ctx.storage`, `ctx.event` (không nằm dưới `ctx.experimental`).
>
> Đã kiểm chứng với `@opencode/plugin@2.6.6`: `ctx.experimental.generate.decisions` được
> expose (bản `2.1.4` trước đó không có). Client trả về `GenerateDecisionResult` đã unwrap
> (không còn wrapper `{ data }`).

### Các vị trí sử dụng

| Vị trí | File / hàm | Vai trò |
| --- | --- | --- |
| Feature-detect `typeof ctx?.experimental?.generate?.decisions === 'function'` | `src/modules/decision/transports/opencode.js` — `createOpencodeTransport()` | Chạy một lần khi tạo port; set `opencodeAvailable` |
| Gọi `ctx.experimental.generate.decisions(request)` | `src/modules/decision/transports/opencode.js` — `createOpencodeTransport().execute()` | Gửi request tới OpenCode Decision API |

Điều kiện gọi OpenCode API nằm ở `runtime/executor.js` (`decide()`) và `runtime/facade.js` (`ping()`):

```js
options.preferOpencodeApi
  && opencodeTransport.isAvailable()
  && target.allowOpencodeApi
```

`opencode/*` và `opencode-go/*` chỉ có transport này; nếu OpenCode API không khả dụng cho
các model đó, call fail-closed với `DecisionError(kind: 'invalid_request')`. Với provider có
direct adapter (`openai`, `google`, custom), khi OpenCode transport bị demote do shape fault,
call hiện tại tự fall through sang direct adapter.

### Contract module gửi/nhận

Request gửi lên OpenCode API:

```js
{
  model: { providerID, id },
  // state dạng string:
  input: [{ type: 'text', text: state }],
  // hoặc state dạng object/array:
  // input: [{ type: 'json', value: state }],
  questions: [
    { type: 'predicate', name, instructions, criteria? },
    { type: 'choice', name, instructions, choices: [{ value, description }] },
    { type: 'score', name, instructions, levels: [{ label }] },
  ],
}
```

Response thực tế từ `@opencode/plugin@2.6.6` (`GenerateDecisionResult`):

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

Module tự chuyển `choice.probabilities` / `score.probabilities` dạng array về map keyed
value để validate 1-1 với `criteria`; vẫn chấp nhận shape cũ (`probabilities` dạng object
map hoặc `noul`, `usage`) để không gãy dữ liệu cũ. `answers` phải là array, đủ đúng 1-1
theo `name` của từng `questions`, kèm field hợp lệ. `tokens` được chuẩn hoá thành
`{ inputTokens, outputTokens, totalTokens }`.

### Khi OpenCode đổi Experimental API

- **Thiếu / bị rename / không còn là function:** `opencodeAvailable = false`; `health().opencodeApiStatus === 'unavailable'`; module không gọi OpenCode API. Provider direct (`openai`, `google`, custom) vẫn chạy bằng Direct HTTP adapter; model `opencode/*` / `opencode-go/*` fail-closed vì không còn direct transport. Không crash lúc khởi động.
- **Shape request/response lệch, thiếu field, answers thừa/thiếu, sai type, sai probability/choice/score:** ném `OpencodeDecisionApiShapeError` → OpenCode transport bị **demote vĩnh viễn cho instance port đó** (`opencodeTransport.demote()`), call hiện tại **fall through sang Direct adapter ngay trong cùng request** nếu provider có direct adapter, các call sau bỏ qua OpenCode API; `health().opencodeApiStatus === 'demoted'`.
- **Refusal (`answer.type === 'error'`):** ném `DecisionError` kind `refusal`, **không** demote OpenCode API và **không** fallback.
- **Lỗi khác (auth, timeout, mạng, quota, 5xx,...):** phân loại như lỗi bình thường, không demote; áp dụng bảng fallback/cooldown.
- **Đổi hành vi nhưng shape vẫn hợp lệ:** module không thể tự phát hiện. Cách né hoàn toàn:

```js
// Tắt OpenCode API cho tất cả provider direct (openai/google/custom)
createDecisionPort({ preferOpencodeApi: false, /* ... */ });

// Hoặc tắt cho một provider cụ thể (openai/google/custom)
createDecisionPort({
  models: ['openai/gpt-6-luna'],
  providers: {
    openai: { allowOpencodeApi: false },
  },
});
```

- Với `opencode/*` / `opencode-go/*`: không có `preferOpencodeApi: false` thay thế được vì
  không còn System One direct transport; chỉ có OpenCode Decision API.
- Test khoá contract OpenCode API nằm ở `test/decision/transports.test.js`
  (`opencodeTransportDemotesOnShapeErrorButFailsClosedOnRefusal`,
  `opencodeTransportAcceptsPlugin266DecisionContract`) và
  `test/decision/decision-port.test.js`
  (`opencodeApiDemotesOnShapeFaultAndFallsThroughToDirectAdapterInSameCall`).
  Nếu OpenCode đổi API, cập nhật `parse`/`translate` trong `transports/opencode.js` và các test này.

## Lifecycle

- Module được wire qua `run(ctx, options)` và expose port bằng `getDecisionPort(ctx)`.
- Khi runtime có `ctx.event.subscribe`, các event `credential.updated`, `credential.switched`, `provider.updated`, `model.updated` sẽ tự xoá cache credential/catalog liên quan.
- Module không gọi `ctx.tool.transform`, không tạo command/hook/server.

## Chạy test / inject môi trường giả

`createDecisionPort(options, deps)` và `run(ctx, options, deps)` nhận `deps` để test hoặc tích hợp:

```js
const port = createDecisionPort(
  { models: ['opencode/jev-1.16'] },
  {
    env: { OPENCODE_API_KEY: 'test-key' },
    ctx,                 // runtime OpenCode nếu có
    clock: () => Date.now(),
    fetchFn: myFetch,            // dùng cho catalog discovery
    transportFetchFn: myFetch,   // dùng cho direct HTTP transports
    execFileFn: myExecFile,      // giả lập `opencode auth export` / `--version`
    readStoreDb: myStoreDb,      // giả lập SQLite credential store
    storage: myStorage,          // snapshot storage cho catalog
  },
);
```

## Verification

```bash
node --check plugins/c4f-plugin/index.js
node --test "plugins/c4f-plugin/test/**/*.test.js"
```
