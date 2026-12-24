# Plan: Agent-Signal Composite Routing (TokenCake-Style Metadata for Target Selection)

> **Status: implemented** (opt-in via `[agent_routing]`). Code: `src/utils/agent-signals.ts`,
> wiring in `src/index.ts` and `src/utils/config-loader.ts`, tests in `tests/unit/agent-signals.test.ts`.
> Sections below note where the implementation differs from the original design. Line numbers
> cited from the pre-implementation tree may have drifted.

## Overview

Use agent-identity and tool-stall signals — the same metadata model the
TokenCake scheduler uses (`agent_type`, `agent_name`, DAG depth,
`critical_path`, tool `kind` + predicted stall duration) — to pick the target
model of a composite alias, aiming at higher throughput and lower perceived
latency than static `share`/`fallback` ordering or prompt-only semantic
routing.

Two signal sources already exist at the proxy boundary:

1. **`x-claude-code-*` gateway hint headers** — `request-class`, `agent-type`,
   `compaction`, `context-compacted`, `prev-tool-durations`, `prompt-id`.
   Today they are **forwarded upstream verbatim but never parsed**
   (`src/utils/routing.ts:345-351`, `src/utils/routing.ts:463-468`; see
   `docs/claude_code_gateway_compliance_review.md:138`).
2. **Request body metadata** — for vLLM/TokenCake upstreams,
   `vllm_xargs.tokencake` (`TokenCakeMetadata` in
   `tokencake/vllm/tokencake/protocol.py`), and the TokenCake lifecycle
   registry's EWMA prediction of tool-stall durations keyed by
   `(agent_type | agent_name, tool kind)`
   (`tokencake/vllm/tokencake/lifecycle.py:154-177`).

## Why these signals help routing

TokenCake's insight is that *who* is calling and *what happens next* are
strong predictors of what a request needs:

| Signal | Routing consequence |
|--------|---------------------|
| `request-class=compaction` / `auxiliary` | Cheap/fast target; quality bar is low, these are summarizers and classifiers |
| `agent-type=Explore` vs `Plan` / main agent | Explore turns are latency-tolerant fan-out; main-thread turns are user-visible |
| `critical_path` / `near_completion` (TokenCake metadata) | Critical-path tail calls dominate end-to-end latency → strongest/fastest target |
| Predicted long tool stall after this turn (`stall_started.estimated_duration_s`, EWMA per tool kind) | The user cannot observe latency until the tool finishes → prefer throughput/cheap target over low-latency target |
| `fanout_width` (+ `prompt-id`) | Deep DAG fan-out = many parallel sibling requests → spread across targets instead of piling onto the primary. (`depth` / `remaining_depth` are parsed but no rule uses them yet.) |
| Context size implied by `in_degree` / join nodes | *Not implemented (future work):* route joins (large composed prompts) only to targets whose context window fits |
| `prev-tool-durations` (`Bash=742;Read=9`) | Ground-truth sample to learn per-tool-kind duration tables — the proxy-side analog of TokenCake's `_learn` EWMA |

Static `share` weights and prompt-text semantic routing (`/decision`) both
ignore all of this: they see one isolated request, not its position in the
agent DAG or the stall that follows it.

## Multi-client coverage: Claude Code, Codex, pi

The signal model is client-agnostic; only the *source* differs. The parser
(§1) is therefore multi-source, and the history key (§3) includes the client
family so one agent's behavior never contaminates another's model choice.

| Signal | Claude Code | Codex | pi |
|--------|-------------|-------|-----|
| Client identity | `x-claude-code-*` headers present | `originator` header (`codex_cli_rs` / `codex_exec` / `codex_vscode` / `codex_desktop`) + `codex_cli_rs/x.y` User-Agent | pi User-Agent + pi-ai provider attribution headers |
| Request class | `x-claude-code-request-class` (`main` / `subagent` / `workflow` / `compaction` / `auxiliary`) | **Derived**: compaction shows up as a compact request or characteristic instructions payload; `originator=codex_exec` marks one-shot automation | Not available (treated as `main`) |
| Agent type | `x-claude-code-agent-type` (`Explore` / `Plan` / …) | Not sent; subagent turns are indistinguishable from main turns | Not sent; subagents are **separate pi processes** — they arrive as unrelated new sessions |
| Tool kinds | Request `tools[]` | Request `tools[]` typed entries (`function`, `local_shell`, `web_search`, `mcp`) | Request `tools[]` |
| Tool durations | `x-claude-code-prev-tool-durations` (measured by client) | **Derived in-proxy**: gap between a response ending in `function_call` items and the next request carrying `function_call_output` on the same `previous_response_id` / `prompt_cache_key` chain | Same in-proxy derivation |
| DAG depth | Not sent | Chain length of `previous_response_id` (turn count) is a usable proxy | Same |

