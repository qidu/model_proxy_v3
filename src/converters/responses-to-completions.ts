/**
 * Converter: OpenAI Responses API format to Chat Completions format
 */

import { OpenAIRequest, OpenAIMessage, OpenAIToolCall, OpenAIContent, OpenAIContentPart, OpenAIImagePart } from '../types/openai.js';
import { Logger } from '../utils/logger.js';
import { stringify } from '../utils/stringify.js';
import { ValidationError } from '../utils/errors.js';
import { isBlobRef } from '../utils/blob-refs.js';

/**
 * Optional logging context passed through conversion so notable rewrites
 * (e.g. best-effort `custom` tool conversion) can be traced to a request.
 */
export interface ConversionWarnings {
  logger?: Logger;
  requestId?: string;
}

/**
 * Key used to stash the namespace map on the returned `OpenAIRequest` as a
 * non-enumerable property (invisible to JSON.stringify/hooks/existing tests
 * that assert on the request shape, but readable by handlers that need it to
 * reverse the flattening when converting the response back).
 */
export const NAMESPACE_MAP_KEY = '__namespaceMap';

/**
 * Key used to stash the set of flattened names originally declared with
 * `type: "custom"` on the returned `OpenAIRequest` as a non-enumerable
 * property, so response/stream converters can restore `custom_tool_call`
 * output items and `response.custom_tool_call_input.*` SSE events.
 */
export const CUSTOM_TOOLS_KEY = '__customTools';

/**
 * Separator joining namespace-path levels and the leaf tool name in a
 * flattened tool name (`<namespace>_Z_<tool>`, e.g. `outer_Z_nested_Z_deep_fn`).
 * Overridable via the `NAMESPACE_SEPARATOR` env var (read once at module load,
 * empty values fall back to the default). Must stay within the
 * `[a-zA-Z0-9_-]` charset that Chat Completions allows for `function.name` —
 * an out-of-charset value is rejected at startup rather than silently
 * producing tool names the upstream refuses.
 */
const DEFAULT_NAMESPACE_SEPARATOR = '_Z_';
const NAMESPACE_SEPARATOR_PATTERN = /^[a-zA-Z0-9_-]+$/;

const configuredNamespaceSeparator = process.env.NAMESPACE_SEPARATOR;
if (configuredNamespaceSeparator && !NAMESPACE_SEPARATOR_PATTERN.test(configuredNamespaceSeparator)) {
  throw new Error(
    `Invalid NAMESPACE_SEPARATOR ${JSON.stringify(configuredNamespaceSeparator)}: must match ` +
    `${NAMESPACE_SEPARATOR_PATTERN} (Chat Completions restricts function.name to a-zA-Z0-9_-).`
  );
}

export const NAMESPACE_SEPARATOR = configuredNamespaceSeparator || DEFAULT_NAMESPACE_SEPARATOR;

/**
 * Chat Completions (and Anthropic/Gemini) restrict `function.name` to 64 chars
 * in addition to the `[a-zA-Z0-9_-]` charset. A flattened name can exceed this
 * when namespace + tool names are long, so over-long names are shortened (see
 * {@link shortenFlatName}) and the map records the original split.
 */
const MAX_FUNCTION_NAME_LENGTH = 64;

/**
 * How to restore a flattened tool name back to the Responses API shape:
 * the bare tool `name` and its optional dot-joined `namespace` path.
 */
export interface NamespaceMapEntry {
  name: string;
  namespace?: string;
}

export type NamespaceMap = Map<string, NamespaceMapEntry>;

/**
 * Shortens an over-long flattened tool name to fit `MAX_FUNCTION_NAME_LENGTH`
 * while staying identifiable: a readable truncated head plus a per-request
 * monotonic counter (`<head>_<counter>`), so distinct long names never collide.
 */
function shortenFlatName(flatName: string, counter: { value: number }): string {
  counter.value += 1;
  const suffix = `_${counter.value}`;
  return `${flatName.slice(0, MAX_FUNCTION_NAME_LENGTH - suffix.length)}${suffix}`;
}

/**
 * Recursively flattens `{ type: "namespace", name, tools: [...] }` entries
 * (which group `function`/`custom` tools under a shared name) into a flat
 * list of tools. Chat Completions has no namespace concept, so each leaf
 * tool is renamed to `<namespace>_Z_<tool>` (nested namespaces join with
 * `_Z_` at every level, e.g. `outer_Z_nested_Z_deep_fn`) to avoid name
 * collisions between namespaces and to preserve enough information to
 * restore the original `name`/`namespace` split when converting a tool call
 * back to a Responses API `function_call` output item. Names longer than
 * `MAX_FUNCTION_NAME_LENGTH` are shortened; `namespaceMap` records the
 * original `{ name, namespace }` under the final flat name either way.
 */
export function flattenNamespaces(
  tools: Array<Record<string, unknown>>,
  namespaceMap: NamespaceMap,
  counter: { value: number },
  prefix = ''
): Array<Record<string, unknown>> {
  const flat: Array<Record<string, unknown>> = [];
  for (const t of tools) {
    if (t.type === 'namespace' && Array.isArray(t.tools)) {
      const nsName = t.name as string;
      const nsPath = prefix ? `${prefix}.${nsName}` : nsName;
      flat.push(...flattenNamespaces(t.tools as Array<Record<string, unknown>>, namespaceMap, counter, nsPath));
    } else if (prefix && typeof t.name === 'string') {
      const fullName = `${prefix.replace(/\./g, NAMESPACE_SEPARATOR)}${NAMESPACE_SEPARATOR}${t.name}`;
      const flatName = fullName.length > MAX_FUNCTION_NAME_LENGTH ? shortenFlatName(fullName, counter) : fullName;
      namespaceMap.set(flatName, { name: t.name, namespace: prefix });
      flat.push({ ...t, name: flatName });
    } else {
      flat.push(t);
    }
  }
  return flat;
}

/**
 * Convert OpenAI Responses API request to Chat Completions request
 */
