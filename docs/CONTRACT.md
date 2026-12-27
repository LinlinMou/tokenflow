# TokenFlow internal contract

TokenFlow is a zero-dependency Node.js 24 project. The proxy listens on `127.0.0.1:8787` by default (override with `PROXY_HOST`), the dashboard on `0.0.0.0:8788`, and both are served by one process. SQLite is `node:sqlite`.

## Product rules

- A client calls `http://localhost:8787/https://api.example.com/v1/...`; the proxy forwards to `https://api.example.com/v1/...` and keeps the target query string.
- A target on the proxy's own ports (8787/8788) is rejected with 508 before anything is forwarded or recorded. That covers every numeric spelling (`127.1`, `2130706433`, `0x…` — the URL parser canonicalises them) and, via a DNS lookup, any name that resolves to one of the machine's own addresses (hosts entries, `localtest.me`). Without this, a stacked `http://localhost:8787/…` prefix loops through the proxy once per layer and multiplies the ledger. Upstreams on other loopback ports (local Ollama) stay allowed, and the lookup only runs for self ports so the hot path pays nothing.
- Upstream transient failures are retried only while nothing has been written to the client. The admin-owned status rule list (`retryRules`; default `408,425,429,500-599,!501`) is the whitelist: only a status matched by a rule is retried. A rule's `statuses` spec accepts single codes and inclusive ranges, a leading `!` excludes, and an exclusion-only spec subtracts from the default set. Each rule may override its own retry count, elapsed-duration cap, delay expression (`{n}` = upcoming retry number, 1-based; arithmetic `+ - * / % ^ **` and parentheses), and min/max delay. A rule's duration cap always yields to the global `retryTotalTimeoutMs`; 499 — the client-closed marker, whether recorded by this proxy or returned by the provider — is never retried, even when a rule lists it. Deterministic answers such as 400/401/403/404/422 are forwarded immediately unless explicitly whitelisted. One narrow exception exists in held-stream mode: when a 400/408/422/429 body explicitly identifies a *temporary* multimodal fetch or processing failure (for example `Temporary multimodal download failure: timeout`), the request may be replayed at most twice, independent of an unlimited `retryMaxRetries`; every other 4xx body stays deterministic and is forwarded untouched. Connect, DNS, connect-timeout and TLS failures — which prove the request never reached the upstream — are retried for every method; an interruption after the request was sent (`ECONNRESET`, premature socket close) is retried only for idempotent methods (GET/HEAD/OPTIONS/PUT/DELETE/TRACE). An attempt that has produced no response headers within the per-attempt timeout is retried for every method as well: without that, a slow POST could only fail, and the 60 s attempt budget would be unusable for chat completions. A provider that still completes the discarded generation may bill it twice; raising the per-attempt timeout or disabling retries avoids that. Defaults: 5 retries after the first attempt (at most 6 attempts), a 300 s total budget measured from the first attempt and including every wait, and a 60 s per-attempt timeout covering connect plus response headers only — the streamed body stays under `STREAM_IDLE_TIMEOUT_MS`. With no rule `delayExpr` the default backoff starts at 500 ms and doubles up to an 8 s cap with ±25% jitter; an expression result is clamped by that rule's min/max delay instead. A valid `Retry-After` (seconds or HTTP date) always wins, capped at 30 s and at the remaining budget. Only replayable buffered bodies are retried (a streaming upload above `MAX_BODY_BYTES` is sent once); a client disconnect stops retrying, and a request is never retried after response headers were written. When attempts or budget run out, the last upstream error response is forwarded as-is; if every attempt was a network failure the proxy answers 502 (504 on timeout) with “已重试 N 次” in the message. A stored `-1` (or any negative) for `retryMaxRetries`, `retryTotalTimeoutMs` or `retryAttemptTimeoutMs` means "no limit" for that dimension; when both timeouts are unlimited the whole-request `PROXY_TIMEOUT_MS` is not armed either, so only a client disconnect (499) or a stream failure ends the request. `PROXY_TIMEOUT_MS` otherwise still bounds the whole request, streaming included.
- For streaming requests the proxy can hold the connection open before the upstream answers. With `holdEnabled` (default true) it sends `200` plus `text/event-stream` headers immediately — so a downstream header/queue timeout (DSH: 15 s) cannot fire — and writes `: tokenflow keep-alive` comment frames every `holdHeartbeatMs` (1000–60000, default 3000) until the upstream's first byte; the heartbeat stops there and the upstream bytes are forwarded unchanged. Requests without a stream hint keep the pass-through behaviour. Errors after the 200 can no longer change the status: the proxy ends the stream with one `data: {"error":{message,type,code,status,request_id}}` event followed by `data: [DONE]`. A non-SSE upstream answer is bridged into one data event so the client still reads valid SSE. The ledger keeps the real upstream status and marks held failures in `usageNote`.
- Token usage is read only from the upstream response. Request/response contents and credentials are never persisted.
- For OpenAI-compatible streaming `/chat/completions` requests that do not already ask for it, the proxy adds `stream_options.include_usage: true` to the JSON body so a usage tail is returned. If the client did not request usage itself, the usage-only SSE event is parsed into the ledger and then removed from the client stream; an explicit `include_usage: true` is passed through untouched. This can be disabled from the local admin page.
- `GET /` on 8787 (with no target header) serves the local admin page; `/__tokenflow/admin/config` is its GET/PUT JSON surface. Both require a loopback peer, a loopback `Host`, and same-origin browser metadata, and deliberately have no password. The admin page can override `User-Agent` and arbitrary upstream headers (`host`, `content-length`, `connection`, `transfer-encoding`, `cookie`, `accept-encoding` and `x-tokenflow-*` are blocked). Settings persist in the SQLite `meta` table. The page also owns the upstream retry policy: `retryEnabled` (default true), `retryRules` (the status whitelist; default one rule with statuses `408,425,429,500-599,!501`; optional per-rule `maxRetries`, `maxElapsedMs`, `delayExpr`, `minDelayMs`, `maxDelayMs` inherit the globals when unset), `retryMaxRetries` 0–10 or -1 for unlimited (default 5), `retryTotalTimeoutMs` 5000–3600000 or -1 (default 300000 ms), `retryAttemptTimeoutMs` 5000–600000 or -1 (default 60000 ms); it persists with the rest of the admin config and takes effect on save, and there is deliberately no environment-variable entry for these fields. The held-stream mode is configured the same way: `holdEnabled` (default true) and `holdHeartbeatMs` 1000–60000 (default 3000 ms).
- Detailed rows live for exactly 24 hours. A scheduled prune deletes older detail rows. All-time counters live in `lifetime_stats` as exact decimal strings and are never pruned; `daily_stats` remains the per-day numeric archive.
- The dashboard counts page visits separately from API requests.
- UI language: Simplified Chinese. Theme: follow system by default, with auto/light/dark cycle persisted in localStorage.
- No CDN, web font, image, or npm dependency. Everything must work offline.