Two consequences:

1. **Derived stall measurement.** For Codex and pi the proxy times tool
   stalls itself: record the timestamp when a streamed response finishes with
   pending tool calls (keyed by `previous_response_id` or
   `prompt_cache_key`), and diff against the next chained request. This
   recreates TokenCake's `stall_started`/`stall_finished` lifecycle without
   any client support, and feeds the same per-tool-kind EWMA table.
2. **Opt-in hints for pi.** pi's extension API allows custom provider
   headers, and pi-subagent already chooses per-task models client-side
   (`"model": "claude-haiku-4-5"`, `"thinking": "off"`). A tiny pi extension
   can emit the same `x-claude-code-*`-compatible hints
   (`request-class=subagent`, `agent-type=<name>`) — documented as a
   bring-your-own-hints option, not required.

Unknown or unclassifiable clients fall through to `requestClass=main` with no
agent type, which maps to today's static ordering.

## Current State

- Composite candidates: `getCompositeRouteCandidates`
  (`src/utils/config-loader.ts:954`) → reordered by
  `orderCompositeCandidatesForRuntimeShare` (`src/index.ts:164`) → attempt loop
  (`src/index.ts:1909`+).
- Decision API path: `resolveCompositeWithDecision`
  (`src/utils/config-loader.ts:1010`) builds `DecisionRequestContext`
  (prompt, recent user messages, recent tool calls, tools) and asks a Clef
  `/decision` model to pick a target. Fail-open to static ordering.
- Per-model timing stats already collected:
  `getRequestModelTimingStatsDesc` (`src/utils/dashboard-stats.ts:1726`).
- `x-claude-code-*` headers pass through untouched.

## Target Architecture

```
Request
  │
  ├─► parse agent signals (headers + body metadata)      [NEW]
  │       request-class, agent-type, prev-tool-durations,
  │       vllm_xargs.tokencake fields
  │
  ├─► deterministic pre-order (rule table)               [NEW, cheap]
  │       compaction/auxiliary → cheap targets
  │       critical-path tail   → fast/strong targets
  │       long predicted stall → throughput targets
  │
  ├─► resolveCompositeWithDecision (existing, optional)
  │       state enriched with parsed signals
  │
  ├─► orderCompositeCandidatesForRuntimeShare (existing)
  │
  ▼
attempt loop (existing)  →  record outcome per (agent_type, model)  [NEW]
```

Pre-ordering only *reorders* candidates; the attempt loop, token limits, and
fallback behavior are unchanged. Every stage fails open to the current
ordering.

## Implementation Plan

### 1. Signal parser: `src/utils/agent-signals.ts` (NEW)

```typescript
export type ClientFamily = 'claude-code' | 'codex' | 'pi' | 'unknown';

export interface AgentSignals {
  client: ClientFamily;
  requestClass?: 'main' | 'subagent' | 'workflow' | 'compaction' | 'auxiliary';
  agentType?: string;                    // Explore | Plan | custom | ...
  isCompaction: boolean;
  contextCompacted: boolean;
  prevToolDurations: Array<{ name: string; ms: number }>;  // ≤32 entries
  promptId?: string;
  // Derived in-proxy (Codex / pi): conversation key + turn depth + stall timing
  conversationKey?: string;              // previous_response_id chain / prompt_cache_key
  turnDepth?: number;
  predictedStallS?: number;              // client hint, or EWMA table lookup
  // TokenCake body metadata (vllm_xargs.tokencake), all optional:
  agentName?: string;
  depth?: number;
  remainingDepth?: number;
  criticalPath?: boolean;
  nearCompletion?: boolean;
  fanoutWidth?: number;
}

export function parseAgentSignals(
  request: Request,
  body: unknown,
  opts?: { requestId?: string; logger?: Logger },   // for warn logs on skipped headers
): AgentSignals;
```

- Detect client family first: `x-claude-code-request-class` → Claude Code;
  `originator` / `codex_cli_rs` User-Agent → Codex; pi User-Agent / pi-ai
  attribution headers → pi; else `unknown`.
- Parse `x-claude-code-*` headers (percent-decoded `<name>=<ms>;...`, cap 32
  entries / 4 KB per the gateway spec in
  `docs/api/llm-gateway-protocol-for-claude-code.md:149-156`).
