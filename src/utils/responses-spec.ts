/**
 * Spec detection, request canonicalization, and response shaping for the
 * `/v1/responses` endpoint (`openai-responses` vs `open-responses` vs
 * `dual-compatible`).
 *
 * Detection follows `docs/api/review-responses-v2.md` (verified against
 * `docs/api/openai-response-methods-create.md` and `submodules/openresponses/schema/*.tsp`):
 *   1. `tools[].type` or `input[].type` matches `<slug>:<type>` → `open-responses`
 *      (OpenAI Responses never uses colon-prefixed types).
 *   2. `tools[].type` is an unprefixed OpenAI built-in tool → `openai-responses`.
 *   3. `input[].type` is an unprefixed OpenAI proprietary item → `openai-responses`
 *      (`message`, `function_call`, `function_call_output`, `reasoning`,
 *      `compaction`, and `item_reference` are shared/dual-compatible).
 *   4. Top-level OpenAI proprietary parameters (`include`, `conversation`,
 *      `prompt`) → `openai-responses`.
 *   5. Neutral / standard payloads return `dual-compatible` (no rewriting).
 *
 * Only used by `/v1/responses` (`src/handlers/responses.ts`). `/passthrough/*`
 * deliberately performs no detection or body rewriting.
 */

export type ResponsesSpec = 'openai-responses' | 'open-responses' | 'dual-compatible';

const SLUG_PREFIXED_TYPE_RE = /^[a-z0-9][a-z0-9_-]*:[^\s:]+$/i;
const OPENAI_SLUG_PREFIX = 'openai:';

const OPENAI_BUILTIN_TOOL_TYPES = new Set([
  'web_search_preview',
  'web_search_preview_2025_03_11',
  'web_search',
  'web_search_2025_08_26',
  'file_search',
  'code_interpreter',
  'computer',
  'computer_use_preview',
  'computer_use',
  'image_generation',
  'mcp',
  'local_shell',
  'shell',
  'apply_patch',
  'programmatic_tool_calling',
  'custom',
  'namespace',
  'tool_search',
]);

const OPENAI_PROPRIETARY_INPUT_ITEM_TYPES = new Set([
  'computer_call',
  'computer_call_output',
  'local_shell_call',
  'local_shell_call_output',
  'shell_call',
  'shell_call_output',
  'apply_patch_call',
  'apply_patch_call_output',
  'web_search_call',
  'file_search_call',
  'code_interpreter_call',
  'image_generation_call',
  'mcp_call',
  'mcp_list_tools',
  'mcp_approval_request',
  'mcp_approval_response',
  'custom_tool_call',
  'custom_tool_call_output',
  'tool_search_call',
  'tool_search_output',
  'additional_tools',
  'configuration_update',
  'compaction_trigger',
  'program',
  'program_output',
]);

/** Standard item types defined by the Open Responses ItemField union. */
const STANDARD_OPEN_RESPONSES_ITEM_TYPES = new Set([
  'message',
  'function_call',
  'function_call_output',
  'reasoning',
  'compaction',
]);