## `src/usage.js` contract

```js
export function createUsageAccumulator()
export function extractUsage(value)         // one JSON value -> normalized usage | null
export function mergeUsage(a, b)            // field-wise max merge
export function normalizeUsage(usageObject) // low-level normalizer, returns null if no token fields
export function providerFromHost(hostname, pathname = '')
```

Normalized shape (all integers, all non-negative):

```js
{
  input: 0,        // TOTAL prompt input, including cache read/write portions
  output: 0,
  cacheRead: 0,    // cache-hit input tokens (subset of input when provider reports a prompt total)
  cacheWrite: 0,   // cache creation/write tokens (part of input)
  reasoning: 0,
  total: 0,        // computed input + output
  usageFound: true
}
```

Cache-token accounting rules (how `input` is assembled):

- **Subset style** — `prompt_tokens`-family totals (OpenAI chat, DeepSeek, Gemini)
  already contain cache reads/writes; they are taken as-is and cache fields are
  display metadata only. Additive-vocabulary cache fields reported next to such
  a total are treated as subsets and never added on top (guards the gateway
  format-conversion bug that keeps the full prompt count and also reports
  `cache_read_input_tokens`).
- **Additive style** — `input_tokens`-family bases (Anthropic, Bedrock) exclude
  cache; `cache_read`/`cache_write` components are added onto the base.
