# Proposal: Extend Tier-1 Transform Ops with `map_enum` and `copy`

Status: **Proposal** (design & tradeoff analysis — no code changed)  
Related: [`design_request_transform_hooks.md`](./design_request_transform_hooks.md), [`../reference/transforms-reference.md`](../reference/transforms-reference.md)

---

## 1. Context & Motivation

`model_proxy_v3` uses a two-tier transform engine (`src/utils/request-transform.ts`, configured via `[transforms.*]` in `proxy_config.toml`):

- **Tier 1 (generic ops)**: shallow field rewrites (`rename`, `set`, `default`, `remove`, `map_value`) over top-level fields, `messages[role=X].<field>`, and `$response.<field>`.
- **Tier 2 (named built-ins)**: TypeScript functions for deep/structural or cross-message logic (11 built-ins today).

When evaluating an external JSON profile-style DSL (e.g., for normalizing Kimi K3 `reasoning_effort` from `thinking.effort` and remapping unsupported enum values):

```json
{
  "schema_version": 2,
  "profile_id": "openai-chat-kimi-k3-reasoning-effort-passthrough",
  "version": 0,
  "input_schema": "openai.chat.snapshot.v1",
  "upstream_protocol": "provider.openai.chat.completions.v1",
  "adapter_id": "openai_compatible.chat",
  "request": {
    "body_rules": [
      { "target": "reasoning_effort", "op": "delete" },
      { "target": "reasoning_effort", "op": "copy", "from": "$.input.openai.reasoning_effort", "if_present": true },
      {
        "target": "reasoning_effort",
        "op": "copy",
        "from": "$.input.openai.thinking.effort",
        "if_present": true,
        "when": { "path": "$.input.openai.thinking.effort", "in": ["low", "high", "max"] }
      },
      {
        "target": "reasoning_effort",
        "op": "map_enum",
        "from": "$.body.reasoning_effort",
        "mapping": { "disable": "none", "medium": "high" },
        "if_present": true,
        "when": { "path": "$.body.reasoning_effort", "in": ["medium", "disable"] }
      }
    ]
  }
}
```

two conclusions emerge:

1. **Do not adopt the full JSON profile DSL wholesale.** For hand-edited `proxy_config.toml` users it adds heavy ceremony (~38 lines + 6 metadata headers + imperative rule ordering for one parameter), introduces a second config format, and still cannot replace almost any of our existing Tier-2 built-ins.
2. **Cherry-pick the two primitives that actually close the gap** — `map_enum` and `copy` — if/when `model_proxy_v3` needs config-only parameter normalization across multiple OpenAI-compatible upstreams (Kimi, Qwen, DeepSeek, GLM, MiniMax).

---

## 2. Comparison: Current Two-Tier TOML vs. JSON Profile DSL

| Dimension | Current `model_proxy_v3` (`[transforms.*]` TOML) | JSON Profile DSL |
|---|---|---|
| **Mental model** | 5 lifecycle hooks (`request_ingress` → `response_egress`) + 2 tiers (shallow ops + TS built-ins) | Ordered rule list over two explicit roots: immutable `$.input.<proto>.*` snapshot + mutable `$.body.*` |
| **Schema binding** | Single `schema` per set (4 values) | Versioned tuple (`schema_version`, `input_schema`, `upstream_protocol`, `adapter_id`) |
| **Path depth** | Strictly shallow (`field`, `messages[role=X].field`, `$response.field`) | Dotted JSONPath reads (`$.input.openai.thinking.effort`) |
| **Ops** | `rename`, `set`, `default`, `remove`, `map_value` (1-to-1) | `delete`, `copy` (`if_present`), `map_enum` (many-to-many), `when: { path, in }` |
| **Pre-conversion visibility** | Lost after format conversion (`before_upstream` only sees upstream body) | Preserved via `$.input.*` |
| **Best suited for** | Self-hosted operator hand-editing `proxy_config.toml` | Versioned provider-profile registry / UI-generated configs |

### Audit of Existing Tier-2 Built-ins Against a Field-Rule DSL

Out of the 11 built-ins currently in `src/utils/request-transform.ts`, **9 are algorithmic/structural** and should remain TypeScript built-ins regardless of Tier-1 DSL expressiveness:

| Built-in | Fits a field-rule DSL? | Reason |
|---|---|---|
| `restore_client_model_alias` | Yes (with `$input.model` + response rules) | Single-field copy (`$input.model` → `model`). |
| `filter_anthropic_beta` | Partially | Already data-driven via `anthropic_beta_map`, but parses a comma-separated header list rather than a JSON scalar. |
| `lowercase_tool_schema_types` | **No** | Recursive tree walk over JSON Schema (`properties`, `items`, `anyOf`/`oneOf`/`allOf`). |
| `recover_tool_message_name` | **No** | Cross-message join (`assistant.tool_calls[].id` → `tool.tool_call_id`). |
| `inject_missing_tool_results` | **No** | Stateful multi-message reordering, merging, and synthetic block injection. |
| `strip_fresh_thinking` | **No** | Existential scan across `messages[].content[].type == "thinking"`. |
| `inject_missing_thinking_block` | **No** | Per-message array predicate (`has tool_use && !has thinking`) + `unshift`. |
| `ensure_trailing_user_message` | **No** | `while`-loop popping trailing non-`user` messages. |
| `ensure_tool_config_cache_ttl` | **No** | First-match search in `system[]`, caller-wins check, plus body key-order rebuild after `tools`. |
| `assemble_sse_chunks` | **No** | Streaming SSE state machine and delta accumulation. |
| `project_program_to_node_tool` | **No** | Conditional item projection, `JSON.stringify` packing, tool declaration check, and warning log. |

---

## 3. Proposed Tier-1 Ops

### 3.1 `map_enum`

Maps multiple scalar values on a shallow target path in a single op, replacing N chained `map_value` rules.

**TypeScript type (`src/utils/config-loader.ts`):**
```ts
| {
    op: 'map_enum';
    path: string;
    mapping: Record<string, unknown>;
    when_sibling?: string;
  }
```

**Semantics:**
- Targets the same walkable paths as `map_value` (top-level, `messages[role=X].<field>`, `$response.<field>`).
- If `when_sibling` is set and absent on the target object → no-op.
- If `obj[field]` is absent or not an own key of `mapping` → **no-op** (implicit `if_present` and `when_in`, avoiding redundant `when` clauses).
- Otherwise sets `obj[field] = mapping[String(obj[field])]`.

**Examples:**
```toml
[transforms.provider_enum_norm]
schema = "openai-completions"
before_upstream.ops = [
  # Collapse unsupported reasoning_effort tiers in one op
  { op = "map_enum", path = "reasoning_effort", mapping = { minimal = "low", medium = "high", xhigh = "high", disable = "none" } },

  # Normalize service_tier values
  { op = "map_enum", path = "service_tier", mapping = { flex = "default", priority = "auto" } },

  # Works on role-filtered message fields with when_sibling
  { op = "map_enum", path = "messages[role=assistant].content", when_sibling = "tool_calls", mapping = { "" = null, " " = null } },
]
```

### 3.2 `copy`

Reads a nested scalar via a read-only dotted path (`from`) and writes it to a shallow target (`path`). Still shallow on write — no array wildcards, no nested writes, no cross-message joins.

**TypeScript type (`src/utils/config-loader.ts`):**
```ts
| {
    op: 'copy';
    from: string;
    path: string;
    when_in?: unknown[];
    overwrite?: boolean; // default true
  }
```

**Semantics:**
- Walks `from.split('.')` through plain objects on `body`. If any intermediate segment is missing or non-object, or the leaf is `undefined` → **no-op** (implicit `if_present: true`).
- If `when_in` is provided and does not include the read value → **no-op**.
- If `overwrite === false` and `path` is already present (not `undefined`) on `body` → **no-op** (acts like `default` sourced from another field).
- Writes the value to shallow `path` (validated by `SCHEMA_PATHS` + `isPathWalkable`).

**Examples:**
```toml
[transforms.reasoning_bridge]
schema = "openai-completions"
before_upstream.ops = [
  # Unconditional copy when present
  { op = "copy", from = "reasoning.effort", path = "reasoning_effort" },

  # Conditional copy: only when source value is in allowlist
  { op = "copy", from = "thinking.effort", path = "reasoning_effort", when_in = ["low", "medium", "high"] },

  # Fallback copy without clobbering an explicit target value
  { op = "copy", from = "thinking.effort", path = "reasoning_effort", overwrite = false },

  # Strip wrapper field if upstream rejects it
  { op = "remove", path = "thinking" },
]
```