export function convertResponsesToChatCompletions(
  responsesRequest: Record<string, unknown>,
  model: string,
  warn?: ConversionWarnings
): OpenAIRequest {
  const messages: OpenAIMessage[] = [];

  // model parameter is the alias (already resolved by the caller); prefer it over the raw
  // body field so that model remapping (e.g. codex-mini-latest → gpt-4o-mini) takes effect.
  const responseModel = model || (responsesRequest.model as string);

  // Map top-level instructions to a system message (prepended before input)
  if (responsesRequest.instructions) {
    messages.push({
      role: 'system',
      content: responsesRequest.instructions as string,
    });
  }

  // Collect any `additional_tools` declarations from input items before
  // flattening namespaces so both `tools` conversion and input/tool_choice
  // name resolution share the same `namespaceMap`.
  const input = responsesRequest.input;
  const additionalTools: Array<Record<string, unknown>> = [];
  if (Array.isArray(input)) {
    for (const item of input as Array<Record<string, unknown>>) {
      if (item.type === 'additional_tools' && Array.isArray(item.tools)) {
        additionalTools.push(...(item.tools as Array<Record<string, unknown>>));
      }
    }
  }

  // Combine top-level `tools` with any `additional_tools` input items (developer-
  // supplied extra tools for this turn). `namespace` tools group `function`/`custom`
  // tools under a shared name — flatten them into the same flat list before
  // conversion (Chat Completions has no namespace concept), renaming leaf tools
  // to `<namespace>_Z_<tool>` and recording the mapping so input replay and
  // response conversion stay in sync.
  const namespaceMap: NamespaceMap = new Map();
  const customTools: Set<string> = new Set();
  const allTools = flattenNamespaces([
    ...(Array.isArray(responsesRequest.tools) ? (responsesRequest.tools as Array<Record<string, unknown>>) : []),
    ...additionalTools,
  ], namespaceMap, { value: 0 });

  // Convert input items to messages
  if (input) {
    if (typeof input === 'string') {
      // Simple text input - treat as user message
      messages.push({
        role: 'user',
        content: input,
      });
    } else if (Array.isArray(input)) {
      // Array of input items — use the stateful converter to thread reasoning across turns
      const inputItems = input as Array<Record<string, unknown>>;
      messages.push(...convertInputItemsToMessages(inputItems, warn, namespaceMap));
    } else {
      // Object input - treat as user message
      messages.push({
        role: 'user',
        content: stringify(input),
      });
    }
  }

  // Build the completions request
  const completionsRequest: OpenAIRequest = {
    model: responseModel,
    messages,
    stream: responsesRequest.stream === true,
  };

  // Responses terminal events carry usage; Chat Completions upstreams require
  // this option to send the aggregate usage chunk before [DONE].
  if (completionsRequest.stream) {
    completionsRequest.stream_options = { include_usage: true };
  }

  // Copy optional parameters
  if (responsesRequest.temperature !== undefined) {
    completionsRequest.temperature = responsesRequest.temperature as number;
  }
  if (responsesRequest.max_output_tokens !== undefined) {
    completionsRequest.max_tokens = responsesRequest.max_output_tokens as number;
  } else if (responsesRequest.max_tokens !== undefined) {
    completionsRequest.max_tokens = responsesRequest.max_tokens as number;
  }
  if (responsesRequest.top_p !== undefined) {
    completionsRequest.top_p = responsesRequest.top_p as number;
  }
  // OpenAI's own Chat Completions does not declare `top_k`, but OpenAI-compatible
  // providers accept it and the client asked for it by name — the same treatment
  // `responses-to-gemini-request.ts` gives it on this front door.
  if (responsesRequest.top_k !== undefined) {
    completionsRequest.top_k = responsesRequest.top_k as number;
  }
  if (responsesRequest.stop !== undefined) {
    completionsRequest.stop = responsesRequest.stop as string | string[];
  }
  // Structured output: the Responses API spells it `text.format`; Chat
  // Completions spells it `response_format`. `text.format` is the canonical
  // Responses field, so it wins when both are present.
  if (responsesRequest.response_format !== undefined) {
    completionsRequest.response_format = responsesRequest.response_format as OpenAIRequest['response_format'];
  }
  const textFormat = (responsesRequest.text as Record<string, unknown> | undefined)?.format as Record<string, unknown> | undefined;
  if (textFormat && typeof textFormat === 'object') {
    if (textFormat.type === 'json_schema') {
      completionsRequest.response_format = {
        type: 'json_schema',
        json_schema: {
          name: (textFormat.name as string) ?? 'response',
          schema: textFormat.schema,
          ...(textFormat.strict !== undefined ? { strict: textFormat.strict as boolean } : {}),
        },
      };
    } else if (textFormat.type === 'json_object' || textFormat.type === 'text') {
      completionsRequest.response_format = { type: textFormat.type };
    } else {
      throw new ValidationError(`Unsupported text.format type '${String(textFormat.type)}'. Supported: 'text', 'json_object', 'json_schema'.`);
    }
  }
  if (responsesRequest.service_tier !== undefined) {
    completionsRequest.service_tier = responsesRequest.service_tier as string;
  }
  if (responsesRequest.user !== undefined) {
    completionsRequest.user = responsesRequest.user as string;
  }
  if (responsesRequest.metadata !== undefined) {
    completionsRequest.metadata = responsesRequest.metadata as Record<string, string>;
  }
  if (responsesRequest.parallel_tool_calls !== undefined) {
    completionsRequest.parallel_tool_calls = responsesRequest.parallel_tool_calls as boolean;
  }
  if (responsesRequest.truncation !== undefined) {
    const truncation = responsesRequest.truncation as string;
    if (truncation !== 'auto' && truncation !== 'disabled') {
      throw new ValidationError(`Invalid truncation value '${truncation}'. Supported: 'auto', 'disabled'.`);
    }
    // Not forwarded: Chat Completions has no truncation parameter. Both modes are
    // still honored — completions upstreams never truncate input silently; they
    // fail with a context-length error, which is exactly the 'disabled' contract
    // and is permitted under 'auto' (truncation is a MAY there).
    warn?.logger?.debug(
      warn.requestId ?? '',
      `[responses->completions] truncation='${truncation}' not forwarded: completions upstreams fail on context overflow instead of truncating`
    );
  }
  if (allTools.length > 0) {
    // Responses API function tools use a flat format:
    //   { type: "function", name: "fn", description?: "...", parameters: {...} }
    // Chat Completions uses a nested format:
    //   { type: "function", function: { name: "fn", description?: "...", parameters: {...} } }
    // `custom` tools (unconstrained-text tools, no `parameters`; `format` is ignored)
    // are best-effort converted to function tools with a permissive string-input
    // schema, since Chat Completions has no equivalent tool type.
    // Other non-function Responses API tools (web_search_preview, file_search, mcp, etc.) are dropped.
    const converted = allTools
      .filter(t => t.type === 'function' || t.type === 'custom')
      .map(t => {
        if (t.type === 'custom') {
          const customName = t.name as string;
          customTools.add(customName);
          warn?.logger?.warn(
            warn.requestId ?? '',
            `[responses->completions] best-effort converting custom tool '${customName}' to a function tool (unconstrained-text input has no Chat Completions equivalent)`
          );
          return {
            type: 'function' as const,
            function: {
              name: customName,
              ...(t.description != null ? { description: t.description as string } : {}),
              parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
            },
          };
        }
        if (t.function != null) {
          // Already in Chat Completions nested format — pass through as-is
          return t as unknown as { type: 'function'; function: { name: string; description?: string; parameters: any } };
        }
        // Responses API flat format → Chat Completions nested format
        return {
          type: 'function' as const,
          function: {
            name: t.name as string,
            ...(t.description != null ? { description: t.description as string } : {}),
            parameters: t.parameters,
          },
        };
      });
    if (converted.length > 0) {
      completionsRequest.tools = converted;
    }
  }
  if (responsesRequest.tool_choice !== undefined) {
    const tc = responsesRequest.tool_choice as Record<string, unknown> | string;
    if (typeof tc === 'object' && tc !== null && (tc.type === 'function' || tc.type === 'custom')) {
      // Responses API: { type: "function" | "custom", name: "fn", namespace?: "..." }
      // Chat Completions: { type: "function", function: { name: "fn" } }
      completionsRequest.tool_choice = {
        type: 'function',
        function: { name: resolveFlatToolName(tc.name as string, tc.namespace, namespaceMap) },
      };
    } else if (typeof tc === 'object' && tc !== null && tc.type === 'allowed_tools') {
      // Chat Completions cannot express "any of this subset" — the full tools
      // list still goes upstream (cache-preserving is the point of the field)
      // and the allowed set is enforced on the response side by the handler
      // (see extractAllowedTools). An empty subset means no tool may run.
      const subset = Array.isArray(tc.tools) ? tc.tools : [];
      completionsRequest.tool_choice = subset.length > 0 ? 'auto' : 'none';
    } else {
      // "auto" | "none" | "required" — pass through as-is
      completionsRequest.tool_choice = tc as OpenAIRequest['tool_choice'];
    }
  }
  if (responsesRequest.frequency_penalty !== undefined) {
    completionsRequest.frequency_penalty = responsesRequest.frequency_penalty as number;
  }
  if (responsesRequest.presence_penalty !== undefined) {
    completionsRequest.presence_penalty = responsesRequest.presence_penalty as number;
  }
  if (responsesRequest.seed !== undefined) {
    completionsRequest.seed = responsesRequest.seed as number;
  }
  if (responsesRequest.logprobs !== undefined) {
    completionsRequest.logprobs = responsesRequest.logprobs as boolean | number;
  }
  if (responsesRequest.top_logprobs !== undefined) {
    completionsRequest.top_logprobs = responsesRequest.top_logprobs as number;
  }
  if (responsesRequest.thinking !== undefined) {
    completionsRequest.thinking = responsesRequest.thinking as { enabled?: boolean; budget_tokens?: number };
  }
  if (responsesRequest.reasoning_effort !== undefined) {
    completionsRequest.reasoning_effort = responsesRequest.reasoning_effort as 'low' | 'medium' | 'high';
  }
  if (responsesRequest.prompt_cache_key !== undefined) {
    completionsRequest.prompt_cache_key = responsesRequest.prompt_cache_key as string;
  }

  if (namespaceMap.size > 0) {
    // Non-enumerable: invisible to JSON.stringify (upstream body), before_upstream
    // hooks, and existing tests that assert on the request's own fields.
    Object.defineProperty(completionsRequest, NAMESPACE_MAP_KEY, {
      value: namespaceMap,
      enumerable: false,
    });
  }
  if (customTools.size > 0) {
    Object.defineProperty(completionsRequest, CUSTOM_TOOLS_KEY, {
      value: customTools,
      enumerable: false,
    });
  }

  return completionsRequest;
}