- **Reported `total_tokens` wins** — when the additive reading contradicts a
  reported total but the subset reading matches it exactly, the cache values
  were already included in the base and are not added. When the total confirms
  the additive reading (e.g. Bedrock Converse `totalTokens`), cache stays
  additive. Payloads without a total keep their family's default semantics.

Accumulator:

```js
const acc = createUsageAccumulator();
acc.observe(json);                  // merge an OpenAI/Anthropic/Gemini/Cohere/etc. JSON value
acc.observeSSEText('data: {...}');  // parse all data:/event: lines and observe each JSON payload
acc.snapshot();                     // normalized usage (zeros + usageFound:false if none)
acc.hasUsage;                       // boolean
```

Streaming responses are cumulative or partial. The accumulator merges each token field with `max` (Anthropic `message_start` supplies input, `message_delta` supplies the growing output). Do not sum repeated SSE usage blocks.

Provider examples that must be covered by tests:

- OpenAI Chat Completions (`prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`)
- OpenAI Responses (`input_tokens`, `output_tokens`, `input_tokens_details.cached_tokens`, nested in `response.completed.response.usage`)
- Anthropic Messages (including `cache_creation_input_tokens`, `cache_read_input_tokens`; cache tokens are separate from `input_tokens`, so they are added into `input`)
- Gemini / Vertex (`usageMetadata`, `promptTokenCount`, `candidatesTokenCount`, `cachedContentTokenCount`, `thoughtsTokenCount`)
- DeepSeek (`prompt_cache_hit_tokens`, `prompt_cache_miss_tokens`)
- Cohere (`tokens.input_tokens`, `tokens.output_tokens`, `billed_units`)
- Bedrock (`inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheWriteInputTokens`; also the `*TokenCount` invocation-metrics spellings; Converse `totalTokens` confirms the additive reading)
- Ollama (`prompt_eval_count`, `eval_count`)
- llama.cpp/vLLM style (`tokens_evaluated`, `tokens_predicted` / `prompt_n`, `predicted_n`)
- SSE: OpenAI final `usage` chunk, Anthropic message events, Gemini cumulative metadata
- Empty/error bodies and `[DONE]` must not throw.

Cache ratio semantics: `cacheRead / input` when `input > 0`, else 0. Because `input` is total input, OpenAI's cached tokens (a subset) and Anthropic's separate cache tokens both produce a sane ratio.

## HTTP API on 8788

### `GET /api/overview`

```json
{
  "generatedAt": 1760000000000,
  "window": { "hours": 24, "from": 1759913600000, "to": 1760000000000 },
  "summary24h": {
    "requests": 42, "errors": 1, "usageRequests": 39,
    "input": 12000, "output": 3400, "cacheRead": 5000,
    "cacheWrite": 0, "total": 15400, "cacheRatio": 0.4167,
    "images": 12, "audioMs": 84000, "videoMs": 0, "characters": 3200,
    "avgLatency": 812, "p95Latency": 2200
  },
  "totals": {
    "requests": "900", "errors": "4", "usageRequests": "890",
    "input": "1200000", "output": "300000", "cacheRead": "450000",
    "cacheWrite": "0", "reasoning": "0", "total": "1500000", "cacheRatio": 0.375,
    "images": "230", "audioMs": "960000", "videoMs": "0", "characters": "12000"
  },
  "visits": { "last24h": 7, "total": 28 },
  "hourly": [
    { "start": 1759913600000, "requests": 3, "input": 500, "output": 100,
      "cacheRead": 200, "cacheWrite": 0, "total": 600, "errors": 0 }
  ],
  "providers": [
    { "name": "api.openai.com", "requests": 20, "input": 5000, "output": 1200,
      "cacheRead": 3000, "total": 6200, "share": 0.62 }
  ],
  "models": [
    { "name": "gpt-4.1", "provider": "api.openai.com", "requests": 8,
      "input": 1000, "output": 200, "cacheRead": 400, "total": 1200 }
  ],
  "health": { "uptime": 120, "dbBytes": 28672, "retentionHours": 24, "version": "1.7.0" }
}
```