### 3.3 Worked Example: Kimi K3 `reasoning_effort`

Rewriting the motivating 38-line JSON profile in `model_proxy_v3` TOML:

```toml
[transforms.kimi_k3_reasoning_effort]
schema = "openai-completions"
before_upstream.ops = [
  { op = "copy", from = "thinking.effort", path = "reasoning_effort", when_in = ["low", "high", "max"] },
  { op = "map_enum", path = "reasoning_effort", mapping = { disable = "none", medium = "high" } },
]
```

| Input body | After `copy` | After `map_enum` |
|---|---|---|
| `{ "reasoning_effort": "medium" }` | `{ "reasoning_effort": "medium" }` | `{ "reasoning_effort": "high" }` |
| `{ "reasoning_effort": "disable" }` | `{ "reasoning_effort": "disable" }` | `{ "reasoning_effort": "none" }` |
| `{ "thinking": { "effort": "max" } }` | `{ "thinking": { "effort": "max" }, "reasoning_effort": "max" }` | `{ "thinking": { "effort": "max" }, "reasoning_effort": "max" }` |
| `{ "thinking": { "effort": "minimal" } }` | unchanged (`"minimal"` not in `when_in`) | unchanged |

### 3.4 Deferred Extension: `$input.*` Read-Only Snapshot

If a future provider quirk requires `before_upstream` to read a client field that the format converter already dropped, `copy.from` could later recognize an `$input.` prefix backed by a pre-conversion snapshot on `HookContext`. This is **out of scope** for this proposal to avoid per-request cloning overhead until a concrete case requires it (today `before_conversion` already sees the pre-conversion client body).

---

## 4. Required Parser, Validator & Serializer Changes

1. **Parser (`parseTransformOpsInline` in `src/utils/config-loader.ts`)**:
   - Currently splits op tables with a non-quote-aware `{`/`}` counter and extracts fields via a flat regex `/(\w+)\s*=\s*"([^"]*)"/g` plus a `to = null` special case (`src/utils/config-loader.ts:1658-1706`).
   - Must be replaced with a small quote-aware balanced inline-value parser supporting:
     - strings (with `\"` escape handling), bare booleans (`true`/`false`), numbers, `null` (if retained),
     - nested string/scalar arrays (`when_in = [...]`),
     - nested inline tables (`mapping = { ... }`).
   - Strip `#` comments per physical line inside the multi-line `[` accumulator (`src/utils/config-loader.ts:3470-3480`) before collapsing to a logical line.
   - Surface malformed ops / unknown `op` names into `_validationErrors` instead of silently skipping them (`if (!op || !path) continue`).

2. **Validator (`validateTransformSet` in `src/utils/config-loader.ts`)**:
   - `map_enum`: validate `op.path` with `SCHEMA_PATHS` + `isPathWalkable`, and verify `op.mapping` is a non-empty plain object.
   - `copy`: validate `op.path` with `SCHEMA_PATHS` + `isPathWalkable`, verify `op.from` is a non-empty dotted identifier path (no `[` / wildcards), and apply the chosen `from` validation policy (see Open Decision 1).

3. **Serializer (`serializeTransformOp` in `src/utils/config-loader.ts`)**:
   - Emit deterministic TOML inline tables for `map_enum` and `copy` so `serializeProxyConfigToml` → `parseSimpleToml` round-trips cleanly and passes the integrity check (`src/utils/config-loader.ts:5445-5461`).

4. **Engine (`applyOpToBody` / `applyOpToObject` in `src/utils/request-transform.ts`)**:
   - Add `case 'map_enum'` in `applyOpToObject`.
   - Handle `op.op === 'copy'` in `applyOpToBody` (dotted read from `body`, shallow write via `applyOpToObject` / top-level assignment).

---

## 5. Tradeoffs: Benefits vs. What Is Lost

