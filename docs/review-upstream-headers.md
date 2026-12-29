# Review: Upstream Request & Response Header Handling

Date: 2026-12-29
Scope: `src/index.ts`, `src/server.ts`, `src/handlers/*`, `src/utils/routing.ts`, `src/utils/auth-headers.ts`, `src/utils/errors.ts`, `src/utils/request-transform.ts`

Analysis of which HTTP headers are **removed**, **preserved**, **modified**, or **synthesized** across passthrough and protocol-converting paths, in both directions (upstream response → client, and client request → upstream).

---

## Summary of Key Findings

1. **Inconsistent "native passthrough" response headers**: Only 3 passthrough paths preserve upstream response headers (`/v1/messages` native, `/v1/chat/completions` native, and `/passthrough/*`). Four other same-protocol passthrough paths (`/v1/responses` native, `/v1/interactions` native, `:generateContent`/`:streamGenerateContent`/`:countTokens` native, and `/v1/embeddings`) **drop 100% of upstream response headers** and construct a minimal 2–4 header map.
2. **All protocol-converting 2xx responses drop all upstream response headers** (rate-limit headers are read internally via `recordUpstreamRateLimit()` before being discarded).
3. **4xx/5xx error responses drop all upstream headers except a 4-item allowlist** (`content-type`, `retry-after`, `x-should-retry`, `anthropic-ratelimit-*`), and normalize/synthesize `retry-after` and `x-should-retry` on `429`/`503`.
4. **Central egress mutations**:
   - `content-encoding` and `content-length` are always stripped (undici auto-decompresses upstream bodies).
   - `X-Accel-Buffering: no` is injected centrally on all `text/event-stream` responses unless already set (`src/index.ts:3373-3382`), and `src/server.ts:197` flushes SSE headers immediately (`res.flushHeaders()`).
   - `Access-Control-*` CORS headers are overwritten on every normal route, **except `/passthrough/*`**, which bypasses `applyCorsHeaders`.
5. **Outbound request headers are allowlist-only everywhere** (including `/passthrough/*`): arbitrary client headers (`User-Agent`, `Accept`, `Accept-Encoding`, `Cookie`, `Origin`, `x-stainless-*`, `openai-organization`, `openai-project`, `x-request-id`, etc.) are never forwarded upstream.

---

## 1. Upstream Response Headers (Upstream → Proxy → Client)

### 1.1 Central Response Post-Processing

Applied after handlers return:

| Stage | Location | Removed | Added / Modified | Scope |
|---|---|---|---|---|
| `sanitizeUpstreamResponseHeaders` | `src/utils/routing.ts:615-620` | `content-encoding`, `content-length` | — | Used by header-preserving handlers, `applyCorsHeaders`, `restorePrivacyResponse`, and `request-transform.ts` |
| `response_egress` hook | `src/index.ts:3096-3102` | Configured `headers.remove` | Configured `headers.set` | Routes with `[transforms.*]` (skipped on `/passthrough/*`) |
| `applyCorsHeaders` | `src/index.ts:323-354` | `content-encoding`, `content-length` | Overwrites `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers`, `Access-Control-Max-Age` | All normal routes (**bypassed** by `/passthrough/*`) |
| SSE no-buffering guard | `src/index.ts:3373-3382` | — | Sets `X-Accel-Buffering: no` when `content-type` includes `text/event-stream` and `x-accel-buffering` is absent | **All** routes (normal, composite, ladder, fusion, `/passthrough/*`; Workers + Node) |
| `nodeResponseHeaders` | `src/server.ts:28-33` | `content-encoding`, `content-length` | — | Node HTTP server adapter (`res.writeHead`) |
| Immediate SSE header flush | `src/server.ts:193-197` | — | Calls `res.flushHeaders()` before piping body | Node HTTP server adapter on `text/event-stream` |

Why `content-encoding` and `content-length` are stripped: Node's `fetch` (undici) transparently decompresses `gzip`/`deflate`/`br` response bodies while keeping the original headers on the `Response`. Re-emitting them causes downstream clients to fail decompression (`Z_DATA_ERROR`) or truncate bodies.

---

### 1.2 2xx Passthrough Routes

#### Preserves upstream response headers (3 paths)

| Route | Location | Removed | Modified / Added (beyond central stages) |
|---|---|---|---|
| `/v1/messages` (`anthropic-messages`) | `src/handlers/claude.ts:225-230, 270-278` | `content-encoding`, `content-length` | None at handler level; upstream `x-request-id`, `anthropic-ratelimit-*`, `request-id`, etc. pass through |
| `/v1/chat/completions` (`openai-completions`) | `src/handlers/chat-completions.ts:777-796` | `content-encoding`, `content-length` (at central stages) | **`x-request-id` overwritten** with proxy's `requestId` (`:778`); other upstream headers (`x-ratelimit-*`, `openai-*`, etc.) pass through |
| `/passthrough/*` | `src/handlers/passthrough.ts:368, 438-454` | `content-encoding`, `content-length` | Preserves upstream headers verbatim (including upstream `x-request-id` and any CORS headers); skips `applyCorsHeaders` and `response_egress` |