- Read `body.vllm_xargs.tokencake` when the alias targets a TokenCake-enabled
  vLLM upstream. Absent fields are fine; this is additive.
- For Codex/pi bodies, extract `conversationKey` (`previous_response_id` →
  root of the chain, else `prompt_cache_key`) and count chain length as
  `turnDepth`.
- Malformed header → skip that header, never reject the request (Fail Loud:
  `logger.warn` with requestId, count skipped parses).

### 2. Deterministic pre-order: `reorderCandidatesForAgentSignals`

Pure function, no I/O:

```typescript
export function reorderCandidatesForAgentSignals(
  signals: AgentSignals,
  candidates: CompositeRouteCandidate[],
  history: AgentModelHistory,          // see §3
  opts?: { stallThresholdS?: number },
): { candidates: CompositeRouteCandidate[]; rule: string | null };   // rule = name of the matching rule
```

Rules (first match wins, applied as stable re-sort, ties keep current order):

1. `requestClass` is `compaction`/`auxiliary` → candidates whose
   `targetConfig.ability` marks them cheap/fast first.
2. `criticalPath` or `nearCompletion` → sort by historical decode latency
   (§3), fastest first.
3. `predictedStallS >= stall_threshold_s` (default 2s) → sort by historical
   throughput (highest first); targets without throughput history fall back to the
   cheap/fast `ability` hints — latency is hidden behind the stall.
4. `fanoutWidth > 1` → rotate the first candidate across siblings
   (round-robin keyed by `promptId`) to spread burst load.
5. Otherwise unchanged.

The rule table is data, not code: one array of `{ when, order }` predicates so
it is easy to audit and extend (`AGENT_ROUTING_RULES`).

Notes:

- Rules re-sort every candidate, including a `primary` target; a `primary`
  therefore only fixes the *static* order, not the agent-signal order.
- "Cheap/fast" means the target's `ability` text contains one of: `cheap`, `fast`,
  `low-latency`, `low cost`, `small`, `haiku`, `flash`, `mini`, `lite`.
- Aliases with fewer than 2 candidates are never reordered.

### 3. Outcome history: `AgentModelHistory` (in-memory, like `dashboard-stats`)

EWMA per `(client, agentType | requestClass, toolKind?, model)`:

```typescript
interface AgentModelSample { totalMs: number; tokensOut: number; ok: boolean; }
```

- Update in the composite attempt loop. Latency is recorded when the response
  **body finishes** (`wrapResponseOnBodyEnd`), not at the headers, so streams are
  timed correctly and the derived stall starts at the true end of the response.
  A returned non-OK response, or a stream error, counts as `ok=false`; a client
  cancel records nothing. Output tokens come from the usage the proxy already extracts (JSON body or SSE stream); if the upstream reports none, no throughput sample is added. Time-to-first-token is deliberately **not** recorded: no rule consumes it, and the attempt loop only observes response headers, not the first token. Add a `ttftMs` field together with a rule that needs it (a headers-time proxy is the cheapest source).
- For Codex/pi, additionally record the derived tool-stall sample (response
  end → next chained request) into the per-`(client, toolKind)` duration
  table — the same table Claude Code's `prevToolDurations` feeds.
- EWMA `alpha = 0.5` and history cap (4096 keys) mirror TokenCake's
  `LifecycleRegistry._learn` — proven shape, trivially reviewable.
- `predictedStallS` resolution order: client-supplied estimate → per-tool-kind
  table value → none (same blending as TokenCake `_predict`: when both exist,
  50/50).
- Not persisted in v1; cold start = neutral ordering (fail-open).

### 4. Integration point (`src/index.ts`)

Signals are parsed **before** `resolveCompositeWithDecision` (so the decision
state can use them); the pre-order runs **after** it (including its static
fallback) and before `orderCompositeCandidatesForRuntimeShare`. Both steps are
gated by `resolveAgentRoutingConfig(alias)` and wrapped in try/catch that logs an
error and keeps the static order:

```typescript
if (agentRouting.enabled) {
  compositeAgentSignals = parseAgentSignals(request, body, { requestId, logger });
  decisionContext.agentSignals = compositeAgentSignals;
}
let compositeCandidates = await resolveCompositeWithDecision(...);
// ...
recordAgentSignalSamples(signals, history);
const { candidates, rule } = reorderCandidatesForAgentSignals(signals, compositeCandidates, history, { stallThresholdS });
```