/** Standard SSE event types defined by Open Responses (`events.tsp`). */
const STANDARD_OPEN_RESPONSES_STREAM_EVENTS = new Set([
  'response.created',
  'response.queued',
  'response.in_progress',
  'response.completed',
  'response.failed',
  'response.incomplete',
  'response.output_item.added',
  'response.output_item.done',
  'response.reasoning_summary_part.added',
  'response.reasoning_summary_part.done',
  'response.content_part.added',
  'response.content_part.done',
  'response.output_text.delta',
  'response.output_text.done',
  'response.refusal.delta',
  'response.refusal.done',
  'response.reasoning.delta',
  'response.reasoning.done',
  'response.reasoning_summary_text.delta',
  'response.reasoning_summary_text.done',
  'response.output_text.annotation.added',
  'response.function_call_arguments.delta',
  'response.function_call_arguments.done',
  'error',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isSlugPrefixedType(type: unknown): type is string {
  return typeof type === 'string' && SLUG_PREFIXED_TYPE_RE.test(type);
}

/**
 * Inspect a parsed `/v1/responses` JSON request body and classify whether the
 * client is speaking `open-responses` or `openai-responses`.
 */
export function detectResponsesSpec(body: Record<string, unknown>): ResponsesSpec {
  let sawOpenAIBuiltinTool = false;
  let sawOpenAIInputItem = false;

  // 1. Scan tools[] and input[] for exclusive Open Responses `<slug>:<type>`
  //    prefixes first (OpenAI Responses never defines colon-prefixed types),
  //    while noting any unprefixed OpenAI-only tools/items in the same pass.
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!isRecord(tool) || typeof tool.type !== 'string') continue;
      if (isSlugPrefixedType(tool.type)) return 'open-responses';
      if (OPENAI_BUILTIN_TOOL_TYPES.has(tool.type)) sawOpenAIBuiltinTool = true;
    }
  }

  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!isRecord(item) || typeof item.type !== 'string') continue;
      if (isSlugPrefixedType(item.type)) return 'open-responses';
      if (OPENAI_PROPRIETARY_INPUT_ITEM_TYPES.has(item.type)) sawOpenAIInputItem = true;
    }
  }

  // 2–3. Unprefixed OpenAI built-in tools or proprietary input items.
  if (sawOpenAIBuiltinTool || sawOpenAIInputItem) {
    return 'openai-responses';
  }

  // 4. OpenAI proprietary top-level parameters.
  if (body.include !== undefined || body.conversation !== undefined || body.prompt !== undefined) {
    return 'openai-responses';
  }

  // 5. Neutral payloads are dual-compatible across both specs.
  return 'dual-compatible';
}

function stripOpenAISlug(type: unknown): string | undefined {
  if (typeof type !== 'string' || !type.startsWith(OPENAI_SLUG_PREFIX)) return undefined;
  const bare = type.slice(OPENAI_SLUG_PREFIX.length);
  return bare.length > 0 ? bare : undefined;
}

/**
 * Canonicalize an `open-responses` request body for an `openai-responses`
 * (or converter) upstream by stripping the `openai:` slug prefix on
 * `tools[].type`, `input[].type`, and `tool_choice.type`.
 *
 * Non-`openai:` slugs (e.g. `acme:custom_document_search`) are left intact.
 * Preserves object/BlobRef references via shallow copying only touched entries.
 */
export function canonicalizeOpenResponsesRequestForOpenAI(
  body: Record<string, unknown>,
): Record<string, unknown> {
  let changed = false;
  let nextTools = body.tools;
  let nextInput = body.input;
  let nextToolChoice = body.tool_choice;

  if (Array.isArray(body.tools)) {
    let toolsChanged = false;
    const mapped = body.tools.map((tool) => {
      if (!isRecord(tool)) return tool;
      const stripped = stripOpenAISlug(tool.type);
      if (!stripped) return tool;
      toolsChanged = true;
      return { ...tool, type: stripped };
    });
    if (toolsChanged) {
      nextTools = mapped;
      changed = true;
    }
  }

  if (Array.isArray(body.input)) {
    let inputChanged = false;
    const mapped = body.input.map((item) => {
      if (!isRecord(item)) return item;
      const stripped = stripOpenAISlug(item.type);
      if (!stripped) return item;
      inputChanged = true;
      return { ...item, type: stripped };
    });
    if (inputChanged) {
      nextInput = mapped;
      changed = true;
    }
  }

  if (isRecord(body.tool_choice)) {
    const stripped = stripOpenAISlug(body.tool_choice.type);
    if (stripped) {
      nextToolChoice = { ...body.tool_choice, type: stripped };
      changed = true;
    }
  }

  if (!changed) return body;
  return {
    ...body,
    ...(nextTools !== body.tools ? { tools: nextTools } : {}),
    ...(nextInput !== body.input ? { input: nextInput } : {}),
    ...(nextToolChoice !== body.tool_choice ? { tool_choice: nextToolChoice } : {}),
  };
}

export interface OpenResponsesFormatOptions {
  /**
   * Populate Open Responses `ResponseResource` required zero/default fields
   * when absent (used on converter paths; false on `openai-responses` upstream
   * responses that already emit a full response resource).
   */
  fillRequiredFields?: boolean;
}