#### Drops all upstream response headers despite being same-protocol passthrough (4 paths)

| Route | Location | What is dropped | What is emitted instead |
|---|---|---|---|
| `/v1/responses` (`openai-responses`) — SSE & JSON | `src/handlers/responses.ts:2232-2253, 2295` | **All upstream headers** (`x-ratelimit-*`, `openai-*`, `x-request-id`, `set-cookie`, `cf-ray`, custom headers) | SSE: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `x-request-id`<br>JSON: `Content-Type: application/json`, `x-request-id` |
| `/v1/responses/input_tokens` & `/v1/responses/compact` | `src/handlers/responses.ts:2008, 2152` | **All upstream headers** | `Content-Type: application/json`, `x-request-id` |
| `/v1/interactions` (`gemini-interactions`) — SSE & JSON | `src/handlers/gemini.ts:370-377, 902` | **All upstream headers** | SSE: 4-header SSE map<br>JSON: `Content-Type: application/json`, `x-request-id` |
| `:generateContent` / `:streamGenerateContent` / `:countTokens` (`gemini-generatecontent`) | `src/handlers/gemini.ts:1006-1013, 902, 428` | **All upstream headers** | SSE: 4-header SSE map<br>JSON: `Content-Type: application/json`, `x-request-id` |
| `/v1/embeddings` (`openai-completions`) | `src/handlers/embeddings.ts:171-177` | **All upstream headers** | `Content-Type: application/json`, `x-request-id` |

---

### 1.3 2xx Converting Routes (Cross-Protocol)

**Every converting path drops 100% of upstream response headers** and constructs a fresh minimal header map:

| Handler | Locations (SSE / JSON) | Emitted headers (before central CORS & `X-Accel-Buffering`) |
|---|---|---|
| `/v1/messages` ← `openai-completions`, `openai-responses` | `src/handlers/messages.ts:349, 642, 880, 924-931, 1247-1254` | SSE: `Content-Type`, `Cache-Control: no-cache`, `Connection: keep-alive`, `x-request-id`<br>JSON: `Content-Type: application/json`, `x-request-id` |
| `/v1/chat/completions` ← `anthropic-messages`, `openai-responses`, `gemini-*` | `src/handlers/chat-completions.ts:317, 333, 460, 701, 717, 946-952` | Same 4-header SSE / 2-header JSON |
| `/v1/responses` ← `openai-completions`, `anthropic-messages`, `gemini-generatecontent` | `src/handlers/responses.ts:689-696, 793, 868, 942, 1022-1026, 1257, 1847-1854` | Same 4-header SSE / 2-header JSON |
| Gemini / OpenAI cross-mode | `src/handlers/openai.ts:163, 170, 177, 354, 377, 384, 445, 508, 573, 632, 696, 759, 822, 883, 1256-1262, 1296-1317` | Same, except **`openai.ts:1256-1260` omits `x-request-id`** on SSE |
| Cross-mode stream router | `src/handlers/cross-mode-stream.ts:487-494` | Same 4-header SSE |
| Gemini Interactions converters | `src/handlers/gemini.ts:105-121, 241-254` | Same 4-header SSE / 2-header JSON |
| Token counting / Ollama embeddings | `src/handlers/token-counting.ts:137, 187, 267`, `src/handlers/embeddings.ts:171-177` | `Content-Type: application/json`, `x-request-id` |

Note: Before upstream headers are discarded, handlers still call `recordUpstreamRateLimit(...)` so Anthropic/provider quota headers continue updating internal stats and TUI/dashboard readouts.

---

### 1.4 4xx / 5xx Upstream Error Responses

All upstream error responses pass through `captureUpstreamErrorHeaders` → `errorResponseHeaders` → `applyRetryHeaders` (`src/utils/errors.ts:96-180`):

| Header | Behavior |
|---|---|
| `anthropic-ratelimit-*` | **Preserved** verbatim |
| `x-accel-*` | **Preserved** verbatim (`src/utils/errors.ts:100`) |
| `content-type` | **Preserved** only on raw `/passthrough/*` JSON error responses (`createRawUpstreamErrorResponse`, `:173-178`); forced to `application/json` on all other routes |
| `retry-after` | **Modified**: parsed and normalized to integer delta-seconds (`normalizeRetryAfterSeconds`, `:107-113`, converting HTTP-dates and floats). On `429` / `503`, **synthesized as `30`** if absent |
| `x-should-retry` | **Preserved**; on `429` / `503`, **synthesized as `true`** if absent |
| `x-request-id` | **Set / overwritten** with proxy's `requestId` |
| Everything else (`x-ratelimit-*`, `openai-*`, `cf-ray`, `server`, `www-authenticate`, etc.) | **Dropped** |