/**
 * Reads the `allowed_tools` constraint from a Responses API request body, in
 * either spelling: `tool_choice: {type: "allowed_tools", tools: [...]}` (the
 * spec's documented form) or a top-level `allowed_tools: [...]` array.
 *
 * Returns null when no constraint is present, otherwise the set of permitted
 * tool names — possibly empty, which means no tool may be called. Handlers use
 * this to enforce the constraint on the response side, since Chat Completions
 * upstreams cannot express it (the converter maps the tool_choice form to
 * 'auto'/'none' and keeps the full tools list).
 */
export function extractAllowedTools(requestBody: Record<string, unknown>): Set<string> | null {
  const names = new Set<string>();
  let constrained = false;

  const collect = (tools: unknown): void => {
    if (!Array.isArray(tools)) return;
    constrained = true;
    for (const t of tools) {
      const name = (t as Record<string, unknown>)?.name;
      if (typeof name === 'string') names.add(name);
    }
  };

  const tc = requestBody.tool_choice;
  if (tc && typeof tc === 'object' && (tc as Record<string, unknown>).type === 'allowed_tools') {
    collect((tc as Record<string, unknown>).tools);
  }
  collect(requestBody.allowed_tools);

  return constrained ? names : null;
}


/**
 * Reads back the `flatName -> { name, namespace }` map attached to a request
 * returned by {@link convertResponsesToChatCompletions}, if any namespaced
 * tools were flattened. Used by response conversion to restore the original
 * `name`/`namespace` split on `function_call` output items.
 */