Coordinator aliases (`_coordCandidate`) bypass share/fallback ordering and are not affected.
If the primary's effective share has decayed, `orderCompositeCandidatesForRuntimeShare` runs
after the agent pre-order and may move a different candidate first.

Also pass `signals` into `DecisionRequestContext` so the `/decision` state
(`buildDecisionState`, `src/utils/config-loader.ts:1098`) can include
`request-class`/`agent-type`/predicted stall when the alias has decision
routing enabled — the semantic router currently sees none of it.

### 5. Config

```toml
[agent_routing]
enabled = true
stall_threshold_s = 2.0

# per-alias opt-out (inline, like decision/fusion_options — this parser does
# not support [composite."<alias>".agent_routing] nested headers):
[composite]
"code-selector" = {big = {primary = true}, agent_routing = {enabled = false}}
```

`stall_threshold_s` must be a finite number `>= 0` in both the global and the inline
per-alias form; invalid values are ignored. The per-alias `agent_routing` key is not
dashboard-editable but is preserved on dashboard saves.

Default: disabled (`enabled = false`), matching the project's convention that
new routing behavior is opt-in.

### 6. Observability

- `logger.debug`: `[agent-routing] req=… class=subagent agent=Explore stall=12s chose=codesmall rule=stall-throughput`
  (rule names: `aux-cheap`, `critical-fast`, `stall-throughput`, `fanout-rotate`)
- Counter of parsed vs skipped headers; histogram of reorder rule hits per
  alias (dashboard-stats).
- Expose `AgentModelHistory` snapshot on the dashboard next to the existing
  per-model timing stats.

## Error Handling

| Failure | Behavior |
|---------|----------|
| Malformed `x-claude-code-*` header | Skip header, warn, static order |
| No history (cold start) | Static order |
| `vllm_xargs.tokencake` invalid | Ignore body metadata, use headers only |
| History/map at cap | Evict oldest (LRU), count eviction |
| Exception in signal parsing or reorder | Log error, keep static order |

No failure mode rejects or delays the client request.

## Testing Strategy

- **Unit** (`tests/unit/agent-signals.test.ts`): header parsing
  (valid, malformed, oversized, percent-encoded), client-family detection
  (Claude Code / Codex originator / pi User-Agent / unknown), Codex body
  chaining (`previous_response_id`, `prompt_cache_key`), body metadata
  extraction, each reorder rule, tie-breaking stability, cold-start
  neutrality.
- **Integration**: alias with two fake upstreams; assert
  `request-class=compaction` picks the cheap target, `critical_path` picks the
  fast target, a Codex-shaped request (originator header, chained
  `previous_response_id`) gets a derived stall recorded, and absence of
  signals reproduces today's order exactly.
- **Regression**: existing composite routing tests must pass unchanged with
  `agent_routing.enabled = false` (the default).

## Rollout

Steps 1–4 are done; step 5 (benchmark evaluation) is not.

1. `agent-signals.ts` parser + tests (no behavior change).
2. History recorder wired into attempt loop (recording only).
3. Reorder rules behind `agent_routing.enabled`.
4. Optional `/decision` state enrichment.
5. Evaluate against the TokenCake DAG benchmark
   (`tokencake/tools/tokencake_experiments`), which emits exactly this
   metadata (agent types, tool kinds, stall estimates) and measures
   end-to-end DAG latency — a direct A/B harness for this feature.

## Risks & Mitigations

| Risk | Mitigation |
|------|------------|
| Wrong demotion of a user-visible turn | Rules only reorder, never drop; fallback loop still tries every candidate |
| Client misidentification (spoofed `originator`/User-Agent) | Family only scopes the history key and enables derived signals; worst case is neutral ordering, never a wrong hard route |
| Codex compact-detection heuristic misfires | Treat compaction class as a soft hint with the same fail-open rules; count hits for review |
| History poisoning by outliers | EWMA + bounded table; `ok=false` samples excluded from latency means |
| Header spec drift | Parser is tolerant; unknown request-classes fall through to static order |
| Added complexity in hot path | Parser is O(headers), history O(1) lookup; no I/O added |

## Relation to Existing Plans

| | `plan-dynamic-composite-alias.md` (`/decision`) | This plan |
|---|---|---|
| Signal | Prompt text + abilities | Agent identity, DAG position, tool stalls |
| Cost per request | Extra model call (50–200ms) | None (in-process) |
| Fails open to | Static order | Static order |

They compose: deterministic rules first, `/decision` as tie-breaker for
`main`-class turns where semantics matter most.