---

### 1.5 Focus: Which Routes Dropped `X-Accel-Buffering: no`

Before the central SSE guard was added at `src/index.ts:3373-3382`, **every SSE route except 3** dropped an upstream's `x-accel-buffering: no` header (by constructing a fresh 4-header object instead of copying `upstreamResponse.headers`):

- **Dropped at the handler level**:
  - **3 "native passthrough" SSE routes**:
    - `/v1/responses` (`openai-responses`) — `src/handlers/responses.ts:2232-2244`
    - `/v1/interactions` (`gemini-interactions`) — `src/handlers/gemini.ts:370-377`
    - `:streamGenerateContent` (`gemini-generatecontent`) — `src/handlers/gemini.ts:1006-1013`
  - **All converting SSE routes**:
    - `/v1/messages` ← `openai-completions` / `openai-responses` (`src/handlers/messages.ts:924-931, 1247-1254`)
    - `/v1/chat/completions` ← `anthropic-messages` / `openai-responses` / `gemini-*` (`src/handlers/chat-completions.ts:317, 460, 701, 946-952`)
    - `/v1/responses` ← `openai-completions` / `gemini-generatecontent` / `anthropic-messages` (`src/handlers/responses.ts:689-696, 1022-1026, 1847-1854`)
    - Gemini / OpenAI cross-mode (`src/handlers/openai.ts:508, 632, 759, 883, 1256`; `src/handlers/cross-mode-stream.ts:487-494`; `src/handlers/gemini.ts:105, 241`)
- **Preserved (only when the upstream itself sent it)**:
  - `/v1/messages` native (`anthropic-messages`) — `src/handlers/claude.ts:225-230`
  - `/v1/chat/completions` native (`openai-completions`) — `src/handlers/chat-completions.ts:777-791`
  - `/passthrough/*` — `src/handlers/passthrough.ts:368`
- **Current behavior (after central fix)**: `src/index.ts:3373-3382` sets `X-Accel-Buffering: no` on every `text/event-stream` response unless `x-accel-buffering` is already explicitly set, and `src/server.ts:197` flushes headers immediately (`res.flushHeaders()`), so **no SSE route drops it anymore**.

---

### 1.6 Focus: Headers Dropped from an `openai-completions` Upstream

What is dropped from an `upstream_mode = "openai-completions"` response depends on the client endpoint:

| Client endpoint | Status | Dropped upstream headers | Overwritten / synthesized |
|---|---|---|---|
| `/v1/messages`, `/v1/responses` (+ `/input_tokens`, `/compact`), `/v1/interactions`, `:generateContent`/`:streamGenerateContent`, `/v1/embeddings`, `/v1/messages/count_tokens` (`messages.ts:878-887, 924-936`, `responses.ts:1255, 1847, 1931, 2086`, `openai.ts:1256-1263, 1295-1317`, `embeddings.ts:171-178`, `token-counting.ts:267-276`) | **2xx** | All upstream headers **except `x-accel-*`** (now preserved via `pickUpstreamAccelHeaders`): drops `x-ratelimit-*`, `openai-*`, upstream `x-request-id`, `cache-control`, `etag`, `vary`, `set-cookie`, `cf-ray`, `server`, `date`, custom provider headers | Replaced with minimal `Content-Type` + proxy `x-request-id` (omitted on `openai.ts:1256`), plus `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no` on SSE (unless upstream set `x-accel-buffering`), and `Access-Control-*` |
| `/v1/chat/completions` native (`chat-completions.ts:777-796`) | **2xx** | `content-encoding`, `content-length` *(all other headers — `x-ratelimit-*`, `openai-*`, `x-accel-*`, etc. — are preserved)* | `x-request-id` (proxy `requestId`); `access-control-allow-origin`, `access-control-allow-methods`, `access-control-allow-headers`, `access-control-max-age` |
| `/passthrough/v1/chat/completions` (`passthrough.ts:368, 438-454`) | **2xx** | `content-encoding`, `content-length` *(everything else, including upstream `x-request-id`, `x-accel-*`, and CORS, is preserved)* | `X-Accel-Buffering: no` added on SSE only if absent |
| Any endpoint (`errors.ts:96-180`) | **4xx / 5xx** | **All** upstream error headers except `retry-after`, `x-should-retry`, `anthropic-ratelimit-*`, `x-accel-*`, and `content-type` (raw on `/passthrough/*` only) — notably drops OpenAI's `x-ratelimit-*`, `openai-*`, upstream `x-request-id`, `cf-ray`, `www-authenticate` | `retry-after` normalized to integer seconds (default `30` on `429`/`503`), `x-should-retry` (default `true` on `429`/`503`), proxy `x-request-id` |