/**
 * Normalize a single output item to conform to Open Responses:
 * - Non-standard unprefixed item types (e.g. `web_search_call`, `custom_tool_call`)
 *   are prefixed with `openai:`.
 * - Every item carries `id`, `type`, and `status`.
 * - `reasoning` items always carry `summary: []` when missing.
 * - Assistant `message` items strip bare `reasoning_text` content parts and
 *   ensure `output_text` parts carry `annotations: []`.
 * - `function_call` items omit the unprefixed `namespace` extension field.
 */
export function formatOpenResponsesItem(
  item: Record<string, unknown>,
  defaultStatus: 'in_progress' | 'completed' = 'completed',
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...item };

  if (typeof out.type === 'string' && !STANDARD_OPEN_RESPONSES_ITEM_TYPES.has(out.type) && !out.type.includes(':')) {
    out.type = `${OPENAI_SLUG_PREFIX}${out.type}`;
  }

  if (typeof out.id !== 'string' || out.id === '') {
    out.id = typeof out.call_id === 'string' && out.call_id !== ''
      ? out.call_id
      : `item_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  if (out.status === undefined || out.status === null) {
    out.status = defaultStatus;
  }

  if (out.type === 'reasoning') {
    if (!Array.isArray(out.summary)) {
      out.summary = [];
    }
  } else if (out.type === 'message' && Array.isArray(out.content)) {
    const filtered: unknown[] = [];
    for (const part of out.content) {
      if (!isRecord(part)) {
        filtered.push(part);
        continue;
      }
      if (part.type === 'reasoning_text') continue;
      if (part.type === 'output_text' && !Array.isArray(part.annotations)) {
        filtered.push({ ...part, annotations: [] });
      } else {
        filtered.push(part);
      }
    }
    out.content = filtered;
  } else if (out.type === 'function_call') {
    delete out.namespace;
  }

  return out;
}

function normalizeUsage(usage: unknown): Record<string, unknown> | null {
  if (!isRecord(usage)) return null;
  const inputDetails = isRecord(usage.input_tokens_details)
    ? { cached_tokens: 0, ...usage.input_tokens_details }
    : { cached_tokens: 0 };
  const outputDetails = isRecord(usage.output_tokens_details)
    ? { reasoning_tokens: 0, ...usage.output_tokens_details }
    : { reasoning_tokens: 0 };
  return {
    ...usage,
    input_tokens_details: inputDetails,
    output_tokens_details: outputDetails,
  };
}

/**
 * Normalize a `ResponseResource` object (non-streaming response or embedded
 * `event.response` in SSE) for an `open-responses` client.
 */
export function formatOpenResponsesResource(
  response: Record<string, unknown>,
  requestBody?: Record<string, unknown>,
  options?: OpenResponsesFormatOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...response };

  if (Array.isArray(out.output)) {
    out.output = out.output.map((item) =>
      isRecord(item) ? formatOpenResponsesItem(item, 'completed') : item,
    );
  }

  if (out.usage !== undefined && out.usage !== null) {
    out.usage = normalizeUsage(out.usage);
  }

  if (!options?.fillRequiredFields) {
    return out;
  }

  const req = requestBody ?? {};
  const isCompleted = out.status === 'completed';

  if (out.completed_at === undefined) {
    out.completed_at = isCompleted ? Math.floor(Date.now() / 1000) : null;
  }
  if (out.previous_response_id === undefined) {
    out.previous_response_id = typeof req.previous_response_id === 'string' ? req.previous_response_id : null;
  }
  if (out.instructions === undefined) {
    out.instructions = typeof req.instructions === 'string' ? req.instructions : null;
  }
  if (out.error === undefined) out.error = null;
  if (out.incomplete_details === undefined) out.incomplete_details = null;
  if (out.tools === undefined) {
    out.tools = Array.isArray(req.tools) ? req.tools : [];
  }
  if (out.tool_choice === undefined) {
    out.tool_choice = req.tool_choice ?? 'auto';
  }
  if (out.truncation === undefined) {
    out.truncation = typeof req.truncation === 'string' ? req.truncation : 'disabled';
  }
  if (out.parallel_tool_calls === undefined) {
    out.parallel_tool_calls = typeof req.parallel_tool_calls === 'boolean' ? req.parallel_tool_calls : true;
  }
  if (out.text === undefined) {
    out.text = isRecord(req.text) ? req.text : { format: { type: 'text' } };
  }
  if (out.top_p === undefined) {
    out.top_p = typeof req.top_p === 'number' ? req.top_p : 1;
  }
  if (out.presence_penalty === undefined) {
    out.presence_penalty = typeof req.presence_penalty === 'number' ? req.presence_penalty : 0;
  }
  if (out.frequency_penalty === undefined) {
    out.frequency_penalty = typeof req.frequency_penalty === 'number' ? req.frequency_penalty : 0;
  }
  if (out.top_logprobs === undefined) {
    out.top_logprobs = typeof req.top_logprobs === 'number' ? req.top_logprobs : 0;
  }
  if (out.temperature === undefined) {
    out.temperature = typeof req.temperature === 'number' ? req.temperature : 1;
  }
  if (out.reasoning === undefined) {
    out.reasoning = isRecord(req.reasoning) ? req.reasoning : null;
  }
  if (out.usage === undefined) {
    out.usage = null;
  }
  if (out.max_output_tokens === undefined) {
    out.max_output_tokens = typeof req.max_output_tokens === 'number' ? req.max_output_tokens : null;
  }
  if (out.max_tool_calls === undefined) {
    out.max_tool_calls = typeof req.max_tool_calls === 'number' ? req.max_tool_calls : null;
  }
  if (out.store === undefined) {
    out.store = typeof req.store === 'boolean' ? req.store : true;
  }
  if (out.background === undefined) {
    out.background = typeof req.background === 'boolean' ? req.background : false;
  }
  if (out.service_tier === undefined) {
    out.service_tier = typeof req.service_tier === 'string' ? req.service_tier : 'default';
  }
  if (out.metadata === undefined) {
    out.metadata = isRecord(req.metadata) ? req.metadata : {};
  }
  if (out.safety_identifier === undefined) {
    out.safety_identifier = typeof req.safety_identifier === 'string' ? req.safety_identifier : null;
  }
  if (out.prompt_cache_key === undefined) {
    out.prompt_cache_key = typeof req.prompt_cache_key === 'string' ? req.prompt_cache_key : null;
  }

  return out;
}

/**
 * Normalize a single parsed SSE event payload for an `open-responses` client.
 */
export function formatOpenResponsesStreamEvent(
  event: Record<string, unknown>,
  requestBody?: Record<string, unknown>,
  options?: OpenResponsesFormatOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...event };
  const rawType = typeof out.type === 'string' ? out.type : undefined;

  if (rawType && !STANDARD_OPEN_RESPONSES_STREAM_EVENTS.has(rawType) && !rawType.includes(':')) {
    out.type = `${OPENAI_SLUG_PREFIX}${rawType}`;
  }

  if (isRecord(out.response)) {
    out.response = formatOpenResponsesResource(out.response, requestBody, options);
  }

  if (isRecord(out.item)) {
    const defaultStatus = rawType === 'response.output_item.added' ? 'in_progress' : 'completed';
    out.item = formatOpenResponsesItem(out.item, defaultStatus);
  }

  return out;
}

/**
 * Transform an SSE byte stream so every JSON event conforms to Open Responses
 * while preserving `[DONE]`, keep-alive comments, and incremental delivery.
 */
export function createOpenResponsesSseTransformStream(
  requestBody?: Record<string, unknown>,
  options?: OpenResponsesFormatOptions,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';

  const formatBlock = (block: string): string => {
    if (!block) return '';
    const lines = block.split(/\r?\n/);
    const dataLines: string[] = [];
    let eventName: string | undefined;

    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      } else if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      }
    }

    if (dataLines.length === 0) {
      return `${block}\n\n`;
    }

    const rawData = dataLines.join('\n');
    if (rawData === '[DONE]' || rawData === '') {
      return `${block}\n\n`;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return `${block}\n\n`;
    }

    if (!isRecord(parsed)) {
      return `${block}\n\n`;
    }

    const formatted = formatOpenResponsesStreamEvent(parsed, requestBody, options);
    const outEvent = typeof formatted.type === 'string' ? formatted.type : eventName;
    const prefix = outEvent ? `event: ${outEvent}\n` : '';
    return `${prefix}data: ${JSON.stringify(formatted)}\n\n`;
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        if (block.length === 0) continue;
        controller.enqueue(encoder.encode(formatBlock(block)));
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        controller.enqueue(encoder.encode(formatBlock(buffer)));
      }
      buffer = '';
    },
  });
}