`hourly` always contains 24 buckets, oldest first, aligned to the local clock hour. Supported upstreams include chat/completions, Responses, embeddings, rerank, image generation/editing, speech-to-text, text-to-speech, video generation and any other HTTP API; unknown response shapes are still relayed byte-for-byte and flagged rather than rejected.

**All-time counters are decimal strings.** Every integer under `totals` (`requests`, `errors`, `usageRequests`, `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`, `total`, `images`, `audioMs`, `videoMs`, `characters`) is a base-10 string with no separators, so it remains exact beyond `Number.MAX_SAFE_INTEGER`. Only `totals.cacheRatio` is a Number in 0–1. The 24-hour `summary24h` remains Number-based; do not coerce lifetime strings to Number for storage or exact display. Lifetime updates use base-1e9 schoolbook carry addition.

### `GET /api/requests?limit=20&offset=0&q=&status=all&provider=all&sinceId=0`

```json
{
  "items": [
    {
      "id": 123, "ts": 1760000000000, "provider": "api.openai.com", "model": "gpt-4.1",
      "method": "POST", "host": "api.openai.com", "path": "/v1/chat/completions",
      "status": 200, "stream": true,
      "input": 820, "output": 90, "cacheRead": 700, "cacheWrite": 0,
      "total": 910, "cacheRatio": 0.8537,
      "images": 0, "audioMs": 0, "videoMs": 0, "characters": 0,
      "latencyMs": 950, "ttfbMs": 220, "bytesOut": 4200,
      "usageFound": true, "usageNote": null, "error": null
    }
  ],
  "total": 1, "limit": 20, "offset": 0, "hasMore": false,
  "sinceId": 0, "maxId": 123
}
```

Provider is always the upstream base-URL host (including a non-default port); it is never inferred from the model ID. `limit` is clamped to 1–2000. `status=all|success|error`. `q` searches provider, model, host, and path. Query strings must never be stored or exposed.

`sinceId` narrows the returned rows to `id > sinceId` without changing `total`, which always describes the whole filtered window. `maxId` is the highest id currently stored, so a client can hold it and request only the delta. Because pagination applies to the narrowed set, `hasMore` describes that same narrowed set. This exists so live SSE refreshes stay O(new rows) instead of re-downloading the window.

Row visibility: errors (`status >= 400`) are always listed, as is any success with a non-zero measured result (tokens or media). A successful call that returned nothing measurable is counted in `summary24h` but omitted from the table.

The WebUI loads the full 24h request set (chunked via `offset` when needed) and paginates providers, models, and request rows client-side at 5 items per page. Visible page changes must not issue extra API requests. Subsequent live updates use `sinceId` to append only new rows. When an upstream returns no recognizable usage, the proxy still forwards it and sets `usageNote` to a Chinese explanation; `usageFound` stays false. `usageNote` is not an HTTP error and must not be counted in `errors`; the UI shows it as an amber warning marker beside the status, never styled as a failure.

Media fields are objective measurements, not estimates:

- `images`: returned image objects (OpenAI images/Responses image generations, Gemini inline image parts, binary image responses).
- `audioMs`: returned audio duration in milliseconds (`usage.type = "duration"` or a returned duration field).
- `videoMs`: returned generated-video duration in milliseconds, when a provider reports it.
- `characters`: returned character/billing count for speech endpoints, when present.

Embeddings and rerank use the same token fields (`prompt_tokens`/`total_tokens`/`usage.total_tokens`). Image-generation token usage uses the normal input/output fields. Audio/video requests are proxied even when they only return binary data or no usage.

### Other endpoints

- `POST /api/visit` -> `{ "last24h": 8, "total": 29 }`
- `GET /api/events` -> SSE, event name `update`, data `{ "kind": "usage"|"visit", "at": 1760000000000 }`; heartbeat comments every 25s.
- `GET /api/health` -> `{ "ok": true, "uptime": 120, "version": "1.7.0", "dbBytes": 28672 }`
- `GET /api/config` -> `{ "proxyBase": "http://localhost:8787/", "retentionHours": 24, "version": "1.7.0" }`