---

## 2. Upstream Request Headers (Client → Proxy → Upstream)

Every handler (both passthrough and converting) constructs upstream `fetch()` headers from a **strict allowlist** rather than cloning `request.headers`.

### 2.1 Dropped Client Headers (Never Forwarded Upstream)

Even on `/passthrough/*` and native pass-through routes, the proxy **does not** forward:
- `User-Agent`, `Accept`, `Accept-Encoding`, `Accept-Language`, `Cookie`, `Origin`, `Referer`, `Host`
- `x-stainless-*`, `openai-organization`, `openai-project`, `openai-beta`, `x-request-id`, `idempotency-key`
- Any arbitrary/custom `X-*` client header other than `x-claude-code-*`

### 2.2 Forwarded, Modified, or Synthesized Upstream Request Headers

| Header | Behavior | Location |
|---|---|---|
| `Content-Type` | Always **set** to `application/json` | All handlers |
| Auth credentials (`Authorization`, `x-api-key`, `x-goog-api-key`, `api-key`) | **Rewritten / replaced**: formatted for the target `upstream_mode` (`Authorization: Bearer …` for OpenAI, `x-api-key` for `anthropic-messages`, `x-goog-api-key` for Gemini, `api-key` for Azure OpenAI via `normalizeOpenAIAuthHeaders`). Replaced by config or auth-ladder `api_key` when configured; original auth header names are deleted so dual credentials are never sent | `src/utils/routing.ts:298-470, 526-551`, `src/utils/auth-headers.ts:46-70`, `src/handlers/passthrough.ts:238-245` |
| `anthropic-beta` | **Forwarded** on `anthropic-messages` paths (verbatim in `extractAuthHeaders`, mode-gated in `transformAuthHeadersForUpstream`). **Modified** (comma-appended) with `structured-outputs-2025-11-13` or `mcp-client-2025-04-04` on converted Claude requests when the body carries structured outputs or `mcp_servers` | `src/utils/routing.ts:328-331, 445-450`, `src/utils/auth-headers.ts:75-95` |
| `anthropic-version` | **Forwarded** verbatim when sent by client | `src/utils/routing.ts:334-337, 455-458` |
| `anthropic-workspace-id` | **Forwarded** verbatim when sent by client | `src/utils/routing.ts:340-343, 460-463` |
| `x-claude-code-*` | **Forwarded** verbatim (all matching headers) | `src/utils/routing.ts:347-351, 466-470` |
| `x-forwarded-for` | **Synthesized / rewritten** to a single resolved client IP (`cf-connecting-ip` → first entry of `x-forwarded-for` → `x-real-ip`); any multi-hop chain is collapsed to the first IP | `src/utils/routing.ts:557-580` |
| `Content-Length` | **Set** to exact measured byte length when streaming a raw spool or ref-expanded body (`duplex: 'half'`) | `src/handlers/passthrough.ts:253`, `src/handlers/claude.ts:168`, `src/handlers/chat-completions.ts:745` |
| `before_conversion` / `before_upstream` hooks | Configured `headers.set` / `headers.remove` applied before `fetch()` (not run on `/passthrough/*`) | `src/utils/request-transform.ts` |

---

## 3. Notable Inconsistencies Worth Considering

These are behavioral differences surfaced by this review (no code changes made here):

1. **Native passthrough header parity**: `/v1/responses`, `/v1/interactions`, `:generateContent`/`:streamGenerateContent`, and `/v1/embeddings` claim native passthrough but discard upstream headers (dropping `x-ratelimit-*`, `openai-*`, etc.), whereas `/v1/messages` (native), `/v1/chat/completions` (native), and `/passthrough/*` preserve them via `sanitizeUpstreamResponseHeaders()`.
2. **`x-request-id` inconsistency across preserved passthroughs**: `/v1/chat/completions` native overwrites upstream `x-request-id` with the proxy's `requestId`, whereas `/v1/messages` native and `/passthrough/*` leave the upstream's `x-request-id` intact (and `src/handlers/openai.ts:1256` omits `x-request-id` on SSE altogether).
3. **`/passthrough/*` request header forwarding**: Because `/passthrough/*` uses `extractAuthHeaders` + `addForwardedHeaders`, client headers such as `openai-beta`, `openai-organization`, `openai-project`, or custom vendor headers are stripped even on verbatim passthrough.
4. **Error header allowlist for non-Anthropic upstreams**: `captureUpstreamErrorHeaders` (`src/utils/errors.ts:96-104`) forwards `anthropic-ratelimit-*` on errors, but drops OpenAI's `x-ratelimit-*` headers on `429` responses.