export function getNamespaceMap(completionsRequest: OpenAIRequest): NamespaceMap | undefined {
  return (completionsRequest as unknown as Record<string, unknown>)[NAMESPACE_MAP_KEY] as NamespaceMap | undefined;
}

/**
 * Reads back the set of flattened tool names declared as `type: "custom"` on a
 * request returned by {@link convertResponsesToChatCompletions}. Used by
 * response/stream conversion to restore `custom_tool_call` output items.
 */
export function getCustomTools(completionsRequest: OpenAIRequest): Set<string> | undefined {
  return (completionsRequest as unknown as Record<string, unknown>)[CUSTOM_TOOLS_KEY] as Set<string> | undefined;
}

/**
 * Resolves a `(name, namespace)` pair from a replayed tool call or `tool_choice`
 * back to the flattened Chat Completions function name recorded in `namespaceMap`.
 */
function resolveFlatToolName(name: string, namespace: unknown, namespaceMap?: NamespaceMap): string {
  if (typeof namespace !== 'string' || namespace === '') return name;
  if (namespaceMap) {
    for (const [flat, original] of namespaceMap) {
      if (original.name === name && original.namespace === namespace) return flat;
    }
  }
  return `${namespace.replace(/\./g, NAMESPACE_SEPARATOR)}${NAMESPACE_SEPARATOR}${name}`;
}

function serializeToolCallArguments(item: Record<string, unknown>): string {
  if (item.type === 'custom_tool_call') {
    const rawInput = typeof item.input === 'string' ? item.input : String(item.input ?? '');
    return JSON.stringify({ input: rawInput });
  }
  return item.arguments as string;
}

/**
 * Convert a list of input items to messages, threading reasoning_content from
 * standalone reasoning items through to adjacent assistant/function_call turns.
 *
 * A single assistant turn can be split across several input items — one or more
 * function_call items plus an assistant `message` item carrying the turn's text,
 * in either order (some clients replay the call before its own preceding text),
 * possibly interleaved with a standalone `reasoning` item. All of these are
 * merged into ONE assistant message here: Anthropic-compatible upstreams (and
 * Chat Completions/DeepSeek) reject two consecutive assistant messages, and
 * require a tool_use block's tool_result to immediately follow the single
 * message that emitted it.
 */
export function convertInputItemsToMessages(
  items: Array<Record<string, unknown>>,
  warn?: ConversionWarnings,
  namespaceMap?: NamespaceMap,
): OpenAIMessage[] {
  const allMessages: OpenAIMessage[] = [];
  let pendingReasoningContent: string | null = null;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    // Spec: `type` on an input item is optional and defaults to "message"
    // when the item carries `role`/`content` (see EasyInputMessage/Message
    // in the Responses API schema). Normalize here so downstream checks
    // don't drop these items as unrecognized.
    if (item.type === undefined && item.role !== undefined && item.content !== undefined) {
      item.type = 'message';
    }

    if (item.type === 'reasoning') {
      pendingReasoningContent = extractReasoningText(item) ?? pendingReasoningContent;
      continue; // no message emitted for reasoning items
    }

    const isAssistantMessage = item.type === 'message' && item.role === 'assistant';
    const isToolCall = item.type === 'function_call' || item.type === 'custom_tool_call';
    if (isToolCall || isAssistantMessage) {
      const toolCalls: OpenAIToolCall[] = [];
      const textParts: string[] = [];
      let reasoningText = pendingReasoningContent;
      pendingReasoningContent = null;

      const consumeTurnItem = (turnItem: Record<string, unknown>): void => {
        if (turnItem.type === 'function_call' || turnItem.type === 'custom_tool_call') {
          toolCalls.push({
            id: (turnItem.call_id as string) || (turnItem.id as string),
            type: 'function',
            function: {
              name: resolveFlatToolName(turnItem.name as string, turnItem.namespace, namespaceMap),
              arguments: serializeToolCallArguments(turnItem),
            },
          });
        } else {
          const parts = extractAssistantMessageParts(turnItem);
          if (parts.text) textParts.push(parts.text);
          if (parts.reasoningText) reasoningText = parts.reasoningText;
        }
      };
      consumeTurnItem(item);

      // Absorb any further function_call / custom_tool_call / assistant-message
      // items belonging to the same turn, skipping over (and consuming)
      // interleaved reasoning items.
      while (i + 1 < items.length) {
        const next = items[i + 1];
        if (
          next.type === 'function_call'
          || next.type === 'custom_tool_call'
          || (next.type === 'message' && next.role === 'assistant')
        ) {
          i++;
          consumeTurnItem(items[i]);
          continue;
        }
        if (next.type === 'reasoning') {
          i++;
          reasoningText = extractReasoningText(items[i]) ?? reasoningText;
          continue;
        }
        break;
      }

      const combinedText = textParts.join('');
      if (!combinedText && toolCalls.length === 0 && !reasoningText) {
        // Nothing meaningful to emit (matches prior behavior of dropping empty
        // assistant message items).
        continue;
      }

      const assistantMsg: OpenAIMessage = {
        role: 'assistant',
        content: (combinedText || (toolCalls.length > 0 ? null : '')) as unknown as string,
      };
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      if (reasoningText) {
        (assistantMsg as unknown as Record<string, unknown>).reasoning_content = reasoningText;
      }
      allMessages.push(assistantMsg);
      continue;
    }

    const msgs = convertInputItemToMessages(item, pendingReasoningContent, warn, namespaceMap);
    if (item.type === 'message') {
      pendingReasoningContent = null;
    }
    allMessages.push(...msgs);
  }
  return allMessages;
}

