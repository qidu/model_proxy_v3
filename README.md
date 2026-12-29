# Model Proxy v3

[![build](https://github.com/qidu/model_proxy_v3/actions/workflows/build.yml/badge.svg)](https://github.com/qidu/model_proxy_v3/actions/workflows/build.yml)
[![codecov](https://codecov.io/github/qidu/model_proxy_v3/graph/badge.svg)](https://codecov.io/github/qidu/model_proxy_v3)
![node](https://img.shields.io/badge/node-22%2B-green.svg)

One proxy, five API schemas. Talk to **Claude**, **Gemini**, **OpenAI Responses**,
and **OpenAI Chat Completions** models through a single endpoint, no matter which
API format your client speaks.

The proxy accepts requests in the Claude Messages, Gemini (GenerateContent /
Interactions), OpenAI Responses and Chat Completions format, converts them
for whatever upstream provider you've configured, and converts the response back.
On top of translation it handles exact / wildcard / catch-all model routing,
composite aliases (weighted, primary+fallback, fusion fan-out, planner→executor
coordinator), schedule-based timetable routing, per-model request/response
transform hooks, global and per-alias token limits, privacy / compression
sidecars, and a web + terminal dashboard for per-model, per-tool, and per-agent
usage stats and some configs modification.

```
 Claude / Gemini genContent & interactions / OpenAI Responses & Chat Completions
                               │
                               ▼            privacy-filter
                        ┌─────────────┐     compression
     sidecar plugins <- │ Model Proxy │ ->  image-fetch & encoding
                        └─────────────┘     tool judge
                                            auth & usage stats
                               │ 
        ┌──────────────┬───────┴───────┬──────────────┐
        ▼              ▼               ▼              ▼
   Anthropic        Gemini         OpenAI Chat      OpenAI
   Messages       GenContent &     Completions      Responses
                  Interactions     upstream         upstream
                  upstream
```

### Proxy ↔ remote auth & stats service

The two optional remote sidecars (`[remote] auth_server` and
`[remote] record_server`) can be the **same** service or two separate ones.
`auth_server` gates admission; `record_server` collects per-request usage after the
response. When they are the same service, the proxy can authenticate and
report stats against one backend.

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Model Proxy
    participant A as Auth Service<br/>([remote] auth_server)
    participant S as Stats Service<br/>([remote] record_server)
    participant U as Upstream Provider

    C->>P: POST /v1/messages<br/>(Authorization / x-api-key)
    Note over P: auth_with_model/auth_with_body = false → auth now (GET)<br/>either = true → defer until body parsed
    P->>A: auth_server<br/>GET (default) or POST (auth_with_body: whole request body)<br/>forward: Authorization, x-api-key, x-goog-api-key,<br/>user-agent, request_id, endpoint,<br/>[x-resource-for], [x-forwarded-for, x-real-ip]
    A-->>P: 200 OK<br/>header: one_time_auth_code / OTAC (optional)<br/>body: {version (required), targets[] (optional)}
    Note over P: if body carries targets[]<br/>→ walk rungs in order, fail over on retryable error,<br/>skip config-file model resolution
    P->>U: forwarded request (native or converted)
    U-->>P: response (streaming or JSON)
    P-->>C: response (converted back to client schema)
    P-)S: POST record_server<br/>{request_id, endpoint, user_key, model, response_status, token counters,<br/>[response_body if record_response_body=true]}<br/>header: one_time_auth_code, x-forwarded-for, [x-real-ip]
```

**Auth `targets[]` failover ladder (response body).** The auth service's `200`
body **MUST** carry `version` (a non-empty string — `"v1"` is the current era).
A `200` whose body is missing `version`, or is not an object, is rejected with
`401` before any routing — a service that does not speak the versioned contract
is never silently trusted. It **MAY** additionally carry `targets` — an ordered
list of **self-contained target descriptors**. When present, the proxy uses them
directly for this single request, starting on `targets[0]` and advancing to the
next rung on a retryable upstream failure, and skips resolving the model from
`[models.*]` / `[composite]` / `[schedule]` in the config file:

```json
{ "version": "v1",
  "targets": [
    { "target": "claude-opus-4-6", "mode": "anthropic-messages",
      "base": "https://api.anthropic.com", "key": "sk-…", "timeout": 30000 },
    { "target": "gpt-5", "mode": "openai-completions",
      "base": "https://api.openai.com/v1", "timeout": 10000, "retry_on": [503], "retry": 2 }
] }
```

| Target field | Type | Meaning |
|---|---|---|
| `target` | string **required** | Real upstream model id to send (like an alias `target`). |
| `base` / `base_url` | string **required** | Upstream base URL. |
| `mode` / `upstream_mode` | string *(optional)* | Upstream protocol: `anthropic-messages`, `openai-completions`, `openai-responses`, `open-responses`, `gemini-generatecontent`, `gemini-interactions`. Defaults to `[models.default].upstream_mode`, else `openai-completions`. |
| `key` / `api_key` | string *(optional)* | Upstream API key for this rung only. When present it **replaces** the caller's credential for that rung (see the notice below); when omitted, the caller's credential is forwarded (subject to `auth_passthrough_with`). |
| `otac` | string *(optional)* | Per-rung value replacing the `one_time_auth_code` header for the upstream call and the stats record. Overrides the auth response's OTAC header for this rung. |
| `transforms` | string *(optional)* | Comma-separated `[transforms.*]` set names to apply. When omitted, no transforms are attached. |
| `timeout` | number *(optional)* | **Whole-request** upstream abort deadline for **this rung**, in milliseconds. Overrides `UPSTREAM_BODY_TIMEOUT_MS`; on expiry the proxy aborts the attempt and fails over to the next entry. |
| `retry_on` | number[] *(optional)* | Upstream statuses that re-hit **this same rung** before the ladder advances (axis 2). Bounded by `[remote] max_target_retries` (default `1`; `0` disables) unless this rung sets `retry`. |
| `retry` | number *(optional)* | Max same-rung retries for **this rung** only, overriding `[remote] max_target_retries` (axis 2). `retry_on` still gates which statuses trigger it; `0` disables same-rung retry for the rung. |

**Descriptors are self-contained — `target` and `base` are required.** A
descriptor is not merged onto `[models.default]` / section / entry; the only
inherited field is `mode`. A missing `target`/`base` would fall back to
`http://localhost` with no key, so entries that omit them are rejected (dropped
with an error) rather than silently mis-routed.

> **Notice — a rung's `key` replaces the caller's credential.** When a descriptor
> carries a non-empty `key`, the proxy sends **that** key upstream and does **not**
> forward the caller's. The rung's key overwrites the mode's auth header
> (`Authorization` for `openai-completions`, `x-api-key` for `anthropic-messages`,
> `x-goog-api-key` for the Gemini modes) rather than being added alongside it.
> This applies without `auth_passthrough_with = "config_key"` — that setting
> governs config-resolved routes, not ladder rungs, so an auth service can pin
> credentials per rung regardless of the client's passthrough setting. It is
> **per-rung, not per-ladder**: an entry with no `key` still forwards the caller's
> credential, so one ladder may mix server-pinned and caller-supplied keys. A
> rung's `otac` likewise overrides the `one_time_auth_code` header for that rung
> only.

**Failover (axis 1).** The ladder advances on HTTP `429`, any `5xx`, a transport
failure (→ `502`), or an abort/timeout (→ `504`). A deterministic `4xx`
(`400`/`401`/`422`/…) is terminal — the ladder stops and the client sees that
rung's status. Total attempts are bounded by `[remote] max_targets` (default `16`).

**Bounds and validation.** Entries are validated, deduplicated
(`target@base@key`), then capped at `max_targets`; an invalid entry is dropped
with an error and the ladder continues — even when it is `targets[0]`. If the
`version`-carrying body has no `targets` (or every entry is invalid), the proxy
falls back to normal config resolution; a missing `version`, a non-`200` auth
call, or an unparseable body is a contract failure (see the response table
above). A rung's `base` host is **not** checked against the config host
allowlist — the auth server is a trusted routing authority, so a descriptor may
target any well-formed host (only `base` URL syntax is validated).

> The ladder is **per-request and ephemeral** — never cached, never written to
> config, and does not persist across requests. It requires a **parsed JSON
> request body** (the proxy re-serializes it for each rung), so it applies to
> body-carrying endpoints. The auth call may run early or deferred —
> `auth_with_model` / `auth_with_body` are not required; the `targets[]` override
> is captured on either path.

See [Auth & Stats Service Protocol](#auth--stats-service-protocol) below for the
full wire-level contract.

## Features

- **Five API formats in, any provider out** — accept requests in any of these schemas:
  - `/v1/messages` — Claude Messages API
  - `/v1beta/models/{model}:generateContent` (+ `:streamGenerateContent`, `:countTokens`) — Gemini GenerateContent API
  - `/v1/interactions` — Gemini Interactions API
  - `/v1/responses` — OpenAI Responses API
  - `/v1/chat/completions` — OpenAI Chat Completions API (always enabled; per-model routed passthrough)
- **Embeddings** — `/v1/embeddings` proxied to an OpenAI-compatible upstream, or to Ollama's native `/api/embed` via `upstream_mode = "ollama-embed"`.
- **Model-based routing** — route each model name to its own upstream URL, API key,
  and protocol via a simple TOML config. Exact model keys are supported in every
  `[models.*]` category; provider wildcards (`claude-*`) and the final catch-all
  (`*`) are scoped as described in [Model Routing & Aliases](#model-routing--aliases).
- **Composite aliases** — group several models under one name with weighted-random,
  primary/fallback (with runtime share decay on failure), fusion fan-out, or a
  planner→executor coordinator that hands off once a trigger tool appears.
  - **Decision mode** — ability-based target selection via the Clef `/decision` API.
    Targets declare comma-separated `ability` strings (e.g., `ability = "coding,reasoning,analysis"`).
    When no static targeting (`primary`/`fallback`/`share`) is configured and at least one target has an
    `ability` field, the proxy calls the Clef `/decision` endpoint with the request state and
    receives a probabilistic choice. Fail-open: any decision API failure falls back to
    declaration order. Config mirrors `JudgeSidecarConfig`: `decision = { model = "clef",
    url = "https://…", api_key = "…", threshold = 0.5, timeout_ms = 3000, context_prompts = 1 }`.
  - **Agent-signal routing** (opt-in) — reorder composite candidates using *who is calling*
    and *what happens next*: the `x-claude-code-*` gateway hint headers (`request-class`,
    `agent-type`, `prev-tool-durations`, `prompt-id`), Codex client identity with in-proxy
    derived tool-stall timing, and TokenCake-style `vllm_xargs.tokencake` body metadata.
    Rules only reorder (never drop) candidates: compaction/auxiliary requests prefer
    cheap/fast targets, critical-path turns prefer the historically fastest target, long
    predicted tool stalls prefer throughput/cheap targets, and DAG fan-out rotates the
    first candidate per prompt. Learned via an in-memory EWMA history; fails open to the
    static ordering. Enable with `[agent_routing] enabled = true` — see
    [`docs/plan-agent-signal-composite-routing.md`](./docs/plan-agent-signal-composite-routing.md).
- **Schedule aliases** — timetable-based routing: pick which model (or composite)
  serves a request based on server-local hour-of-day and day-of-week, with a
  fallback target for any time outside the configured windows.
- **Transform hooks** — per-model / per-upstream request and response rewriting via
  five lifecycle hooks (`request_ingress`, `before_conversion`, `before_upstream`,
  `after_upstream`, `response_egress`), with Tier-1 field ops (rename / set / default
  / remove / map_value) and Tier-2 builtins for cross-message fixes. See
  [Configuration Reference](#configuration-reference).
- **Extended thinking / reasoning** — Claude-style thinking blocks, with conversion to
  OpenAI `reasoning_effort` for upstreams that need it. Handles tag-based
  (`<think>...</think>`) and `reasoning_content` extraction, including streaming and
  cross-chunk tool-call fragment stitching.
- **Usage accounting** — per-model token and request stats, plus per-tool and
  per-agent stats (request/response counts, payload size, block counts), viewable
  in a web dashboard or a live terminal UI.
- **Agent trajectories** — optional structured JSONL records of client-boundary
  messages, exposed reasoning, tool calls/results, assistant text, and usage.
- **Token limits** — global and per-alias token caps over a configurable window (sliding `Nh`/`Nd` or calendar `1w`/`1m`). Returns HTTP 413 when exceeded.
- **Sidecars** — optional privacy-filter (sidecar or local hash-only mode),
  compression, image-encode, and tool-judge sidecars: redact or shrink request
  payloads, fetch images, or prune irrelevant tools before the request reaches
  the upstream.
- **Runs anywhere** — Node.js server or Docker.

## Quick Start

### 1. Install

```bash
git clone <repo-url>
cd model_proxy_v3
npm install
```

> **Do not use `npm install --dry-run --omit=dev` (or `--production`) to preview a production install.**
> Despite `--dry-run`, npm **actually prunes devDependencies from the local `node_modules`** —
> `typescript`, `tsx`, and every agent-SDK dev dep disappear, and the next `npm run build`
> fails with `sh: tsc: command not found`. Fix it by running `npm install` again.
> Such runs can also strip the `optionalDependencies` block from `package.json` — then the
> `@github/keytar` link is never restored by reinstalling alone; see the
> `store_key_in_system` row in
> [`docs/reference/configuration-reference.md`](./docs/reference/configuration-reference.md#general-config-fields)
> for the recovery steps.
> To verify what a consumer would install, use `npm pack --dry-run` instead.

> **Node ≥ 19 recommended.** The proxy uses the Web Crypto global (`crypto.randomUUID()`)
> available natively in Node ≥ 19. On Node 18.17–18.x, either:
> - export `NODE_OPTIONS=--experimental-global-webcrypto` before running any command
>   (`npm run server`, `npm run test:unit`, etc.); or
> - in each source file that calls `crypto.randomUUID()`, add at the top:
>   ```ts
>   import { webcrypto } from 'node:crypto';
>   const crypto = webcrypto;
>   ```
> Node < 18.17 is not supported.

### 2. Configure

Copy the example config and edit it:

```bash
cp docs/getting-started/proxy_config.example.toml proxy_config.toml
```

A minimal-config walkthrough (model categories, `upstream_mode`, per-model overrides,
wildcards) and the behavioral notes on extended thinking (inline `#` comment support,
third-party `anthropic-messages` endpoints, synthetic thinking signatures,
`budget_tokens` vs `max_tokens`, the `kimi-k2.7-code` `thinking_budget` collision,
tag-based and `reasoning_content` extraction) live in
[`docs/getting-started/configuration-guide.md`](./docs/getting-started/configuration-guide.md).

See [`proxy_config.example.toml`](./docs/getting-started/proxy_config.example.toml) for a fully commented config
covering every section and option.

### 3. Run

```bash
npm run server        # starts on http://localhost:8788
```

Send a request:

```bash
curl http://localhost:8788/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: your-key" \
  -d '{
    "model": "claude-sonnet-4-5",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

The proxy reads `proxy_config.toml` from the working directory by default; when
that is absent it falls back to `~/.config/model-proxy-v3/proxy_config.toml`.
Point it elsewhere with
`PROXY_CONFIG_PATH=./other.toml npm run server`. Change the port with
`PORT=7777`.

### 4. Watch live stats (optional)

Start with the terminal dashboard:

```bash
npm run server -- --tui
# equivalent:
TUI=true npm run server
```

`--dashboard` (or `DASHBOARD=true`) turns on token-stats persistence on its own — the
JSONL dump and the startup restore below — without starting a UI; `--tui` and `--agent`
imply it. It composes with every other mode (`--rpc --dashboard` is fine).

You get a live view of configured models, token usage, response times, and tool stats;
a web dashboard is also available at `GET /dashboard`. The `Q` key (documented in the
`h` help panel) opens a model picker with a per-row usage suffix — `(58%)`,
`(7472/20000, 63%)` (remaining/limit + used%), `(¥43.97)` — and shows the highlighted
model's full quota on a status line at the bottom of the panel when moving through the
list (minimax, deepseek, kimi, openrouter, zhipu, qnaigc coding plans — see
`GET /dashboard/api/quota`); anthropic-routed models instead show the 5h-window left
percent recorded from the `anthropic-ratelimit-unified-5h-utilization` response header
on proxied traffic. In the
composite-aliases panel each target model shows its usage left after the timing suffix,
e.g. `[0.11/2.12/63.93s] (58% left)` or `(6930/12000, 42% left)` for count-based
providers. The TUI key bindings, the
`model_proxy_tokens.jsonl` usage-dump format, and the startup stats-restoration rules
are documented in [`docs/guides/live-stats.md`](./docs/guides/live-stats.md).

#### Mode-flag gating: what gets tracked

The proxy only records detailed stats and enforces token limits when **at least one**
of `--dashboard`, `--tui`, `--agent`, or `--rpc` is enabled (the env-var equivalents
`DASHBOARD` / `TUI` / `AGENT` / `RPC` accept `1` as well as `true`). In "plain proxy"
mode (no flags), memory usage is minimal:

| Store | Flags set | No flags |
|-------|-----------|----------|
| `modelStats` (per-model totals) | ✅ | ✅ |
| `dailyTokenStats` (daily rollup) | ✅ | ✅ |
| `tokenHeatmapEvents` (sliding-window events) | ✅ | ❌ |
| `compositeAliasStates.events` (alias limit windows) | ✅ | ❌ |
| `agentStats` / `toolRequestChars` / `upstreamResponseToolStats` | ✅ | ❌ |
| `requestEndpointStats` / timing / upstream / status codes | ✅ | ❌ |

**Token limits enforced:** ✅ Global + Composite alias | ❌ **Both disabled**

This means without any UI/runtime flag the proxy runs with minimal overhead —
only cumulative per-model and daily totals are kept, no heatmap, no tool tracking,
and no token-limit enforcement.

#### Performance benchmarks (10,000 rpm ≈ 167 req/s)

| Mode | Heap (stats) | Concurrency (30 s streams) | Total RSS | `tokenHeatmapEvents` shift CPU |
|------|--------------|----------------------------|-----------|--------------------------------|
| **Plain (no flags)** | ~50 KB | 5,000 × ~50 KB = **250 MB** | **~300–400 MB** | 0% (events disabled) |
| **Flags + 1-day retention** | 14.4M events = **922 MB** | 250 MB | **~1.2 GB** | **~283%** (2.8× realtime) |

*CPU figures measured on Node 22.23.2: `Array.prototype.shift()` on object arrays is O(n) memmove (no left-trim optimization). Benchmark: 100k→443 µs/op, 1M→2.7 ms/op, 10M→12 ms/op. At 167 ops/s, 1-day retention (14.4M array) saturates ~3 CPU cores on `shift()` alone.*

**Takeaway:** plain mode scales to 10k+ rpm with flat ~350 MB. Enabling any dashboard flag (`--dashboard`, `--tui`, `--agent`, `--rpc`) at 10k rpm requires per-second event aggregation or a ring buffer — the current per-request array + `shift()` design caps at ~1–2k rpm with 1-day retention.

## CLI Commands

The server binary doubles as a config inspection tool. With no arguments it starts
the HTTP server as before; with one of the commands below it runs, prints, and exits.

```bash
npm run server -- --list-models          # human-readable table
npm run server -- --list-models --json   # machine-readable (dashboard config shape)
npm run server -- --validate-config      # check the config file
npm run server -- --export-pi-models     # pi models file + default provider/model
npm run server -- --export-pi-models --default-model smart-coder   # pick the default model
npm run server -- --export-openclaw-providers   # OpenClaw models.providers block
npm run server -- --help                 # usage
```

(`npx model-proxy-v3 …` or `node dist/server.js …` once built.)

| Command | Purpose |
|---|---|
| `--list-models [--json]` | List configured target models plus composite and schedule aliases. The default output is a grouped table — target models (`CATEGORY`/`ID`/`TARGET`/`BASE URL`/`MODE`, with category-level `base_url`/`upstream_mode` shown when an entry inherits them), composite aliases with their targets (one per line) and token limit, and schedule aliases with their timed windows (one per line). Headers are listed directly above the rows — no dash rule. `--json` emits the sanitized payload the dashboard config endpoint serves, with `api_key` values stripped. |
| `--validate-config` | Parse and validate the config, printing the `[ERROR]`/`[WARN]` lines the parser finds plus a counts summary; exits `1` when there are errors. |
| `--export-pi-models [--default-model <id>]` | Print what pi needs to route through this proxy: `defaultProvider`/`defaultModel` (for `~/.pi/agent/settings.json`) plus a `providers` block (for `~/.pi/agent/models.json`) — one provider (`model-proxy-v3`) holding a pi-ai `Model` object per configured target model and alias, each pointed at this proxy's own loopback origin (`http://127.0.0.1:$PORT`, default `8788`). `defaultModel` is the `--default-model` alias, or the first configured model when the flag is omitted; an unknown id is a usage error. `apiKey` is a dummy (`sk-hi`): the proxy's client auth is a presence check, and configured target `api_key` values are never emitted. |
| `--export-openclaw-providers` | Print the `models.providers` block for `~/.openclaw/openclaw.json` — a single provider (`model-proxy-v3`) holding one entry per configured target model and alias, each pointed at this proxy's own loopback origin (`http://127.0.0.1:$PORT`, default `8788`). The provider carries `api: 'anthropic-messages'`, `auth: 'api-key'`, and the dummy `apiKey` (`sk-hi`); the surrounding `models.mode` is `merge`, so the block can be merged into an existing OpenClaw config without dropping its other providers. Configured target `api_key` values are never emitted. |
| `--help`, `-h` | Print usage. |

Commands read the **local TOML file only** (`$PROXY_CONFIG_PATH`); Consul/Apollo
remote sources are not consulted. When `PROXY_CONFIG_PATH` is unset, the config
path defaults to `./proxy_config.toml` if it exists, else
`~/.config/model-proxy-v3/proxy_config.toml`. When neither exists the home path
is returned anyway and its directory (`~/.config/model-proxy-v3`) is created, so
a GUI-launched binary whose working directory is not the repo still finds its
config in the home directory.

Exit codes: `0` success (for `--validate-config`: no errors), `1` command failed
(unreadable config, or a config with errors), `2` usage error (unknown argument,
more than one command, `--json` without `--list-models`, or `--default-model`
without `--export-pi-models` / without a model id / naming an unknown one).

## API Endpoints

| Endpoint | Purpose |
|---|---|
| `POST /v1/messages` | Claude Messages API |
| `POST /v1/messages/count_tokens` | Count tokens (Claude/OpenAI format) |
| `POST /v1/responses` | OpenAI Responses API |
| `POST /v1/responses/input_tokens` | Count input tokens for a Responses request (forwarded to `/v1/responses/input_tokens` under `openai-responses`, or bridged through Chat Completions token counting under other modes) |
| `POST /v1/responses/compact` | Compact a Responses conversation (forwarded to `/v1/responses/compact` under `openai-responses`, or bridged through Chat Completions under other modes) |
| `GET /v1/responses/{id}`, `GET /v1/responses/{id}/input_items` | Retrieve a stored response (or its input items) from the in-process conversation store. Only available when `CONVERSATION_STATE` is enabled; unknown, expired, or `store: false` ids return 404. |
| `POST /v1beta/models/{model}:generateContent` | Gemini content (also `:streamGenerateContent`, `:countTokens`) |
| `POST /v1/interactions` | Gemini Interactions API |
| `POST /v1/embeddings` | Embeddings (proxied to an OpenAI-compatible upstream, or Ollama's native `/api/embed`) |
| `GET /v1/models` | List available models (no auth required) |
| `GET /dashboard` | Web dashboard for config + stats |
| `GET /dashboard/api/quota?model=<id>` | Remaining usage/credits for a model's route (minimax, deepseek, kimi, openrouter, zhipu, qnaigc coding plans; provider detected from the route host). `?base_url=<origin>` variant serves the web dashboard's per-URL "Usage Left" column, falling back to the recorded anthropic 5h percent. Dashboard `api_key` auth. |
| `GET /config-reload` | Reload config from `PROXY_CONFIG_CONSUL` or `PROXY_CONFIG_APOLLO`. Only meaningful when a remote config source is set; returns `400`/`500` otherwise. Clears the config cache and re-fetches. |
| `GET /health` (also `GET /`) | Health check. Probes the resolved `[models.default]` upstream `/v1/models`; returns `{status:"ok", models, cached, version}` on success or `404` when no models are reachable. No auth required. |
| `GET /favicon.ico` | Returns `204 No Content` (browser plumbing). |
| `POST /decision` | The Clef API — typed decision questions (noul/choice/score) on arbitrary state. Proxies to a configured upstream (local Laya sidecar, Cloudflare Clef, or Ollama's System One API). See [Decision endpoint](#decision-endpoint-post-decision). |
| `/{protocol}/{host}/...` dynamic route | Per-request upstream override. See [Dynamic routing](./docs/api/api-endpoints.md#dynamic-routing). |
| `POST /passthrough/v1/...` | Passthrough mode: the path after `/passthrough` is forwarded verbatim to a `[models.passthrough]` target whose `mode` matches it (see [Passthrough mode](./docs/architecture/design_passthrough_mode.md)). Client auth, `auth_server`, logging, usage recording, and timeouts still apply; model routing, composite/schedule, transforms, privacy filtering, and kompress do not. The request body is forwarded byte-for-byte as a stream with its exact `Content-Length` (nothing is re-serialized). |

A Gemini `/v1/models/{model}:...` variant exists for each `/v1beta/models/{model}:...`
endpoint. `:countTokens` is supported too: native Gemini routes forward to Gemini
`countTokens`, while non-Gemini upstream modes are bridged through the proxy's token-counting path.
For streaming conversions, the proxy forwards final upstream usage where the upstream emits it: OpenAI Chat Completions uses `stream_options.include_usage`, Gemini streams use final `usageMetadata` / interaction usage, and cache-read tokens are preserved through Claude/Responses usage fields when available.
Full request/response examples live in the [API reference docs](#documentation).

### Supported `upstream_mode`

Each endpoint can be routed to one or more upstream API families (`upstream_mode`).
The mode is selected by the route's `defaultMode` / model config:

| Client endpoint | `anthropic-messages` | `openai-completions` | `openai-responses` | `gemini-generatecontent` | `gemini-interactions` |
|---|---|---|---|---|---|
| `POST /v1/messages` | **Native passthrough** to `/v1/messages`; request stays Claude Messages format end-to-end. | **Direct**: Claude Messages → Chat Completions → Claude Messages. If input is already OpenAI-shaped, it can pass through. | **Direct**: Claude Messages → Responses `input` → Claude Messages. Basic tools and streaming are supported; `max_tokens` is rewritten to `max_output_tokens`. Being direct, this route also carries what the Completions bridge could not: Claude `mcp_servers` become Responses `mcp` tools, `document` blocks become `input_file` items (the bridge skipped them), `tools[].strict` survives, and an assistant `thinking` block becomes a Responses `reasoning` item. Thinking *signatures* are not carried — a signature is Anthropic's and `reasoning.encrypted_content` is the upstream's, so the field is reported as dropped rather than mapped. | **Direct**: Claude Messages → Gemini generateContent → Claude Messages. Tools are mapped both ways: `tools`/`tool_choice` become `tools[].functionDeclarations`/`toolConfig.functionCallingConfig`, `tool_use`/`tool_result` blocks become `functionCall`/`functionResponse` parts, and `functionCall` parts return as a `tool_use` block (`input_json_delta` when streaming) with `stop_reason: "tool_use"`. | **Direct to generateContent** (1 request hop), identical to `gemini-generatecontent` today; the native Interactions upstream is not wired for this cell. |
| `POST /v1/responses` | **Direct**: Responses → Claude Messages → Responses, without a Completions intermediate. Function tools, namespaced tools, web search, code execution, MCP, reasoning text, structured output, media/document inputs, usage, and terminal states are mapped directly; `allowed_tools` remains enforced on the response side. | **Direct**: Responses → Chat Completions → Responses. For `api.qnaigc.com`, keeps legacy `max_tokens`; otherwise uses `max_completion_tokens`. | **Native passthrough** to `/v1/responses`. | **Direct**: Responses → Gemini generateContent → Responses. Function/namespaced tools, web search, code execution, tool allow-lists, reasoning, structured output, media/document inputs, usage, JSON, and SSE terminal states are mapped directly. | **Direct to generateContent** (1 request hop), identical to `gemini-generatecontent`; the native Interactions upstream is not wired for this cell. |
| `POST /v1/chat/completions` | **Direct**: Chat Completions body is converted to Claude Messages format and forwarded to `/v1/messages`; response (streaming and non-streaming) is converted back to OpenAI completions format. Tool schema types are lowercased; `content: ""` on assistant messages with `tool_calls` is normalized to `null`; consecutive tool messages are grouped into one user turn. | **Native passthrough**. Uses the resolved per-model route; composite aliases and `target`-mapped model ids are resolved and the `model` field in the forwarded body is rewritten to the target model id. | **Direct**: Chat Completions body is converted to Responses `input` and forwarded to `/v1/responses` using the resolved per-model route; the answer is converted back (`output[]` → `choices[]`, Responses SSE → `chat.completion.chunk` + `[DONE]`, usage remapped), with Responses items that have no Chat Completions position (`image_generation_call`, `web_search_call`) dropped and logged. | **Direct**: Chat Completions body (including `image_url` blocks) is converted to Gemini `generateContent` body (`inline_data` for data-URI images; http(s) image URLs are fetched server-side with an SSRF guard) and forwarded to `:generateContent` / `:streamGenerateContent?alt=sse`. `tools` become `tools[].functionDeclarations` with their JSON Schema cleaned for Gemini's OpenAPI subset, and `tool_choice` becomes `toolConfig.functionCallingConfig` (`auto`→`AUTO`, `none`→`NONE`, `required`→`ANY`, a named function→`ANY` + `allowedFunctionNames`). Text deltas, `functionCall` parts and `finishReason` round-trip on both paths: a call returns as OpenAI `tool_calls` with `finish_reason: "tool_calls"`, and the streaming path emits the usage chunk when the client sets `stream_options.include_usage`. A `tools[]` entry with no `function.name` (or a tool type with no Gemini equivalent) is a **400**, not a silent drop, and nothing on the response side is lost quietly: a reply part this route cannot project, and a `finishReason` it cannot map, are logged by kind and by raw value. Thinking parts are still dropped, as is any model-generated image output (response schemas for Claude Messages and OpenAI Completions do not carry image output — see [image I/O notes](./docs/api/api-endpoints.md#image-inputoutput-across-format-boundaries)). | **Direct**: Chat Completions → native Gemini Interactions at `/v1beta/interactions` → Chat Completions. Function tools, tool results, text, reasoning, images, usage, JSON responses, and Interactions SSE are mapped; output kinds with no Chat Completions position are dropped with a warning. |
| `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent` | **Direct**: generateContent → Claude Messages → generateContent, without a Completions intermediate. Function calls/results, Google Search, code execution, generation controls, thinking, documents, structured output, usage, JSON, and SSE terminal states are mapped directly. Multi-function allow-lists are enforced on converted responses; audio/video and fields without a faithful Claude equivalent are reported and omitted. | **Direct**: generateContent → Chat Completions → generateContent. Forwards upstream to `/v1/chat/completions`. | **Direct**: generateContent → Responses `input` → generateContent, without a Completions intermediate. Function calls/results, Google Search, code execution, function allow-lists, reasoning, images/documents, structured output, usage, JSON, and SSE terminal states are mapped directly. Provider-specific thought signatures and fields without a faithful Responses equivalent are reported and omitted. | **Native passthrough** to `:generateContent` / `:streamGenerateContent` using the configured Gemini API version. | **Not wired to native Interactions**: the generateContent body is forwarded unchanged to the generateContent/stream endpoint. |
| `POST /v1/interactions` | **Direct**: Interactions → Claude Messages → Interactions, without a Completions intermediate. Function tools, MCP connectors, Google Search, code execution, native tool history, documents, thinking, structured output, usage, JSON, and SSE terminal states are mapped directly. Multi-function allow-lists are enforced on responses; state, audio/video, and other fields without a faithful Claude equivalent are reported and omitted. | **Direct**: Interactions → Chat Completions → Interactions. Forwards upstream to `/v1/chat/completions`. | **Direct**: Interactions → Responses `input` → Interactions, without a Completions intermediate. Preserves `allowed_tools`, supported native tools, background execution, reasoning settings, metadata, and structured output; Responses JSON and SSE are converted directly back. Provider-specific state IDs and fields without a faithful Responses equivalent are reported and omitted. | **Direct** (1 request hop): Interactions → generateContent → Interactions. | **Native passthrough** to `/v1beta/interactions`; the Interactions body and JSON/SSE response are not format-converted. |
| `GET /v1/models` | Passthrough model listing; no `upstreamMode` conversion is applied. | Passthrough model listing; no `upstreamMode` conversion is applied. | Passthrough model listing; no `upstreamMode` conversion is applied. | Passthrough model listing; no `upstreamMode` conversion is applied. | Passthrough model listing; no `upstreamMode` conversion is applied. |
| `POST /v1/embeddings` | Not supported. | **Default embedding mode**; forwards to `{base_url}/v1/embeddings` with the body unchanged. | Not supported. | Not supported. | Not supported. |

Notes:
- **Native passthrough** means 0 conversions: the client endpoint and upstream API family match.
- **Direct** means exactly 1 request conversion between the client format and upstream family, with the response converted back to the client shape.
- **Bridged via X** means at least 2 request conversions; every intermediate is named in the cell.
- **`POST /v1/embeddings` is a fixed route**, so `[models.EMBEDDING].upstream_mode` selects the upstream's wire shape rather than an inference converter. Besides the default `openai-completions`, it accepts **`ollama-embed`**, which posts to Ollama's native `{base_url}/api/embed` and converts the request and response both ways (`usage` comes from `prompt_eval_count`; `encoding_format = "base64"` is rejected with `400`). `[models.EMBEDDING].base_url` is **required**: because the route never resolves a model entry it does not inherit `[models.default].base_url`, and a request without it returns `500` with no upstream call. See the [configuration guide](./docs/getting-started/configuration-guide.md).
- Direct transforms are preferred long-term when they recover needed endpoint fidelity. All inference matrix cells are now native, direct, or explicitly documented generateContent compatibility routes; see [Routing transform review](./docs/architecture/routing-review.md) for tradeoffs and recommendations.

### `/v1/responses` converter-path semantics

These apply when a `/v1/responses` request is served through a converter path
(`anthropic-messages`, `openai-completions`, `gemini-*` upstreams). Under
`openai-responses` / `open-responses` the request passes through unchanged and
the upstream server defines this behavior.

- **Conversation state**: with `CONVERSATION_STATE=true`, `previous_response_id` and `conversation` resume stored context (prior input → prior output → new input, on all converter paths). A referenced `previous_response_id` that is missing from the store fails with 404 `previous_response_not_found` rather than silently answering without the prior context. `store: false` skips persistence. See [configuration reference](./docs/reference/configuration-reference.md).
- **`allowed_tools` is a hard constraint**: `tool_choice: {type: "allowed_tools", tools: [...]}` (or a top-level `allowed_tools` array) suppresses any model tool call outside the allowed set — the call never appears in the stream or `output`, and the suppression is logged. If every call is suppressed, the response falls back to a direct-reply message item.
- **Streaming fidelity**: converter paths emit the full Responses SSE lifecycle (`content_part.added`/`done`, per-item `output_item.added`/`done`, `logprobs` on text deltas when the upstream supplies them). Token exhaustion surfaces as `status: "incomplete"` with terminal event `response.incomplete`; a mid-stream upstream failure surfaces as `response.failed` with a populated `response.error`.
- **Parameters**: `service_tier`, `metadata`, `parallel_tool_calls`, and `text.format` (mapped to `response_format`) are forwarded to completions upstreams. `truncation` is validated but not forwarded — completions upstreams fail on context overflow instead of truncating, which satisfies both `auto` and `disabled`. Unrecognized input item types fail the request with a 400 instead of being dropped.
- **Errors** on `/v1/responses*` routes use the Responses spec envelope `{error: {message, type, param, code}}` (`invalid_request`, `not_found`, `too_many_requests`, `server_error`) — not the Anthropic-shaped envelope other endpoints use.

The full conformance analysis lives in [the gap review](./docs/api/review-for-gaps-to-the-open-responses-spec.md).

### Code map: endpoints → handlers → converters

**Handlers** (`src/handlers/`) orchestrate the HTTP pipeline for one route shape: reading and validating the request, applying auth headers and hooks, building the upstream URL, invoking converters, calling the upstream provider, and returning the JSON or streaming response. They also own transport errors and observability.

**Converters** (`src/converters/`) translate between API dialects — Claude Messages, OpenAI Chat Completions / Responses, and Gemini GenerateContent / Interactions. They map request and response fields such as messages, content blocks, tools, reasoning, usage, and finish reasons, as well as streaming events. Converters do not choose routes or make upstream HTTP calls; some accept a logger or request context for conversion diagnostics.

For example, when `/v1/messages` targets an OpenAI Chat Completions upstream, the handler coordinates this flow:

```text
Claude request → handler → request converter → OpenAI upstream
                     ↑                              ↓
Claude response ← response converter ← upstream response
```

In short, the **handler manages the request lifecycle**, while the **converter translates the data**.

| Client endpoint | Handler | Cross-format converters used |
|---|---|---|
| `POST /v1/messages` | `claude.ts` (anthropic upstream), `gemini.ts` (gemini upstream), `messages.ts` (openai upstreams) | `claude-to-gemini`, `gemini-to-claude`, `gemini-streaming`, `claude-to-openai`, `openai-to-claude`, `streaming` |
| `POST /v1/chat/completions` | `chat-completions.ts` | `claude-to-gemini` (`convertCompletionsToGeminiGenerateContentBody`), `completions-to-interactions`, `interactions-to-completions`, `openai-to-claude`, `streaming` |
| `POST /v1/responses`, `/v1/responses/input_tokens`, `/v1/responses/compact` | `responses.ts` | `responses-to-claude-request`, `responses-to-completions`, `completions-to-responses`, `openai-to-claude` |
| `POST /v1/interactions` | `gemini.ts` (Gemini upstreams), `openai.ts` (other upstreams) | `interactions-to-gemini`, `interactions-to-responses`, `responses-to-interactions`, `openai-to-gemini` (`convertOpenAIToGeminiInteractions`) |
| `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent` / `:countTokens` | `gemini.ts` (gemini upstream), `openai.ts` (other upstreams) | `openai-to-gemini` (`convertOpenAIToGeminiGenerateContent`), `gemini-streaming` |
| `POST /v1/messages/count_tokens` | `token-counting.ts` | `utils/token-counting` (local tiktoken counting) |
| `GET /v1/models` | `models.ts` | — (passthrough listing) |
| `POST /v1/embeddings` | `embeddings.ts` | — (passthrough; `upstream_mode = "ollama-embed"` converts `/api/embed` both ways) |
| `GET /dashboard`, `POST /decision`, `POST /passthrough/v1/...` | `dashboard.ts`, `decision.ts`, `passthrough.ts` | — |

Upstream modes a route can select (full transform matrix in [Supported `upstream_mode`](#supported-upstream_mode) above):

| `upstream_mode` | Upstream API family |
|---|---|
| `anthropic-messages` | Claude Messages (`/v1/messages`) |
| `openai-completions` | OpenAI Chat Completions (`/v1/chat/completions`) |
| `openai-responses` | OpenAI Responses (`/v1/responses`) |
| `open-responses` | Open Responses spec (`/v1/responses`) — wire-compatible with `openai-responses`; routed identically (native passthrough on the `/v1/responses` endpoint) |
| `gemini-generatecontent` | Gemini generateContent (`/v1beta/models/{model}:generateContent`) |
| `gemini-interactions` | Native Gemini Interactions (`/v1beta/interactions`); wired for `/v1/interactions` and `/v1/chat/completions`, with other cells labelled by their actual generateContent behavior above |


### Token usage statistics columns

The TUI "Top Models" panel and the stats sidecar record token usage per request
from the upstream response (JSON body or final SSE usage event), via
`extractUsageFromResponsePayload` / `createUsageTrackingTransformStream`
(`src/utils/dashboard-stats.ts`). Column semantics per endpoint:

| Endpoint | in | cached | wrote | out |
|---|---|---|---|---|
| `/v1/messages` | `input_tokens` (uncached input only) | `cache_read_input_tokens` | `cache_creation_input_tokens` | `output_tokens` |
| `/v1/chat/completions` | `prompt_tokens` (**includes** cached) | `prompt_cache_hit_tokens` or `prompt_tokens_details.cached_tokens` | `prompt_cache_miss_tokens` (DeepSeek-style) | `completion_tokens` |
| `/v1/responses` | `input_tokens` | `input_tokens_details.cached_tokens` | — (always 0) | `output_tokens` |
| `/v1beta/models/{model}:generateContent` | `promptTokenCount` (**includes** cached) | `cachedContentTokenCount` | — (always 0) | `candidatesTokenCount` |
| `/v1/interactions` | `input_tokens` ?? `total_input_tokens` | only if upstream sends `cache_read_input_tokens` | only if upstream sends `cache_creation_input_tokens` | `output_tokens` ?? `total_output_tokens` |

Notes:
- `total` is the upstream `total_tokens` when present, else computed as `in + cached + wrote + out`.
- For streaming chat/completions, the proxy forces `stream_options.include_usage: true` (native passthrough and converted routes alike) so the upstream emits the final usage chunk; the extra chunk is forwarded to the client unchanged.
- Anthropic's `input_tokens` excludes cached tokens, but OpenAI Chat Completions `prompt_tokens` and Gemini `promptTokenCount` include them — so for those endpoints the computed total counts cached tokens in both `in` and `cached`.

### Endpoint details

Additional endpoint behavior is documented in [`docs/api/api-endpoints.md`](./docs/api/api-endpoints.md):

- **Dynamic routing** — per-request upstream override routes `/{protocol}/{host}/...`, disabled by default (opt in with `ENABLE_DYNAMIC_ROUTING=true`) and guarded by an SSRF allowlist (`ALLOWED_HOSTS`).
- **Image input/output across format boundaries** — wire shapes, source-shape handling, who fetches HTTP image URLs, and the model-generated-image limits.
- **OpenAI prompt caching fields** — which of `prompt_cache_key` / `prompt_cache_options` / `prompt_cache_breakpoint` survive each cross-mode conversion.
- **Dashboard API** — the `/dashboard/api/*` JSON routes, optional bearer token, and stats keying by resolved model id.

### Decision endpoint (`POST /decision`)

An endpoint for **typed decisions** rather than generation: the caller supplies some
state and a map of questions, and gets back a probability per question. There is no
prompt and no completion — questions are answered in a single forward pass.

The wire contract is the **Clef API**, defined by
[`docs/api/decision/clef-schema-input.json`](./docs/api/decision/clef-schema-input.json)
and
[`docs/api/decision/clef-schema-output.json`](./docs/api/decision/clef-schema-output.json).
Those two files are authoritative; the summary below is a convenience.

```jsonc
// request — required: model, state, questions
{
  "model": "clef",                 // "clef" or "clef-flash"
  "state": "…",                    // string, or structured data (object/array)
  "questions": {                   // 1–64 questions, answers return under the same ids
    "keep": { "type": "noul",   "instructions": "Is this file safe to edit?" },
    "plan": { "type": "choice", "instructions": "Pick a plan", "criteria": ["free", "pro"] },
    "risk": { "type": "score",  "instructions": "Rate the risk", "legend": ["none", "low", "high"] }
  },
  "images": [ … ]                  // optional
}

// response — required: model, answers, usage
{
  "model": "clef",
  "answers": {
    "keep": { "type": "noul",   "noul": 0.87 },
    "plan": { "type": "choice", "choice": "pro", "probabilities": { "free": 0.2, "pro": 0.8 }, "confidence": 0.8 },
    "risk": { "type": "score",  "score": 1.4, "legend": { "0": "none", "1": "low", "2": "high" },
              "probabilities": { "0": 0.1, "1": 0.4, "2": 0.5 }, "confidence": 0.5 }
  },
  "usage": { "input_tokens": 412, "output_tokens": 0 }
}
```

**Configuration** — `url` is a **full endpoint**, not a base URL (the proxy POSTs to
it verbatim, so include the path). Setting both `backend` and `url` is what enables
the route; without them `/decision` answers `503`.

```toml
[models.decision]
backend = "laya"                            # "laya" (text-only), "cloudflare"/"clef" (images passed through), "ollama" (images converted)
url = "http://localhost:8765/decision"      # full endpoint URL, POSTed verbatim
# api_key = "optional-bearer-token"         # sent as Authorization: Bearer
# timeout_ms = 5000                         # default: 5000 for "laya", 30000 otherwise
```

**Three backends, differing in how `images` are handled:**

- **`laya`** — the local sidecar [`submodules/laya-mlx/serve_judge.py`](./submodules/laya-mlx/serve_judge.py),
  serving this contract from the Laya typed-decisions model. Its MLX encoder is
  text-only, so a request carrying a non-empty `images` array is rejected with `400`
  before any upstream call. It fails loud rather than dropping the images, so a caller
  cannot mistake a text-only answer for one that saw the image. The same token-budget
  caveat as the tool judge applies — see the Laya context-limit note under
  [Documentation](#documentation).
- **`cloudflare`** — any upstream serving the Clef schemas with image support (e.g.
  Cloudflare's `@cf/cloudflare/clef`). The `images` array is forwarded untouched, and
  the model id in the body selects the remote model. **`clef` is an accepted equivalent
  spelling for this backend.**
- **`ollama`** — [Ollama](https://ollama.com)'s `POST /v1/systemone`, the base API the
  Clef schemas extend (its own docs are in [`docs/api/ollama/`](./docs/api/ollama/)),
  e.g. `url = "http://localhost:11434/v1/systemone"`. Requires Ollama v0.35.0+.
  System One takes images as **bare base64 strings** and rejects both data URLs and
  remote URLs, so the proxy converts the two Clef forms before forwarding: a
  `data:<mime>;base64,<bytes>` URL is stripped to `<bytes>`, and a
  `{content_type, base64}` object is flattened to its `base64` (`content_type` has no
  System One equivalent and is dropped). A bare base64 string is forwarded as-is. An
  image that cannot be converted — a `data:` URL with no base64 payload, an object with
  no `base64` string, or a non-string/non-object entry — is rejected with `400` naming
  the offending index, before any upstream call. This is the only backend whose request
  body is not forwarded byte-for-byte.
  The `model` id must be a System One model (`nimble`, `tev`, `clef`, or `clef:cloud`);
  the proxy does not alias it, so a Clef-only name such as `clef-flash` is passed
  through verbatim and rejected by the upstream.

**Behaviour notes:**

- **Verbatim forwarding** — the request body is forwarded byte-for-byte, and the
  upstream response body is returned byte-for-byte. The proxy implements no transport
  of its own beyond the POST, and does no model routing or alias resolution: the
  `model` field in the body is the upstream's business. The one exception is the
  `ollama` backend, which rebuilds the body when it has `images` to convert (all other
  fields keep their values).
- **Envelope-only validation** — the proxy checks only the top-level required fields
  (`model`/`state`/`questions` in, `model`/`answers`/`usage` out). Per-question shapes,
  id charset, the 1–64 question bound, and the `model` pattern are the upstream's
  validation, and its error is forwarded.
- **Errors pass through** — a non-2xx upstream response is returned as-is (status, body,
  and `x-request-id`). A 2xx whose body is not JSON, or is missing the response
  envelope, is reported as `502 Invalid upstream response`.
- **Auth & stats apply** — the caller's credential and `[remote] auth_server` gate run
  as for other endpoints; requests are recorded to `record_server` and appear in the
  dashboard under the `model` from the request body.

## Model Routing & Aliases

Incoming model names resolve through three stacked logic levels (see the
[Routing Hierarchy](#routing-hierarchy-logic-levels) table below):

- **Level 1 — `[models.*]`** — exact key → `prefix-*` wildcard → `*` catch-all lookup,
  with `base_url` / `api_key` / `upstream_mode` inherited per-entry → section →
  `[models.default]`. An optional per-entry `max_tokens` (e.g.
  `"m" = {target = "...", max_tokens = 8192}`) fills the value when the request omits
  `max_tokens` (`anthropic-messages`) and caps larger client values at the
  `before_upstream` hook (all modes); when unset, the field is strict passthrough —
  the proxy never sets, modifies, or caps it. **Some upstreams require `max_tokens`**
  (e.g. DeepSeek's Anthropic-compatible API rejects requests without it) — configure
  `max_tokens` on those target entries, since the proxy no longer injects a default.
  See [`docs/reference/configuration-reference.md`](./docs/reference/configuration-reference.md).
  `[models.FREE]` and `[models.EMBEDDING]` are exact-only;
  in `[models.FREE]` the configured key always wins, elsewhere the caller's key wins
  by default (`auth_passthrough_with`).
- **Level 2 — `[composite]`** aliases:
  - **share / primary+fallback** — weighted random or ordered fallback, with runtime
    share decay when a target keeps failing, plus optional per-alias `token_limit`.
  - **fusion** — fan-out to parallel panel models with an optional judge and synth.
  - **coordinator** — planner → executor hand-off: routes to the planner until a trigger
    tool call (`ExitPlanMode`, `Edit`, `Write`, …) appears in the conversation history.
  - **decision** — ability-based target selection via the Clef `/decision` API. Activates
    **only** when no `primary`/`fallback`/`share` targeting is configured **and** at least
    one target declares an `ability` field (comma-separated skills like
    `ability = "coding,reasoning,analysis"`). The proxy POSTs `{model, state, questions}`
    to the Clef `/decision` endpoint and receives `{answers: {target_selection:
    {choice, probabilities, confidence}}}`. Fail-open: any decision API failure (network,
    timeout, invalid response) falls back to declaration order. Config mirrors
    `JudgeSidecarConfig`:
    `decision = { model = "clef", url = "https://…", api_key = "…", threshold = 0.5,
    timeout_ms = 3000, context_prompts = 1 }` — all fields optional except `model` and
    `url` when the block is present. Static precedence: `primary` → `fallback` (ascending)
    → `share` (weighted random) → `decision` (ability-based) → declaration order.
  - **agent-signal pre-order** (opt-in, `[agent_routing] enabled = true`) — deterministic
    rules that *reorder* (never drop) candidates before the attempt loop, based on
    agent-identity and tool-stall signals: `x-claude-code-*` gateway hint headers
    (`request-class`, `agent-type`, `prev-tool-durations`, `prompt-id`), Codex/pi client
    identity with in-proxy derived stall timing over `previous_response_id` /
    `prompt_cache_key` chains, and TokenCake-style `vllm_xargs.tokencake` body metadata
    (`critical_path`, `near_completion`, `fanout_width`, stall estimates). Rules:
    `compaction`/`auxiliary` → cheap/fast targets first; critical-path → historically
    fastest first; predicted stall ≥ `stall_threshold_s` (default 2s) → throughput/cheap
    first; `fanout_width > 1` → round-robin rotation per `prompt-id`. Outcomes are learned
    in an in-memory EWMA history per (client, agent, model); cold start and any parse
    failure keep the incoming order. Parsed signals also enrich the `/decision` state.
    Per-alias opt-out: `agent_routing = {enabled = false}` inline in the composite entry.
    Rule hits and the history snapshot are exposed on the dashboard (`agentRouting`).
- **Level 3 — `[schedule]`** aliases — pick one target by server-local hour-of-day /
  day-of-week windows, with an empty-window fallback target.
- **Token limits** — global (`general.global_token_limit`) and per-alias caps over
  sliding (`1h`–`6d`) or calendar (`1w`/`1m`) windows; HTTP 413 when exceeded.

> **Note — response `model` field reflects the real upstream model, not the
> alias.** The proxy rewrites the *request* body's `model` field from the
> client's alias to the real target model id before forwarding, but the
> *response* body's `model` field (JSON and streaming `chat.completion.chunk`
> events alike) is passthrough by default — clients see whatever the real
> upstream model returns, not the alias they requested. To echo the requested
> alias back instead, attach the `restore_client_model_alias` transform
> built-in to the route — see
> [`docs/reference/transforms-reference.md`](./docs/reference/transforms-reference.md#restore_client_model_alias--echo-the-requested-alias-back-to-the-client).

The full reference — category lookup priority tables, `base_url`/`api_key` override and
"who wins" rules, every composite/fusion/coordinator/schedule option, the token-limit
windowing engine, and worked examples — lives in
[`docs/reference/routing-and-aliases.md`](./docs/reference/routing-and-aliases.md).

## Routing Hierarchy (Logic Levels)

The proxy has **three logic levels**, stacked bottom-up. Each level chooses *which
level below* gets to serve this request:

```
                        ┌────────────────────────────────┐
   Level 3 (top)        │  [schedule]                   │  ← timetable (hour-of-day, day-of-week)
                        │  "what should serve *now*?"   │
                        ├────────────────────────────────┤
   Level 2 (middle)     │  [composite]                  │  ← share / primary+fallback / fusion fan-out / coordinator
                        │  "split or sequence across N?" │
                        ├────────────────────────────────┤
   Level 1 (base)       │  [models.*]                   │  ← exact name / prefix-* wildcard / * catch-all
                        │  "which upstream?"             │
                        └────────────────────────────────┘
```

| Level | Section | Selects by | Cardinality | Re-routes to |
|:-----:|:--------|:-----------|:------------|:-------------|
| 3 | `[schedule]` | Timetable windows | 1 → 1 (one target picked per request) | Level 2 or 1 |
| 2 | `[composite]` (share / primary+fallback) | Weighted random or fallback order | 1 → 1 | Level 1 |
| 2 | `[composite]` (fusion) | Role + `fusion_options` | 1 → N → 1 (panel×N + judge + synth) | Level 1 |
| 2 | `[composite]` (coordinator) | Stage detection via `toolset` in messages history | 1 → 1 (planner → executor, one-way) | Level 1 |
| 2 | `[composite]` (decision) | Ability-based via Clef `/decision` API | 1 → 1 | Level 1 |
| 1 | `[models.*]` | Exact / `prefix-*` / `*` catch-all | 1 → 1 (one upstream) | — (sends) |


Level-by-level details and worked request-resolution examples are in
[`docs/reference/routing-and-aliases.md`](./docs/reference/routing-and-aliases.md#routing-hierarchy-logic-levels--details).

## Deployment

**Docker**

```bash
cp docs/getting-started/proxy_config.example.toml proxy_config.toml
#COMMIT=$(git rev-parse --short HEAD)
#docker build --network=host --build-arg VERSION=$COMMIT -t model-proxy-v3:$COMMIT -t model-proxy-v3:latest .
docker build -t model-proxy-v3 .
docker run --network host -p 8788:8788 -v $(pwd)/proxy_config.toml:/app/proxy_config.toml -e LOG_LEVEL=info model-proxy-v3
```

For higher throughput, run several containers behind an nginx reverse proxy that load-balances across them.
Refer to docs/reference/nginx_conf/ for nginx configuration examples.

> **Warning — Reverse proxy / gateway SSE buffering (Nginx, APISIX, OpenResty):**
> By default, Nginx-based gateways (including APISIX and OpenResty) buffer upstream
> responses, which stalls SSE streaming chunks until the buffer fills or the stream
> closes. Model Proxy v3 automatically sends `X-Accel-Buffering: no` on all
> `text/event-stream` responses and flushes SSE headers immediately, so gateways
> that honor `X-Accel-Buffering` will stream without buffering. If your gateway
> ignores or overrides `X-Accel-Buffering` (or enables TCP coalescing), explicitly
> set `proxy_buffering off;`, `tcp_nodelay on;`, and `tcp_nopush off;` — see
> [`docs/getting-started/index.md`](./docs/getting-started/index.md#nginx-config-advice-request--response-buffering).

### npm

The published package ships only the compiled output — `dist/` plus `package.json`,
`README.md`, and `LICENSE` (whitelisted via the `files` field in `package.json`;
`.npmignore` is a backup blocklist). No tests, docs, configs, or source are included.

```bash
# Preview the exact tarball contents (no publish, no side effects):
npm pack --dry-run

# Publish. `prepublishOnly` runs `npm run build` + `npm run test:unit` first,
# so dist/ is always fresh and green in the tarball:
npm publish
```

What the published package gives consumers:

| Field | Value | Meaning |
|---|---|---|
| `main` | `dist/index.js` | ESM entry — the compiled `src/index.ts` fetch handler. |
| `bin` | `model-proxy-v3` → `dist/server.js` | Runnable via `npx model-proxy-v3` or a global install. |
| `files` | `["dist"]` | Only compiled JS is packed. |
| `dependencies` | runtime-only | `typescript` and all agent/test SDKs live in `devDependencies` and are never installed by consumers. |
| `engines` | `node >= 19` | Web Crypto (`crypto.randomUUID()`) requirement. |

Running the published package:

```bash
npx model-proxy-v3                      # or: npm i -g model-proxy-v3 && model-proxy-v3
PORT=8788 model-proxy-v3                # default port is 8788
```

> The server reads `proxy_config.toml` from the **current working directory**;
> when that is absent it falls back to `~/.config/model-proxy-v3/proxy_config.toml`.
> Point it elsewhere with
> `PROXY_CONFIG_PATH=/path/to/proxy_config.toml npx model-proxy-v3`.

### Native single-file binary

```bash
npm run build:native     # -> dist/model-proxy-v3-<host-triple>
dist/model-proxy-v3-<host-triple> --version
# model-proxy-v3@v2.8.6-8th-g529ff1a
```

The version contains the nearest Git tag, the number of commits since that tag,
and the commit ID. Both `npm run build` and `npm run build:native` embed it. The
same `VERSION` value is used by the dashboard, TUI, RPC, startup log, and API
responses. The `VERSION` environment variable overrides it at build time or
runtime; commands that execute the TypeScript source directly default to `dev`.

The output is named `<name>-<host target triple>` (e.g.
`model-proxy-v3-x86_64-apple-darwin`), the same name the Tauri tray's
`externalBin` stages the sidecar under, so it can be copied across unchanged.
On Windows the name carries a `.exe` suffix
(`model-proxy-v3-x86_64-pc-windows-msvc.exe`), appended by `scripts/build-sea.js`
because that is the name Tauri resolves an `externalBin` sidecar to on Windows —
worth knowing before you rename or hand-copy an artifact. Windows builds also
produce `dist/model-proxy-v3-<host-triple>.zip` containing the exe,
`keytar.node`, and `keytar-LICENSE.md`. Keep `keytar.node` beside the exe to use
Windows Credential Vault. A standalone exe without the addon still works, but
warns and falls back to plaintext key storage inside the executable.
The build currently does not re-sign Windows executables after SEA injection, so
Smart App Control may block them; see
[Windows native signing options](./docs/contributing/windows-native-signing-options.md)
for the proposed Azure Artifact Signing and CA/PFX release-signing choices.
If Windows blocks an unsigned executable, you may open **Windows Security →
App & browser control → Smart App Control settings** and change **On** to **Off**.
**Warning:** this reduces protection for all applications, not only this proxy,
and Windows does not let you turn Smart App Control back on through Settings
after turning it off. Prefer a properly signed release where available.
A ready-to-use system tray for this proxy lives in
`git@github.com:qidu/proxy_tray.git`: a Tauri v2 app that stages the binary as
its sidecar and supervises it over the `--rpc` JSON-RPC control channel
(design: [`docs/architecture/design_tauri_tray.md`](./docs/architecture/design_tauri_tray.md)).

`scripts/build-sea.js` bundles the server into one Node SEA executable. The
output *is* a copy of the Node that built it, so that Node must be an official,
self-contained build (nodejs.org, nvm, `actions/setup-node`). Homebrew's is a
thin launcher over a shared `libnode` with SEA compiled out and cannot host one;
the script detects that up front and refuses rather than failing mid-build.

If `npm run build:native` fails on that check, build with an official Node
without touching the system install:

```bash
npx --yes --package=node@22 node scripts/build-sea.js
```

#### Targets built by CI

`.github/workflows/ci.yml` builds one binary per target, each on the standard
GitHub-hosted runner whose host triple it names — a SEA output embeds the Node
that produced it, so no leg can be cross-compiled. The matrix runs on push and on
release; pull requests keep only the ubuntu typecheck/build/test job.

| Runner | Target triple |
| --- | --- |
| `ubuntu-latest` | `x86_64-unknown-linux-gnu` |
| `ubuntu-24.04-arm` | `aarch64-unknown-linux-gnu` |
| `macos-latest` | `aarch64-apple-darwin` |
| `macos-15-intel` | `x86_64-apple-darwin` |
| `windows-latest` | `x86_64-pc-windows-msvc` |
| `windows-11-arm` | `aarch64-pc-windows-msvc` |

The raw Windows outputs end in `.exe`
(`model-proxy-v3-x86_64-pc-windows-msvc.exe`, `model-proxy-v3-aarch64-pc-windows-msvc.exe`),
and their release packages use the corresponding `.zip` names. The workflow
fails a Windows leg if either the exe or ZIP is absent — the exe name check also
proves each runner is the architecture its matrix entry claims. Every target is
uploaded as the artifact `model-proxy-v3-<target triple>`: a binary on macOS and
Linux, or the ZIP on Windows. Publishing a GitHub release attaches all six
packages. Windows CI also extracts the ZIP and verifies Credential Vault
storage, retrieval after an app restart, and test-credential deletion.

These targets are deliberately not built. All three come down to "no runner
produces them, and SEA cannot stand in for one":

- **Universal macOS** (a `lipo` of the two macOS binaries). SEA cannot merge two
  Nodes into one executable.
- **musl Linux** (`x86_64-unknown-linux-musl`, for Alpine). The embedded Node is
  an official glibc build.
- **32-bit** (`linux-armv7l`, `linux-ia32`, `win32-ia32`). `outputName()` in
  `scripts/build-sea.js` maps every non-`arm64` architecture to the 64-bit name,
  so it cannot name these outputs correctly.

### Node response compression headers

The Node server adapter normalizes response headers before writing them to the
client. It removes `content-encoding` and `content-length` because Node `fetch()`
can decode upstream-compressed bodies while leaving the original upstream headers
visible on the `Response`. The previous direct header copy:

```ts
Object.fromEntries(response.headers.entries())
```

could therefore send plain text with a stale `content-encoding: br` / `gzip`
header. Clients such as opencode may then try to decode Brotli by default and
fail to read the response body.


## Auth & Stats Service Protocol

The proxy talks to two optional remote services over plain HTTP: an auth service
(`[remote] auth_server`) that gates admission before routing, and a stats
service (`[remote] record_server`) that collects per-request usage records after
the response. The exact wire-level contract — request/response shapes, forwarded headers,
the `one_time_auth_code` (OTAC) linkage, `auth_with_model` / `auth_with_body` timing, the
auth `targets[]` failover ladder, and how to combine both services in one backend — is
documented in [`docs/architecture/auth-stats-protocol.md`](./docs/architecture/auth-stats-protocol.md).

## Configuration Reference

Most users only need `proxy_config.toml`; optional environment variables tune behavior.
The full field-by-field reference lives in
[`docs/reference/configuration-reference.md`](./docs/reference/configuration-reference.md):

- **TOML sections** — `[general]`, `[models.default]`, `[remote]`,
  `[transforms.*]` / `[transforms.default]`, `[privacy_filter]`, `[models.decision]`,
  `[dashboard]`, `[models.passthrough]`, `[agent_routing]` (opt-in agent-signal
  composite routing; per-alias override via `agent_routing = {...}` inline in the
  composite entry).
- **`[spool]` (opt-in)** — the SSD spool for large request/response bodies and individual SSE
  events, off by default: a body past `threshold_bytes` (1 MiB) is streamed to `dir` instead of
  held in RAM, with §5.4's blob cache and ref layer, §5.9's RAM admission budget and §5.8's
  external uploader on top. Fields, per-path behavior and limits:
  [`docs/getting-started/spool-guide.md`](./docs/getting-started/spool-guide.md) (design:
  [`docs/architecture/plan-ssd-spool-image-request-bodies.md`](./docs/architecture/plan-ssd-spool-image-request-bodies.md)).
- **OS keychain key storage** — `[general] store_key_in_system = true` moves every
  config `api_key` into the OS keychain — macOS Keychain, Windows Credential Vault, Linux
  Secret Service (`gnome-keyring`/KWallet + `libsecret`) — and rewrites each key in
  `proxy_config.toml` to the literal `__STORE_KEY_IN_SYSTEM__` sentinel. The previous
  `STORE_KEY_IN_SYSTEM` spelling remains accepted as a compatibility fallback.
  Where no OS keychain exists (Docker, Cloudflare Workers) the proxy refuses to start.
- **System & toolchain requirements for `store_key_in_system = true`** — the feature needs an OS
  keychain backend at run time; a native toolchain is needed only for the source-build fallback.
  The Windows native ZIP includes keytar's prebuilt addon:

  | Platform | Runtime requirement (OS keychain) | Node build toolchain (node-gyp) |
  |---|---|---|
  | macOS | Keychain Services (built in) | Xcode Command Line Tools (`xcode-select --install`) + Python 3 — only for the source-build fallback |
  | Linux | a Secret Service provider — `gnome-keyring` (or KWallet) daemon running, with `libsecret-1` | `build-essential` (gcc/g++/make) + Python 3 + `libsecret-1-dev` headers — only for the source-build fallback |
  | Windows — `node dist/server.js` | Credential Vault (built in) | Visual Studio Build Tools with the "Desktop development with C++" workload + Python 3 — only for the source-build fallback |
  | Windows — native ZIP | Credential Vault via the included `keytar.node`; running the exe alone falls back to plaintext storage in its file body with a warning | **not needed** — the ZIP contains the prebuilt addon |
- **Environment variables** — core/server (`PORT`, `LOG_LEVEL`, …), config source
  (`PROXY_CONFIG_PATH` / `PROXY_CONFIG_CONSUL` / `PROXY_CONFIG_APOLLO`), token counting &
  upstream, and the privacy-filter / compression / image-encode sidecars.

Also see [`proxy_config.example.toml`](./docs/getting-started/proxy_config.example.toml) and
[`docs/getting-started/README_DETAILS.md`](./docs/getting-started/README_DETAILS.md).

**Config field aliases** — The proxy accepts both canonical and short field names
in different config contexts (e.g., `base_url`/`base`, `upstream_mode`/`mode`,
`api_key`/`key`). The rules differ between `[models.*]` inline tables,
section-level defaults, and `[models.passthrough]` entries. See
[**Config field aliases**](./docs/reference/configuration-reference.md#config-field-aliases)
in the configuration reference for the full mapping tables.

## Testing

The [CI workflow](./.github/workflows/ci.yml) runs dependency installation, typechecking, server and native builds, and unit tests on pushes to `feature/targeting_failover` and pull requests targeting that branch. The build does not check out submodules.

```bash
# Coverage testcases: run from the project root; the runner builds an isolated test config.
node tests/run-integration-tests.js --all

# Agent SDK / provider tests live under ./tests and need the proxy running first.
node tests/multi-agents-test.ts
node tests/multi-agents-composite.ts
npm run test:unit

# Point testcases at a specific proxy / key
PROXY_URL=http://localhost:8788 API_KEY=sk-test node tests/run-integration-tests.js --all
```

- Coverage test cases live in [`tests/integration/`](./tests/integration/README.md); use `node tests/run-integration-tests.js --all` or selected suite indices.
- Agent-SDK and provider tests live in [`tests/`](./tests/README.md).

## Documentation

The [`docs/`](./docs/) folder has deep-dives on specific topics:

- **Sidecar status & config** — `docs/architecture/status_of_sidecars_of_proxy.md` (summary of all sidecars: remote auth, privacy filter, image fetch, tool judge, kompress, coordinator, fusion, composite, schedule, transforms)
- **Tool-judge sidecar** — supports two protocols: legacy sidecar (`/judge`) and Clef decision API (`/decision`, enabled via `use_decision_api = true` in `[tool_judge]`). Two modes: `choice` (per-tool) and `noul` (batch). Laya context limit: per-checkpoint token budget (`max_len`: 512 for `convaiinnovations/laya`, 1,024 for multilingual/typed-decisions) shared by question prefix + state. The proxy uses character caps (2000/600/50) that don't map to tokens; exceeding the budget silently truncates the tool list — later tools vanish from the judge's view. See `docs/architecture/design_tool_judge_sidecar_protocol.md`, Clef schemas at `docs/api/decision/clef-schema-input.json` and `clef-schema-output.json`, and `submodules/laya-mlx/README.md`.
- **Routing & aliases** — `docs/reference/routing-and-aliases.md` (full `[models.*]` / `[composite]` / `[schedule]` / token-limit reference), plus `docs/getting-started/proxy_config.example.toml`, `docs/architecture/routing_refactor.md`, `docs/architecture/routing_config_revision.md`
- **API endpoint details** — `docs/api/api-endpoints.md` (dynamic routing, image I/O across formats, prompt-caching fields, Dashboard JSON API)
- **Configuration guide** — `docs/getting-started/configuration-guide.md` (minimal `proxy_config.toml` walkthrough + thinking/reasoning notes)
- **Configuration reference** — `docs/reference/configuration-reference.md` (all TOML sections + environment variables)
- **Auth & stats protocol** — `docs/architecture/auth-stats-protocol.md` (wire-level contract for the remote auth/stats sidecars)
- **Config loading** — `docs/reference/config_loader.md`
- **Live stats** — `docs/guides/live-stats.md` (TUI/web dashboard, JSONL usage-dump format, startup stats restoration)
- **Thinking / reasoning** — `docs/guides/claude-extended-thinking.md`, `docs/guides/claude-adaptive-thinking.md`
- **API formats** — `docs/api/claude-api-reference.md`, `docs/api/gemini-api-reference.md`, `docs/api/openai-api-reference.md`
- **Fusion & composite design** — `docs/architecture/design_fusion_composite_alias.md`
- **Request/response transform hooks** — `docs/reference/transforms-reference.md` (current reference: hooks, Tier-1 ops, Tier-2 built-ins incl. `restore_client_model_alias`, `[transforms.*]` / `[transforms.default]` config) — plus `docs/architecture/design_request_transform_hooks.md` (original design) and `docs/contributing/implementation_of_request_transform_hooks.md` (implementation log)
- **Agent harness integrations** — [`docs/guides/agents/`](./docs/guides/agents/) (per-agent guides; e.g. [using this proxy as an LLM provider for deepseek-harness](./docs/guides/agents/proxy-as-provider-for-deepseek-harness.md))

## Agent trajectory logging

Enable structured client-boundary trajectory records in `proxy_config.toml`:

```toml
[general]
trajectory = true
```

The proxy appends one JSON object per model response to
`./model_proxy_trajectory.jsonl` (created with mode `0600`). Agent clients should
send a stable session header so requests receive increasing `sequence` values
within that session. Recognized headers, in precedence order, are
`x-agent-session-id`, `x-session-id`, `x-deepseek-harness-session-id`,
`x-opencode-session`, `x-claude-code-session-id`, `x-cursor-session-id`,
`x-hermes-session-id`, `session-id`, `session_id`, `thread-id`, and
`conversation_id`. Header names are case-insensitive. Without a recognized
header, `session_id` is the request ID and `sequence` is `1`.

```json
{"session_id":"agent-run-123","request_id":"req_...","sequence":4,"timestamp":"2026-01-01T00:00:00.000Z","type":"action","request_messages":[],"reasoning":[],"tool_calls":[],"tool_results":[],"assistant_text":"","usage":{},"status":"completed"}
```

`request_messages` and `tool_results` come from the inbound client request before
proxy privacy, compression, or routing transforms. `reasoning`, `tool_calls`,
`assistant_text`, and `usage` come from the already-converted client response;
SSE streams are reassembled while their original bytes pass through unchanged.
Messages, Chat Completions, Responses, Interactions, and Gemini Generate Content
endpoints are supported. Status is the terminal response status where available,
or `completed`, `failed`, or `cancelled`.

The file contains full prompts, tool arguments/results, exposed reasoning, and
responses. Protect it accordingly. This is the model-visible trajectory: hidden
model reasoning and client-side state or tool execution that never returns to the
proxy cannot be recorded.

## Agent sessions (optional)

Two agent implementations are available: **Pi** (the default) and **FreeHand**. Select one with
`--agent-engine pi|freehand` or `AGENT_ENGINE=pi|freehand`. 

(Warning: set a lower token budget for freehand.)

Run one agent task without a TUI by passing a configured model or alias and a prompt. The
command starts the loopback proxy, runs the task in the current directory, streams the
assistant's text reply to stdout, and exits when the task finishes. Diagnostics go to stderr.

```bash
npm run server -- --model smart-coder --prompt "Summarize this project"
npm run server -- --agent-engine freehand --model smart-coder --prompt "Summarize this project"
```

`--prompt` requires `--model`; this one-shot mode cannot be combined with `--tui`, `--rpc`, or
`--acp`. Passing `--model` alone (no `--prompt`) is only valid with `--agent` (or `--acp`): with
`--agent` it preselects that model and skips the interactive model picker. The default budget is
50,000,000 tokens / 100 turns for Pi or 20,000,000 tokens / 30 turns for FreeHand. Headless
mode uses the same tools and safety limits as the selected interactive session below, but
skips model verification and all interactive pickers.

**ACP server (`--acp`):** exposes the proxy's built-in Pi and FreeHand agent sessions over the
[Agent Client Protocol (ACP v1)](https://agentclientprotocol.github.io/typescript-sdk/) using
newline-delimited JSON-RPC on stdin/stdout (all proxy logs go to stderr). Mutually exclusive
with `--rpc`, `--tui`, `--agent`, and `--prompt`; accepts optional `--model` and `--agent-engine`:

```bash
npm run server -- --acp
npm run server -- --acp --model smart-coder --agent-engine freehand
```

Supports `initialize`, `session/options`, `session/new`, `session/set_config_option` (`model`
and `engine`), `session/list`, `session/close`, `session/prompt`, `session/cancel`, and
streaming `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`,
`tool_call`, `tool_call_update`). Closing stdin shuts down the proxy cleanly.

Start an interactive agent session alongside the loopback proxy—useful for exercising the
proxy's routing, quotas, and transforms through a real agent loop without a separate client:

```bash
npm run server -- --agent
npm run server -- --agent --agent-engine freehand
# equivalent Pi invocation:
AGENT=true npm run server
```

`--agent`/`AGENT` and `--tui`/`TUI` are mutually exclusive; if both are set, `AGENT` wins
with a warning. Either flag also enables `--dashboard` (token-stats persistence).

**Shared flow:** pick a working directory (tools are confined to it) → load
`AGENTS.md`/`CLAUDE.md` from that directory → pick a model alias from `proxy_config.toml` →
a verification message confirms it replies → set a token and/or turn budget → enter a task.
After completion, follow-up tasks continue the same conversation. Mid-run input queues as a
follow-up by default; ctrl-s toggles turn-boundary steering. Each run generates a UUID;
loopback requests carry it as `x-agent-session-id`, so verification, follow-ups, and tasks
share one proxy trajectory session. Set `TRAJ=true` to also log the full console transcript to
a private (`0600`), per-session file under `os.tmpdir()`. When either budget limit is reached,
new prompts receive `BUDGET reaches` without starting another model task; blank input or `/q`
exits the exhausted session.

**Pi:** uses [`pi-agent-core`](https://github.com/earendil-works/pi-agent-core), defaults to
`/v1/messages`, and offers the endpoint-schema picker. Its optional skill multi-select loads
global `~/.pi/agent/skills` or project `.pi/skills`; the `skills` CLI can also install skills
on demand. The agent has `read_file`/`write_file`/`bash`, plus `find_skill`/`add_skill` when
that CLI is available (capped at 5 runtime installs/session).

**FreeHand v1:** is a Node behavioral port of FreeHand's minimal loop. It always uses OpenAI
Chat Completions at `/v1/chat/completions`, exposes only `bash` with a model-set `timeout_s`,
and stores an editable provider-native `transcript.json` in a private temporary session
directory. Commands run with `FREEHAND_SESSION` set to that directory. Valid transcript edits
are adopted before the next model call; malformed edits retain the previous context, and an
API-rejected edit restores the last accepted transcript. Pi skills, images, other endpoint
schemas, and restart/resume are not included in v1.

**Logging:** proxy diagnostics (every `console` level, including WARN/ERROR) are shown on a
single dedicated row above the `──` rule rather than written to the terminal directly — a raw
stderr write lands on the row the TUI parked the cursor on, which is the `>` input row, and
would smear across your prompt. Only the newest line is kept: each one replaces the previous,
truncated to the terminal width so it never wraps, and the row takes no space at all until the
first log arrives. Console output goes back to the real stderr when the session ends, so
background/non-agent logging is unaffected.

**Progress:** for both Pi and FreeHand, `·` characters replace the input separator from left to
right in proportion to consumed tokens against the token budget. For example, `167.5k/5m tokens`
fills approximately 3.35% of the available columns. Partial columns round upward, so any token
consumption shows at least one marker. Progress accumulates across follow-ups and stays full at or
above the limit; turn-only budgets keep the plain `─` separator. In-flight tool activity suffixes also use `·`.
The status includes run counts and compact usage, for example
`(FreeHand runs 0 skills, 43 tools, 43 results | 969.6k/10m tokens, 21/30 turns)`. Task-completion
summaries also abbreviate used tokens with `k`, `m`, `b`, or `t`.

**Dependencies:** `pi-agent-core` (bundled) for Pi, and optionally the `skills` CLI
(`npm install skills`) for Pi's dynamic skill-install tools. FreeHand uses Node built-ins and
the same bundled terminal UI; it needs no Python installation or additional package.

**Risks/limits:** ⚠️ no OS-level sandbox — shell commands run with the full privileges of the
user running the server. Tool safety is limited to non-bypassable but simple raw string/regex
checks (not a real shell parser): path confinement to the working directory + `/tmp`, and a
denylist of destructive patterns (`rm -rf`, `kill -9`, `git push --force`, `chmod -R 777`,
piping `curl`/`wget` into a shell). These stop obviously destructive self-inflicted commands,
not an adversarial or sufficiently obfuscated one. Only run agent sessions against working
directories and models you trust. See `src/agent-tools.ts` and `src/freehand-tools.ts` for the
exact checks.

## 🤝 Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Submit a pull request

## Models and Tools
### Models Involved
1. `DeepSeek-R1`, `V3.2`, `V4-Flash`, `V4-Pro`, `V4.1-Flash`
2. `Minimax-M2.6`, `M2.7-highspeed`, `M3`
3. `Kimi-K2.6`, `K2.7-Code`, `K2.8`, `K3`, `K3.1-Pro`
4. `GPT-5.4-Mini`, `GPT-5.4`, `GPT-5.5`, `GPT-5.6`
5. `Gemini-2.5-Flash`, `3.0-Preview`, `3.1-Flash`
6. `Claude-Sonnet-4.5`, `Sonnet-4.6`, `Opus 4.6`, `Opus 4.8`, `Fable 5`
7. `Nemotron-3-Super-120b`, `gpt-oss-120b`, `Nemotron-3-ultra-550b-a55b`
8. `GLM-5.2`, `GLM-5.3`
9. `Qwen3.8-Max`
10. `Grok-4.6`

### Tools Involved
1. `Claude-Code`
2. `Kiro`
3. `Gemini-Cli`
4. `Pi-Coding-Agent`
5. `Codex`
6. `Kimi-Code`
7. `opencode`
8. `model_proxy_v3` (For over 90% of its lifecycle, it functions as a local LLM gateway and continuously improves itself with CC and models.)

## License

This project is licensed under the [MIT License](./LICENSE).