### `GET /api/media?limit=200&offset=0`

One read that powers the whole media ledger page (`/media`):

```json
{
  "generatedAt": 1760000000000,
  "window": { "hours": 24, "from": 1759913600000, "to": 1760000000000 },
  "summary24h": {
    "requests": 42, "mediaRequests": 6,
    "images": 12, "audioMs": 84000, "videoMs": 0, "characters": 3200,
    "input": 9000, "output": 1200
  },
  "totals": {
    "images": "230", "audioMs": "960000", "videoMs": "0", "characters": "12000"
  },
  "hourly": [
    { "start": 1759913600000, "requests": 3, "mediaRequests": 2,
      "images": 4, "audioMs": 31000, "videoMs": 0, "characters": 800 }
  ],
  "providers": [
    { "name": "api.openai.com", "requests": 20, "mediaRequests": 6,
      "images": 12, "audioMs": 84000, "videoMs": 0, "characters": 3200 }
  ],
  "daily": [
    { "day": "2026-01-05", "requests": "42", "errors": "1",
      "images": "12", "audioMs": "84000", "videoMs": "0", "characters": "3200" }
  ],
  "records": { "items": [ /* same row shape as /api/requests */ ], "total": 6, "limit": 200, "offset": 0, "hasMore": false }
}
```

- `mediaRequests` counts rows with a measurable media output (`image_count/audio_ms/video_ms/characters > 0`); token-only calls never enter the media aggregates. `summary24h` deliberately carries no error counter: `usage_records` errors span every proxied call (LLM chat included) and would mislead on a media page — error rates live in `/api/overview` and `/api/requests`.
- `providers` is ordered by media activity and only includes providers with media rows.
- `daily` is the last 30 days from `daily_stats`, newest first; its integers are decimal strings. This is the permanent per-day media book.
- `records` lists the 24-hour media rows (same shape as `/api/requests`, newest first). `limit` clamps to 1–2000.

All API responses are JSON with `cache-control: no-store`. The dashboard shell is static from `public/`.

## Chat page endpoints (dashboard, 8788)

The `/chat` page is a pure browser client: model calls go directly from the tab to the user's BaseURL, never through TokenFlow, and are therefore **not metered**. A previously loaded page keeps working even when the 8787/8788 services are unreachable. The only optional server surfaces are the cloud-sync endpoints below (explicit upload/load only). Everything else (settings, conversations, cloud-identifier history) lives in the browser's localStorage (`tfchat.settings.v1`, `tfchat.chats.v1`, `tfchat.uploads.v1`).