/**
 * Extract concatenated reasoning_text from a standalone `reasoning` input item's
 * content array, or null if none present.
 */
function extractReasoningText(item: Record<string, unknown>): string | null {
  const content = item.content as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter(c => c.type === 'reasoning_text')
    .map(c => c.text as string)
    .join('');
  return text || null;
}

/**
 * Extract the output text and any embedded reasoning_text from an assistant
 * `message` input item, whether its content is a plain string or a content-part
 * array (as seen in replayed Responses API output).
 */
function extractAssistantMessageParts(item: Record<string, unknown>): { text: string; reasoningText: string | null } {
  const content = item.content;
  if (typeof content === 'string') {
    return { text: content, reasoningText: null };
  }
  if (Array.isArray(content)) {
    const textPart = content.find((c: Record<string, unknown>) => c.type === 'output_text');
    const reasoningPart = content.find((c: Record<string, unknown>) => c.type === 'reasoning_text');
    return {
      text: textPart ? (textPart as Record<string, unknown>).text as string : '',
      reasoningText: reasoningPart ? (reasoningPart as Record<string, unknown>).text as string : null,
    };
  }
  return { text: '', reasoningText: null };
}

/**
 * Convert a single input item to one or more messages
 */
function convertInputItemToMessages(
  item: Record<string, unknown>,
  pendingReasoningContent?: string | null,
  warn?: ConversionWarnings,
  namespaceMap?: NamespaceMap,
): OpenAIMessage[] {
  const messages: OpenAIMessage[] = [];
  const role = item.role as string;
  const type = item.type as string;

  if (type === 'additional_tools') {
    // Developer-supplied extra tools for this turn — consumed by the tools
    // merge in convertResponsesToChatCompletions above. Emit nothing here.
    return messages;
  }

  if (type === 'reasoning') {
    // Standalone reasoning output item — consumed by convertInputItemsToMessages above.
    // Emit nothing here; the reasoning text is attached to the next assistant turn.
    return messages;
  }

  if (type === 'message') {
    const content = item.content;
    if (role === 'assistant' && Array.isArray(content)) {
      // Output messages passed as input (continuing conversations) — extract output_text.
      // When the prior turn used thinking mode, also pull out reasoning_text so
      // upstreams like DeepSeek that require reasoning_content to be round-tripped
      // (when sending the conversation back on a later turn) do not reject the request.
      const textContent = content.find(
        (c: Record<string, unknown>) => c.type === 'output_text'
      );
      const reasoningContent = content.find(
        (c: Record<string, unknown>) => c.type === 'reasoning_text'
      );
      if (textContent || reasoningContent) {
        const assistantMsg: OpenAIMessage = {
          role: 'assistant',
          content: textContent
            ? (textContent as Record<string, unknown>).text as string
            : '',
        };
        if (reasoningContent) {
          (assistantMsg as unknown as Record<string, unknown>).reasoning_content =
            (reasoningContent as Record<string, unknown>).text as string;
        }
        messages.push(assistantMsg);
      }
    } else if (content) {
      messages.push({
        role: convertRole(role),
        content: convertResponsesContentToCompletions(content),
      });
    }
  } else if (type === 'function_call' || type === 'custom_tool_call') {
    // Assistant-side tool call — map to an assistant message with tool_calls.
    // Attach reasoning_content when a preceding reasoning item was collected so
    // thinking-mode upstreams (e.g. DeepSeek) don't reject the multi-turn request.
    const assistantMsg: OpenAIMessage = {
      role: 'assistant',
      content: null as unknown as string,
      tool_calls: [{
        id: item.call_id as string || item.id as string,
        type: 'function',
        function: {
          name: resolveFlatToolName(item.name as string, item.namespace, namespaceMap),
          arguments: serializeToolCallArguments(item),
        },
      }],
    };
    if (pendingReasoningContent) {
      (assistantMsg as unknown as Record<string, unknown>).reasoning_content = pendingReasoningContent;
    }
    messages.push(assistantMsg);
  } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
    // Tool result — map to a tool message. `output` can be a string or an
    // array of input_text/input_image/input_file parts (same union as
    // message content), so reuse the shared converter instead of assuming string.
    messages.push({
      role: 'tool',
      content: item.output != null ? convertResponsesContentToCompletions(item.output) : '',
      tool_call_id: item.call_id as string,
    });
  } else if (type === 'program' || type === 'program_output') {
    // Programmatic tool calling has no Chat Completions equivalent: `program`
    // carries a flat JavaScript `code` string (not per-tool structured calls we
    // could map onto `tool_calls`), and its `fingerprint` is an opaque replay
    // token the spec says "must be round-tripped" — there is nowhere in a
    // `messages` array to carry it. Flattening to text would yield a
    // conversation that looks intact while silently breaking program replay
    // upstream, so refuse the request instead of degrading it.
    throw new ValidationError(
      `Item type '${type}' (programmatic tool calling) cannot be converted to the Chat Completions API. ` +
      `Use an 'openai-responses' upstream to pass these items through unmodified.`
    );
  } else {
    // Unknown item type (including provider-slug-prefixed extension types like
    // `acme:search_result`, which this proxy does not model). Dropping it would
    // answer from partial context while the client believes the full input was
    // used, so refuse the request instead — same treatment as program items above.
    throw new ValidationError(
      `Input item type '${type || '(missing type)'}' cannot be converted to the Chat Completions API. ` +
      `Use an 'openai-responses' upstream to pass these items through unmodified.`
    );
  }

  return messages;
}

/**
 * Convert Responses API role to Chat Completions role
 */