### Benefits
- **Zero-code rollout for parameter/enum quirks**: New OpenAI-compatible provider parameter mappings stay in `proxy_config.toml` instead of growing `BuiltinName` and cutting releases.
- **Compact, readable configs**: Replaces multi-op chains (`map_value` × N) and verbose JSON profiles with 1–2 lines of TOML.
- **Fixes existing Tier-1 parser bugs as a byproduct**: Unquoted booleans/numbers on `set`/`default` (e.g. `value = false`), quoted values containing `}` or `,`, and `#` comments inside multi-line `.ops = [...]` blocks all start working reliably.
- **Zero new runtime dependencies**: Compatible with Cloudflare Workers and Node SEA builds (`package.json` stays lean).
- **100% backwards-compatible**: All existing ops (`rename`, `set`, `default`, `remove`, `map_value`) keep working unchanged.

### Costs & What Is Lost
- **Weakened load-time "Fail Loud" on `copy.from` (primary cost)**:
  - Whitelisting every possible nested path in `SCHEMA_PATHS` creates ongoing maintenance overhead.
  - Validating only the root key (or skipping `from`) means a typo like `from = "thinking.effrot"` silently becomes a runtime no-op.
- **Custom TOML parser & serializer surface grows**:
  - `parseTransformOpsInline` grows from ~45 lines to ~150 lines of custom inline-value parsing that must remain strictly round-trip-symmetric with `serializeTransformOp`.
- **Standard TOML tension around `null`**:
  - TOML has no `null` scalar. `map_value` already allows non-standard `to = null`, while `anthropic_beta_map` maps `""` → `null`. Extending `null` into nested `mapping = { "" = null }` moves `proxy_config.toml` further from standard TOML linters/editors.
- **Silent-drop risk if parse errors aren't plumbed**:
  - Richer nested op syntax makes typos (`map = {...}` instead of `mapping = {...}`) much easier to write; silent skipping would violate Fail Loud unless parse errors are collected into `_validationErrors`.
- **Less crisp Tier-1 / Tier-2 mental boundary**:
  - Today: *"Tier-1 = flat shallow fields; Tier-2 = anything nested or cross-message."*
  - After: *"Dotted paths work in `copy.from`, but not in `path`, and not in `rename`/`set`/`remove`."*
- **Still does not recover converter-dropped fields in `before_upstream`**:
  - Without an `$input.*` snapshot, `copy` must run at `before_conversion` if the converter strips the source field.

---

## 6. Open Decisions Before Implementation

1. **`copy.from` validation policy**:
   - *(Recommended)* Validate the **root segment** (`from.split('.')[0]`) against `SCHEMA_PATHS[set.schema]` and reject brackets/empty segments. Balances Fail-Loud against maintenance cost.
   - *Alternative*: Maintain an explicit nested-path allowlist per schema in `SCHEMA_PATHS`.
2. **`null` value syntax in `map_enum.mapping`**:
   - *Option A*: Allow bare `null` (consistent with existing `map_value`'s `to = null`, non-standard TOML).
   - *Option B*: Require a sentinel or disallow `null` in `map_enum` and keep `map_value` for `"" → null` (preserves standard TOML inline tables).
3. **When to build**:
   - **Implement** if multiple upcoming providers (Kimi, Qwen, GLM, MiniMax, etc.) need config-only parameter/enum normalization.
   - **Defer** if only 1–2 routes need it — a ~15-line Tier-2 built-in is simpler, fully type-checked, and carries zero parser risk.

---

## Appendix: Unrelated Hygiene Issues Spotted During Audit

While auditing `transforms` config across docs and source for this proposal, the following existing discrepancies were noted (separate from `map_enum`/`copy`):

1. **Sector-default `transforms` is not parsed**: Documented in `docs/reference/transforms-reference.md` and read in `resolveModelRouteFromEntry` (`src/utils/config-loader.ts:803`), but `parseSimpleToml` (`src/utils/config-loader.ts:3648-3662`) only stores `upstream_mode`, `base_url`, and `api_key` on `[models.*]` categories and ignores `transforms = "..."`.
2. **Built-in reference doc drift**: `assemble_sse_chunks` is undocumented in both reference docs; `strip_fresh_thinking` and `inject_missing_thinking_block` are missing from `transforms-reference.md`; `ensure_trailing_user_message`, `restore_client_model_alias`, and `project_program_to_node_tool` are missing from `configuration-reference.md`.
3. **`request_ingress` timing doc drift**: `transforms-reference.md` states `request_ingress` runs pre-routing with no `route`/`upstreamMode`, whereas `src/index.ts:2568-2605` runs it inside `runAttempt` post-routing with `route` and `upstreamMode` populated.