- `POST /api/chat/sync` — `{ data: string, ttlMinutes: number }` → `{ id, expiresAt, ttlMinutes }`. `data` is the serialized conversation (≤ `CHAT_MAX_BYTES`, 413 above it). `ttlMinutes` is clamped into **10–10080** (10 min – 7 days). The 16-hex `id` doubles as the read capability.
- `GET /api/chat/sync/:id` → `{ id, data, createdAt, expiresAt }`; expired and unknown ids are both `404 { error: "not_found" }` (indistinguishable on purpose).
- `PUT /api/chat/sync/:id` — same body as POST; rewrites content and retention in one call (identifier reuse by the chat page's "update" mode). Keeps the original `createdAt`; an expired or unknown id stays `404` and cannot be revived.
- `POST|GET /api/chat/relay?u=<absolute http(s) URL>` — **legacy compatibility endpoint; `chat.js` no longer calls it.** It forwards to the LOCAL proxy (`http://127.0.0.1:<proxyPort>/` + `u`, or `PROXY_PUBLIC_URL` when set), which records the turn in the ledger. Guards: `sec-fetch-site: cross-site` → 403; per-client budget `CHAT_RELAY_PER_MIN` (default 60/min); request body capped by `RELAY_MAX_BYTES`; only credential/protocol headers are forwarded (`authorization`, `x-api-key`, `x-goog-api-key`, `anthropic-version`, `content-type`, `accept`). Status, `content-type` and the (SSE) body stream straight through; the local proxy being down surfaces as `502 { error: "relay_unreachable" }`.
- `chat_records` rows are pruned on the 5-minute retention cycle (expired first, then oldest beyond `CHAT_ROW_CAP`). `chat_records` is the ONLY table that ever stores prompt/completion content, and only because the user explicitly uploaded it.

Anti-abuse hardening (chat surface): sync writes (POST/PUT) are denied for `sec-fetch-site: cross-site` and budgeted by a dedicated `CHAT_SYNC_PER_MIN` bucket (default 20/min); the legacy relay carries a global concurrency ceiling `CHAT_RELAY_MAX_CONCURRENT` (default 8) on top of its per-client limiter, returning `503 { error: "relay_busy" }` when full.

Client-side usage accounting (in `chat.js`, mirrored on the server's `usage.js` semantics): streaming usage blocks are extracted per protocol — OpenAI (`usage`, enabled by `stream_options.include_usage`), Anthropic (`message_start`/`message_delta`), Gemini (`usageMetadata`) — normalized to `{ input (total incl. cache), output, cacheRead, cacheWrite, total: input + output }` and merged field-wise with `max` across chunks. Regenerated-away replies stay in the conversation as `hidden` messages so the per-conversation totals include their consumption.

The chat page replicates the chat.deepseek.com experience (UI strings verified against the live product bundle): sidebar with history search, timeline grouping (今天/昨天/7 天内/30 天内/更早), inline rename and two-step delete; a DeepThink-style collapsible reasoning section ("深度思考中…" shimmer while streaming, "已深度思考（用时 X 秒）" once the answer starts, click to expand); per-message action rows (复制 / 重新生成 / 继续生成 / 更加简洁 / 更加详细 / 👍 / 👎 / usage chip); inline edit of sent user messages that re-branches the conversation; zero-dependency markdown with fenced code blocks and 复制/复制成功; a circular send button that morphs into 停止生成 while streaming; and message-entrance / modal / shimmer animations, all guarded by `prefers-reduced-motion`. Account features (登录/账号) are intentionally out of scope; 附件上传 and TTS 朗读 are placeholders documented as such.

## Front-end ownership

Front-end files are exactly:

- `public/index.html`
- `public/api.html` — the `/api` reference page; styled by the same `styles.css`, with no private style block and none of the dashboard JS
- `public/media.html` — the media ledger page (`/media`); same shared stylesheet and masthead, driven by its own `public/media.js`
- `public/media.js` — self-contained page script for the media ledger (metrics, hourly media chart, provider breakdown, daily book, media records); reads `GET /api/media` and the shared `/api/health`, `/api/visit`, `/api/events`
- `public/chat.html` — the API chat page (`/chat`); shared stylesheet, own theme bootstrap (same `tokenflow-theme` key), no dashboard JS
- `public/chat.js` — self-contained chat script: protocol adapters (OpenAI/Anthropic/Gemini), model list with context/multimodal annotations, SSE streaming with per-message usage extraction, localStorage conversations/settings, cloud upload (POST/PUT `/api/chat/sync`) with identifier history, and direct browser→provider calls (CORS required; Anthropic sends its explicit direct-browser header)
- `public/styles.css`
- `public/app.js`

No build step, no inline event handlers, no external resources. The screenshot will be judged as a real product, not a wireframe.

Design direction: an "editorial data atelier" — warm paper in light mode, near-black ink in dark mode, one acid accent, confident oversized tabular numerals, subtle grain, bento-grid composition, and a custom SVG chart. Keep it calm and legible, not a neon cyberpunk cliché. Responsive down to 360 px. Respect `prefers-reduced-motion`.

Front-end addendum (media + unsupported usage):

- Show a compact media strip only when `summary24h.images`, `audioMs`, `videoMs`, or `characters` is non-zero: 图片产出, 音频时长, 视频时长, 字符数. Format durations as `mm:ss` (or `1h 02m`). Keep it secondary to tokens and graceful when all zero. The strip itself carries no link; the dashboard's single entry into the ledger is a persistent mid-page jump card (`.media-jump`, between the provider/model grids and the request log) — deliberately not in the masthead, and the whole card is the link (circular arrow affordance, no underlined text).
- In the request table, `usageNote` is a quiet amber warning with a tooltip, never styled like an HTTP 4xx/5xx failure. `status` remains the source of truth for success/error.
- Deliberately absent chrome: the masthead retention note, a proxy-address display/copy bar, and a footer line about `usageNote`. All three were removed on request and must not be reintroduced — `test/ui-contract.test.js` asserts their absence. The proxy address stays available via `GET /api/config` for API consumers only; the panel never renders it.
- Refresh motion (number rolls, chart wave-in left-to-right, sparkline roll-in draw) is WAAPI/rAF only — no dependencies and no CSS keyframe additions beyond geometry hooks. Previous values live in logical-slot maps, not DOM nodes, because the grids are rebuilt per refresh; counter strings beyond Number precision render their exact text on the final frame. The chart's wave-in and the sparkline's roll-in (the curve draws itself left-to-right via stroke-dashoffset) play exactly once per site entry (`state.chart.lastHeights` / `state.spark.drawn`); later refreshes morph in place. Every animated path checks `prefers-reduced-motion` first and otherwise renders the final state immediately, and entrance effects wait until their element is scrolled into view (`whenSeen`).
- `GET /api` and `GET /api/` serve the reference page (`public/api.html`); only `/api/<name>` is JSON. The page reuses the dashboard's masthead, panel shells and footer, documents every endpoint with method, params, response shape and a curl example, and fills example URLs from `location.origin` so they stay correct on a non-default port or a LAN address. Its footer is a bare copyright line, like the 404 page's — no brand block, no version/retention/database/uptime stats, and no requests of its own.
- The media ledger page (`public/media.html` + `public/media.js`) follows the api.html shell rules: shared `styles.css`, no private style block, no inline handlers, no external resources, the same theme key. It reuses the dashboard's panel/table/pagination/tooltip components, keeps a full footer with health stats, and its mobile layouts are new `grid-template-areas` scoped to `.media-table` / `.ledger-table` rather than forks of the dashboard's.
- Cross-page navigation uses the shared `.page-jump` card component, never masthead buttons or underlined text links: the dashboard carries a mid-page card into `/media` and an end-of-page card into `/chat/`, and the media page carries an end-of-page card (`.page-jump-overview`, steel-blue accent) back to `/`. The whole card is the link with a circular arrow affordance. **The masthead must never grow new page-entry links** — on mobile widths the action row wraps to two lines (this bit us once with a chat link); a new page gets a jump card, and `test/ui-contract.test.js` asserts the masthead stays free of `/media` and `/chat` hrefs.

## Performance constraints

These are load-bearing; regressions here are bugs, not style preferences.

- **SQLite statements are prepared once.** `Store#prepare(sql)` memoises `StatementSync` objects in a bounded LRU (64 entries) and `buildStatements()` compiles every fixed query at startup. Do not call `db.prepare` inside a request path — the dashboard polls `overview` and `requests` every few seconds per open tab.
- **The proxy must not re-walk parsed JSON per stream chunk.** The response parser looks for `model` only until it finds one; `usage.js` walks each JSON value exactly once (the Cohere `billed_units` exclusion is decided during descent, not in a preparatory pass).
- **Line buffering is cursor-based.** `parseLines` scans with a forward index and slices the remainder once per feed; slicing the front per line makes long streams quadratic.
- **A stream can never hang silently.** An idle watchdog aborts a streamed response after `STREAM_IDLE_TIMEOUT_MS` (default 5 min) without a byte handed to the client — covering both a silent upstream and a consumer that stops reading without disconnecting (the latter used to park the loop inside `waitForDrain` forever, since the request timeout aborts only the fetch, not the drain wait). Aborted streams are recorded with an error; activity is measured in bytes actually written to the client.

- **Live refresh is incremental.** SSE `usage` events fetch `sinceId=maxId` rather than the whole 24-hour window.
- **24-hour windows use Numbers; lifetime totals stay decimal strings.** Never coerce `totals.*` to Number for storage or exact display.