function convertRole(role: string): OpenAIMessage['role'] {
  switch (role) {
    case 'system':
      return 'system';
    case 'developer':
      return 'system';
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    default:
      return 'user';
  }
}

/**
 * Convert content to string representation for simple message format
 */
/**
 * Convert a Responses-API content value (string or array of `input_text` /
 * `input_image` / `input_file` parts) into the Chat Completions `content`
 * shape.
 *
 * - String content returns as-is.
 * - Array content without any `input_image` parts collapses to a joined text
 *   string (preserves the existing wire shape and avoids unnecessarily
 *   switching to array-form `content`).
 * - Array content containing one or more `input_image` parts returns an
 *   `OpenAIContentPart[]` mixing `{type:'text'}` and `{type:'image_url'}`.
 *   The Responses `image_url` (string or `{url, detail}` object) is normalized
 *   to the Completions object form `{url, detail?}`.
 * - `input_file` parts still emit a `[File: ...]` text placeholder (no
 *   Completions-native file part exists).
 *
 * Note: callers that route through `completionsToClaudeBody` (completions-to-claude.ts)
 * will further convert `image_url` parts into Claude `image` blocks (with
 * server-side fetch for http URLs).
 */
function convertResponsesContentToCompletions(content: unknown): OpenAIContent {
  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content)) {
    return stringify(content);
  }

  const parts: OpenAIContentPart[] = [];
  let hasImage = false;
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue;
    const partObj = part as Record<string, unknown>;
    if (partObj.type === 'input_text') {
      parts.push({ type: 'text', text: (partObj.text as string) ?? '' });
    } else if (partObj.type === 'input_image') {
      hasImage = true;
      // Responses accepts image_url as either a string or {url, detail?} object.
      // Completions requires the object form — normalize.
      const url = partObj.image_url as unknown;
      const normalized = typeof url === 'string' || isBlobRef(url)
        ? { url }
        : (url as { url: string; detail?: 'low' | 'high' | 'auto' }) ?? { url: '' };
      // §5.3 shape 3: a spooled payload stays a ref in `url` and the ref-aware
      // serializer expands it in chunks, so `OpenAIImagePart`'s declared `string` is
      // the rehydrated shape, not the in-flight one.
      parts.push({ type: 'image_url', image_url: normalized as OpenAIImagePart['image_url'] });
    } else if (partObj.type === 'input_file') {
      parts.push({ type: 'text', text: `[File: ${(partObj.filename as string) || 'unknown'}]` });
    }
  }

  if (!hasImage) {
    // Collapse text-only content to a string (matches prior wire shape).
    return parts
      .map(p => (p.type === 'text' ? p.text : ''))
      .filter(t => t !== '')
      .join('\n');
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Answer direction: a Responses API answer → a Chat Completions answer
// ---------------------------------------------------------------------------

/**
 * Chat Completions `usage`, the shape both the JSON answer and the stream's
 * final usage chunk report.
 *
 * `input_tokens_details.cached_tokens` is carried across as
 * `prompt_tokens_details.cached_tokens`, the field this repository's downstream
 * converters read back (`convertOpenAIToClaudeResponse`, the streaming
 * converter). Dropping it here would make a cached prompt look uncached on the
 * next front door. Likewise, `output_tokens_details.reasoning_tokens` maps to
 * `completion_tokens_details.reasoning_tokens`.
 */
export interface ChatCompletionsUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
  completion_tokens_details?: { reasoning_tokens: number };
}

/** Map a Responses `usage` object onto Chat Completions usage. */
export function responsesUsageToChatCompletions(usage: unknown): ChatCompletionsUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>;
  const input = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
  const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  const mapped: ChatCompletionsUsage = {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: typeof u.total_tokens === 'number' ? u.total_tokens : input + output,
  };
  const inputDetails = u.input_tokens_details;
  if (inputDetails && typeof inputDetails === 'object') {
    const cached = (inputDetails as Record<string, unknown>).cached_tokens;
    if (typeof cached === 'number') mapped.prompt_tokens_details = { cached_tokens: cached };
  }
  const outputDetails = u.output_tokens_details;
  if (outputDetails && typeof outputDetails === 'object') {
    const reasoning = (outputDetails as Record<string, unknown>).reasoning_tokens;
    if (typeof reasoning === 'number') mapped.completion_tokens_details = { reasoning_tokens: reasoning };
  }
  return mapped;
}

/**
 * The Chat Completions `finish_reason` for a Responses answer.
 *
 * Tool calls win over everything else (a tool-calling turn is a `tool_calls`
 * turn even when it also produced text — same order the two existing inline
 * Responses→Completions mappings in `handlers/messages.ts` and
 * `handlers/openai.ts` use). A truncated answer (`status: "incomplete"`) is
 * `length` or `content_filter` depending on `incomplete_details.reason`;
 * anything else, including a still-running response, is `stop`, because
 * `finish_reason` has no "in progress" value.
 */
function responsesFinishReason(responsesJson: Record<string, unknown>, hasToolCalls: boolean): string {
  if (hasToolCalls) return 'tool_calls';
  const details = responsesJson.incomplete_details;
  if (details && typeof details === 'object') {
    const reason = (details as Record<string, unknown>).reason;
    if (reason === 'max_output_tokens') return 'length';
    if (reason === 'content_filter') return 'content_filter';
  }
  return 'stop';
}

/**
 * Reasoning text of a Responses `reasoning` output item.
 *
 * An upstream may report it as `summary[].summary_text` (what OpenAI itself
 * sends) or as `content[].reasoning_text` (`completions-to-responses.ts` emits
 * this pair on the outbound side, so a proxy-to-proxy chain can produce it).
 * Both are collected and joined in item order.
 */
function responsesReasoningText(item: Record<string, unknown>): string {
  let text = '';
  const summary = item.summary;
  if (Array.isArray(summary)) {
    for (const part of summary) {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'summary_text') {
        const t = (part as Record<string, unknown>).text;
        if (typeof t === 'string') text += t;
      }
    }
  }
  const content = item.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'reasoning_text') {
        const t = (part as Record<string, unknown>).text;
        if (typeof t === 'string') text += t;
      }
    }
  }
  return text;
}

