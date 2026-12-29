# How to Distinguish `open-responses` from `openai-responses` Request Bodies

Aligned with `docs/api/openai-response-methods-create.md` and `submodules/openresponses/schema/*.tsp`.

## 1. Request Inspection Pipeline
Run these checks in order on the parsed JSON request body to classify the schema:

1. **Check `tools[].type` and `input[].type` for Slug Prefixes (`*:*`):**
   * **Open Responses:** Any tool in `tools[]` or item in `input[]` (when `input` is an array) uses a colon-separated provider slug `<slug>:<type>` (e.g., `acme:custom_document_search`, `openai:web_search`, `anthropic:bash`, `acme:search_result`, `openai:web_search_call`). OpenAI Responses never defines `<slug>:<type>` syntax anywhere in `tools[]` or `input[]`, so this is an unambiguous Open Responses signal.
2. **Check `tools[].type` for Unprefixed OpenAI Built-In Tools:**
   * **OpenAI Responses:** Unprefixed built-in/proprietary tool types defined in `docs/api/openai-response-methods-create.md`: `file_search`, `computer`, `computer_use_preview`, `computer_use`, `web_search`, `web_search_2025_08_26`, `web_search_preview`, `web_search_preview_2025_03_11`, `mcp`, `code_interpreter`, `programmatic_tool_calling`, `image_generation`, `local_shell`, `shell`, `custom`, `namespace`, `tool_search`, `apply_patch`.
3. **Check `input[].type` for Unprefixed OpenAI Proprietary Items** *(only if `input` is an array)*:
   * **OpenAI Responses:** Unprefixed proprietary item types defined in `docs/api/openai-response-methods-create.md`: `file_search_call`, `computer_call`, `computer_call_output`, `web_search_call`, `tool_search_call`, `tool_search_output`, `additional_tools`, `configuration_update`, `image_generation_call`, `code_interpreter_call`, `local_shell_call`, `local_shell_call_output`, `shell_call`, `shell_call_output`, `apply_patch_call`, `apply_patch_call_output`, `mcp_list_tools`, `mcp_approval_request`, `mcp_approval_response`, `mcp_call`, `custom_tool_call`, `custom_tool_call_output`, `compaction_trigger`, `program`, `program_output`.
   * **Dual-Compatible (shared by both specs):** `message`, `function_call`, `function_call_output`, `reasoning` (including optional `content: [{ type: "reasoning_text", text }]`, which `openai-response-methods-create.md` explicitly allows on `input[]`), `compaction`, and `item_reference`.
4. **Check Proprietary Top-Level Parameters:**
   * **OpenAI Responses:** Includes OpenAI-specific fields such as `include` (e.g., `["reasoning.encrypted_content"]`), `conversation`, or `prompt`.
5. **Fallback:**
   * **Dual-Compatible:** None of the above signals matched (standard `message`, `function`, `reasoning`, `compaction`, `item_reference` only).

*(Note: For WebSocket `response.create` frames, enforce schema validation by rejecting HTTP/SSE-only fields like `stream`, `stream_options`, and `background`.)*

## 2. Decision Matrix

| Signal Detected | Target Spec | Gateway Action |
| :--- | :--- | :--- |
| `tools[].type` or `input[].type` matches `*:*` | **Open Responses** | Route to Open Responses-compliant backend/aggregator (or canonicalize `openai:` slugs when forwarding to an `openai-responses` upstream and reshape the response back to Open Responses). |
| `tools[].type` is an unprefixed OpenAI built-in (`file_search`, `web_search_preview`, `shell`, `apply_patch`, etc.) | **OpenAI Responses** | Route directly to OpenAI (or translate hosted tools). |
| `input[].type` is an unprefixed OpenAI proprietary item (`computer_call`, `local_shell_call`, `shell_call`, `custom_tool_call`, etc.) | **OpenAI Responses** | Route directly to OpenAI (or translate supported items). |
| Top-level `include`, `conversation`, or `prompt` present | **OpenAI Responses** | Route directly to OpenAI. |
| None of the above (standard `message` / `function` / `reasoning` / `compaction` / `item_reference` only) | **Dual-Compatible** | Route to either backend based on `model` or load-balancing rules with no rewriting. |