/** What a Responses answer converted for a Chat Completions client. */
export interface ResponsesChatCompletionsAnswer {
  /** A `chat.completion` object, ready to serialize. */
  completions: Record<string, unknown>;
  /**
   * Output item types that have no Chat Completions position, with a count
   * each. They are dropped — a `choices[].message` has nowhere to put an
   * `image_generation_call` result or a `web_search_call`. The caller reports
   * these (rule #8: a conversion that skips data says what it skipped).
   */
  dropped: Record<string, number>;
}

/**
 * Convert a Responses API answer (`/v1/responses` object) into a Chat
 * Completions answer (`chat.completion` object).
 *
 * Mapping:
 *  - `output[type=message].content[type=output_text]` → `choices[0].message.content`
 *    (every message item, concatenated in output order — an answer may be split
 *    across items with `phase` values);
 *  - `output[type=message].content[type=refusal]` → `choices[0].message.refusal`
 *    (kept separate: a refusal is the only content some answers carry, and
 *    folding it into `content` would present it as an ordinary answer);
 *  - `output[type=reasoning]` → `choices[0].message.reasoning_content` (this
 *    repository's field for it — `convertOpenAIToClaudeResponse` and the
 *    streaming converter read it back);
 *  - `output[type=function_call]` → `choices[0].message.tool_calls`;
 *  - `usage` → `responsesUsageToChatCompletions`;
 *  - `status`/`incomplete_details` → `finish_reason` via
 *    `responsesFinishReason`.
 *
 * `content` is `null`, not `''`, when the answer is tool calls without text —
 * matching `claudeJsonToSyntheticCompletions` and what upstreams such as
 * DeepSeek accept on a replayed turn.
 */
export function convertResponsesToChatCompletionsAnswer(
  responsesJson: Record<string, unknown>,
  model: string,
): ResponsesChatCompletionsAnswer {
  const output = Array.isArray(responsesJson.output)
    ? responsesJson.output as Array<Record<string, unknown>>
    : [];

  let text = '';
  let refusal = '';
  let reasoning = '';
  const toolCalls: Array<Record<string, unknown>> = [];
  const dropped: Record<string, number> = {};

  for (const item of output) {
    if (!item || typeof item !== 'object') {
      dropped['(malformed item)'] = (dropped['(malformed item)'] ?? 0) + 1;
      continue;
    }
    const type = item.type as string | undefined;
    if (type === 'message') {
      const content = Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : [];
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'output_text') {
          if (typeof part.text === 'string') text += part.text;
          if (typeof part.refusal === 'string') refusal += part.refusal;
        } else if (part.type === 'refusal') {
          if (typeof part.refusal === 'string') refusal += part.refusal;
        } else {
          const key = `content_part:${String(part.type ?? '(missing type)')}`;
          dropped[key] = (dropped[key] ?? 0) + 1;
        }
      }
      // A message item with no content array (status "in_progress", or an empty
      // answer) contributes nothing and is not a drop.
    } else if (type === 'reasoning') {
      reasoning += responsesReasoningText(item);
    } else if (type === 'function_call') {
      toolCalls.push({
        id: (item.call_id as string) ?? (item.id as string) ?? `call_${toolCalls.length}`,
        type: 'function',
        function: {
          name: (item.name as string) ?? '',
          arguments: (item.arguments as string) ?? '',
        },
      });
    } else {
      const key = type ?? '(missing type)';
      dropped[key] = (dropped[key] ?? 0) + 1;
    }
  }

  const message: Record<string, unknown> = { role: 'assistant', content: text };
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
    if (text === '') message.content = null;
  }
  if (refusal) message.refusal = refusal;
  if (reasoning) message.reasoning_content = reasoning;

  const completions: Record<string, unknown> = {
    // The upstream's own id. Both existing Responses→Completions mappings in
    // this repository do the same, so a `resp_…` id on a `chat.completion`
    // object is the established shape here, and it keeps the answer traceable
    // to the upstream response it came from.
    id: (responsesJson.id as string) ?? `chatcmpl_${Date.now()}`,
    object: 'chat.completion',
    created: (responsesJson.created_at as number) ?? Math.floor(Date.now() / 1000),
    model: (responsesJson.model as string) ?? model,
    choices: [{
      index: 0,
      message,
      finish_reason: responsesFinishReason(responsesJson, toolCalls.length > 0),
      logprobs: null,
    }],
  };
  const usage = responsesUsageToChatCompletions(responsesJson.usage);
  if (usage) completions.usage = usage;

  return { completions, dropped };
}

/** State a Responses SSE stream needs to become a Chat Completions chunk stream. */
export interface ResponsesChatStreamState {
  id: string;
  created: number;
  model: string;
  /**
   * Responses `output_index` → Chat Completions `tool_calls[].index`. The two
   * index spaces differ once an answer mixes tool calls with anything else:
   * `output_index` counts message and reasoning items too, while `tool_calls[]`
   * is a dense list of just the calls.
   */
  toolIndexByOutput: Map<number, number>;
  nextToolIndex: number;
  sawToolCall: boolean;
  /** The opening `{role}` chunk has been emitted for this stream. */
  roleSent: boolean;
  /** Usage reported by the terminal event, in Chat Completions shape. */
  usage?: ChatCompletionsUsage;
  /** The upstream said the response ended; the client stream can be closed. */
  finished: boolean;
  /** Output item types the stream had no place for, with a count each. */
  dropped: Record<string, number>;
}

/** Start the state for one streamed Responses answer. */
export function createResponsesChatStreamState(model: string): ResponsesChatStreamState {
  return {
    id: `chatcmpl_${Date.now()}`,
    created: Math.floor(Date.now() / 1000),
    model,
    toolIndexByOutput: new Map(),
    nextToolIndex: 0,
    sawToolCall: false,
    roleSent: false,
    finished: false,
    dropped: {},
  };
}

function responsesChatChunk(
  state: ResponsesChatStreamState,
  delta: Record<string, unknown>,
  finishReason: string | null,
): Record<string, unknown> {
  return {
    id: state.id,
    object: 'chat.completion.chunk',
    created: state.created,
    model: state.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

/**
 * Map one Responses SSE event to zero or more `chat.completion.chunk` objects.
 *
 *   response.created                          → adopt the response id/created time
 *   response.output_text.delta                → delta.content
 *   response.refusal.delta                    → delta.refusal
 *   response.reasoning_summary_text.delta
 *   response.reasoning_text.delta             → delta.reasoning_content
 *   response.output_item.added (function_call)→ delta.tool_calls (id, name, "")
 *   response.function_call_arguments.delta    → delta.tool_calls (arguments)
 *   response.completed / response.incomplete  → finish_reason + usage, `finished`
 *
 * Events carrying nothing a chunk can express (`response.content_part.added`,
 * `response.output_text.done`, `response.output_item.done`,
 * `response.reasoning_summary_part.*`, …) map to no chunk. An output item type
 * with no Chat Completions position is counted in `state.dropped` so the caller
 * can report it — the non-streaming converter reports the same set.
 *
 * `response.failed` is not handled here: the caller aborts the client stream on
 * it, as `handleResponsesStreamAsClaude` does.
 */
function responsesEventToChatChunks(
  state: ResponsesChatStreamState,
  event: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const type = event.type as string | undefined;

  if (type === 'response.created') {
    const response = event.response as Record<string, unknown> | undefined;
    if (response) {
      if (typeof response.id === 'string') state.id = response.id;
      if (typeof response.created_at === 'number') state.created = response.created_at;
      if (typeof response.model === 'string') state.model = response.model;
    }
    return [];
  }

  if (type === 'response.output_text.delta') {
    const delta = event.delta;
    if (typeof delta !== 'string' || delta === '') return [];
    return [responsesChatChunk(state, { content: delta }, null)];
  }

  if (type === 'response.refusal.delta') {
    // A refused turn is an answer, not silence: without this the client gets a
    // clean finish_reason "stop" and no text at all. The non-streaming converter
    // keeps the same refusal in `message.refusal`.
    const delta = event.delta;
    if (typeof delta !== 'string' || delta === '') return [];
    return [responsesChatChunk(state, { refusal: delta }, null)];
  }

  if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
    const delta = event.delta;
    if (typeof delta !== 'string' || delta === '') return [];
    return [responsesChatChunk(state, { reasoning_content: delta }, null)];
  }

  if (type === 'response.output_item.added') {
    const item = event.item as Record<string, unknown> | undefined;
    const itemType = item?.type as string | undefined;
    if (itemType === 'function_call' && item) {
      const outputIndex = typeof event.output_index === 'number' ? event.output_index : state.nextToolIndex;
      const index = state.nextToolIndex++;
      state.toolIndexByOutput.set(outputIndex, index);
      state.sawToolCall = true;
      return [responsesChatChunk(state, {
        tool_calls: [{
          index,
          id: (item.call_id as string) ?? (item.id as string) ?? `call_${index}`,
          type: 'function',
          function: { name: (item.name as string) ?? '', arguments: '' },
        }],
      }, null)];
    }
    // message items are announced here and their text arrives as deltas;
    // anything else has no Chat Completions position.
    if (itemType !== 'message' && itemType !== 'reasoning') {
      const key = itemType ?? '(missing type)';
      state.dropped[key] = (state.dropped[key] ?? 0) + 1;
    }
    return [];
  }

  if (type === 'response.function_call_arguments.delta') {
    const delta = event.delta;
    if (typeof delta !== 'string' || delta === '') return [];
    const outputIndex = typeof event.output_index === 'number' ? event.output_index : 0;
    let index = state.toolIndexByOutput.get(outputIndex);
    if (index === undefined) {
      // An upstream that skipped `output_item.added` still gets its arguments
      // through: a chunk with an index but no id/name is merged by the client
      // into the call it already has at that index.
      index = state.nextToolIndex++;
      state.toolIndexByOutput.set(outputIndex, index);
      state.sawToolCall = true;
    }
    return [responsesChatChunk(state, {
      tool_calls: [{ index, function: { arguments: delta } }],
    }, null)];
  }

  if (type === 'response.completed' || type === 'response.incomplete') {
    const response = event.response as Record<string, unknown> | undefined;
    if (response) {
      state.usage = responsesUsageToChatCompletions(response.usage) ?? state.usage;
    }
    state.finished = true;
    return [responsesChatChunk(state, {}, responsesFinishReason(response ?? {}, state.sawToolCall))];
  }

  return [];
}

/**
 * Map one Responses SSE event to the chunks the client receives, adding the
 * stream's opening speaker chunk exactly once.
 *
 * An OpenAI stream names the speaker in its first chunk — `delta: {role}` with no
 * content — and every later chunk carries only what changed. This egress used to
 * repeat `role` on every content chunk and omit it entirely from a
 * tool-call-only answer, which `responsesEventToChatChunks` still does on its
 * own. The role chunk is prepended to the first event that yields a data chunk
 * (`finish_reason: null`); the terminal `response.completed` alone does not
 * count, so an answer carrying no content still sends no role — the same rule
 * the two Anthropic- and Gemini-shaped egresses in `handlers/chat-completions.ts`
 * apply.
 */
export function responsesStreamEventToChatChunks(
  state: ResponsesChatStreamState,
  event: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const chunks = responsesEventToChatChunks(state, event);
  if (state.roleSent) return chunks;
  const carriesData = chunks.some(chunk => {
    const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0];
    return choice !== undefined && choice.finish_reason === null;
  });
  if (!carriesData) return chunks;
  state.roleSent = true;
  return [responsesChatChunk(state, { role: 'assistant', content: '' }, null), ...chunks];
}