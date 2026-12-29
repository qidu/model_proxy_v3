/**
 * Responses API handler for Claude Proxy v3
 *
 * Handles POST /v1/responses (OpenAI Responses API format).
 * Supports native pass-through and conversions to and from Chat Completions,
 * Claude Messages, and Gemini Interactions / generateContent.
 */

import { Env } from '../types/shared.js';
import { Logger, createLogger, logPipelineStage, logPipelineHeaders, observeStream } from '../utils/logger.js';
import { OpenAIRequest, OpenAIResponse } from '../types/openai.js';
import { handleResponsesApiError, createResponsesErrorResponse, ResponsesApiError } from '../utils/errors.js';
import { addForwardedHeaders, pickUpstreamAccelHeaders } from '../utils/routing.js';
import { normalizeOpenAIAuthHeaders, ensureStructuredOutputsBetaHeader, ensureMcpClientBetaHeader, repackBearerCredential } from '../utils/auth-headers.js';
import { runHook, applyAfterUpstream, type HookContext } from '../utils/request-transform.js';
import type { ModelRouteConfig } from '../utils/config-loader.js';
import { createUpstreamAbortSignal, getUpstreamBodyTimeoutMs } from '../utils/fetch-timeout.js';
import { convertResponsesToChatCompletions, getNamespaceMap, getCustomTools, extractAllowedTools, NamespaceMap } from '../converters/responses-to-completions.js';
import { convertCompletionsToResponses, convertCompletionsToCompactedResponse, createCustomToolInputExtractor, type CustomToolInputExtractor } from '../converters/completions-to-responses.js';
import { responsesToInteractionsBody } from '../converters/responses-to-interactions-request.js';
import {
  convertInteractionToChatCompletion,
  interactionsAsCompletionsStream,
} from '../converters/interactions-to-completions.js';
import { getConversation, saveConversation, normalizeInputToItems, getConversationThreadItems, appendConversationThreadItems } from '../utils/conversation-store.js';
import { recordResponseStatusCodeFromUpstream, recordUpstreamResponseToolCount } from '../utils/dashboard-stats.js';
import { recordUpstreamRateLimit } from '../utils/provider-quota.js';
import { constructGeminiUrl } from './gemini.js';
import { responsesToClaudeBody } from '../converters/responses-to-claude-request.js';
import { responsesToGeminiBody } from '../converters/responses-to-gemini-request.js';
import {
  createGeminiResponsesStreamState,
  geminiChunkToResponsesEvents,
  geminiResponsesCreatedEvent,
  geminiResponsesFailedEvent,
  geminiToResponsesResponse,
} from '../converters/gemini-to-responses.js';
import { postJsonWithSpool } from '../utils/spool-json.js';
import { collectBlobRefs } from '../utils/blob-refs.js';
import { createRefAwareJsonBody } from '../utils/ref-serializer.js';
import { receiveResponseBody, receiveJsonResponse, withResponseText } from '../utils/spool-response.js';
import { admitResponseMaterialization, type AdmissionLease } from '../utils/spool-admission.js';
import { getSpoolConfig } from '../utils/spool.js';
import {
  detectResponsesSpec,
  canonicalizeOpenResponsesRequestForOpenAI,
  formatOpenResponsesResource,
  createOpenResponsesSseTransformStream,
} from '../utils/responses-spec.js';

/**
 * Short-lived store: tool call ID → reasoning_content string.
 *
 * When a thinking-mode upstream (DeepSeek) returns reasoning_content alongside
 * tool_calls, the Codex SDK echoes back the tool_calls on the next turn but
 * does NOT include the reasoning.  The upstream then rejects with
 * "reasoning_content must be passed back".
 *
 * We solve this server-side: store the reasoning keyed by each call_id from
 * the response, then look it up when those call_ids appear in a later request
 * and inject reasoning_content onto the assistant messages we create.
 *
 * Entries expire after 10 minutes, but expiration is lazy: an entry is removed
 * only when its key is looked up.
 */
const reasoningByCallId = new Map<string, { reasoning: string; expiry: number }>();
const REASONING_TTL_MS = 10 * 60 * 1000; // 10 minutes

function storeReasoningForCalls(callIds: string[], reasoning: string) {
  if (!reasoning || callIds.length === 0) return;
  const expiry = Date.now() + REASONING_TTL_MS;
  for (const id of callIds) {
    reasoningByCallId.set(id, { reasoning, expiry });
  }
}

function lookupReasoningForCall(callId: string): string | undefined {
  const entry = reasoningByCallId.get(callId);
  if (!entry) return undefined;
  if (Date.now() > entry.expiry) {
    reasoningByCallId.delete(callId);
    return undefined;
  }
  return entry.reasoning;
}

/**
 * Handle responses API request
 */
export async function handleResponsesRequest(
  request: Request,
  targetUrl: string,
  authHeaders: Record<string, string>,
  requestId: string,
  modelId?: string,
  env?: Env,
  logger?: Logger,
  upstreamMode?: string,
  route?: ModelRouteConfig,
): Promise<Response> {
  const activeLogger = logger ?? createLogger((env ?? {}) as Record<string, unknown>);

  const requestBody = await request.json() as Record<string, unknown>;
  // §5.3: the egress shape is decided per sub-path, not here, and never by
  // expanding. Every branch below is ref-aware. The three converting branches
  // carry the ref through converters that honour `isBlobRef` instead of reading
  // the payload as a string, and their send streams each blob at its ref's
  // position (shape 3 — `postJsonWithSpool` re-detects the refs, and the Gemini
  // branch's synthetic request is re-parsed by a handler that decides the same
  // way for itself); the native Responses passthrough keeps the refs and streams
  // at its own send. Expanding here would leave those sends nothing to stream,
  // and the only consumer above dispatch reads scalars/text.
  logPipelineStage(activeLogger, requestId, 'inbound', '/v1/responses', requestBody);
  logPipelineHeaders(activeLogger, requestId, 'inbound', '/v1/responses', request.headers);
  const isStreaming = requestBody.stream === true;
  // Alias (modelId) takes precedence over the body's model field, matching the pattern
  // used by the messages handler: `const targetModelId = modelId || claudeRequest.model`
  const model = modelId || (requestBody.model as string) || 'unknown';

  const clientSpec = detectResponsesSpec(requestBody);
  const isOpenResponsesUpstream = upstreamMode === 'open-responses' || route?.upstreamMode === 'open-responses';
  const effectiveRequestBody = clientSpec === 'open-responses' && !isOpenResponsesUpstream
    ? canonicalizeOpenResponsesRequestForOpenAI(requestBody)
    : requestBody;

  activeLogger.debug(requestId, `Responses API request (stream=${isStreaming}, mode=${upstreamMode}, spec=${clientSpec}, model=${model}): ${targetUrl}`);

  // Handle based on upstream mode
  if (upstreamMode === 'openai-completions') {
    // Convert Responses API format to Chat Completions format
    const res = await handleAsCompletions(request, targetUrl, authHeaders, requestId, model, activeLogger, effectiveRequestBody, isStreaming, env, route, upstreamMode);
    return clientSpec === 'open-responses'
      ? adaptConverterResponseToOpenResponses(res, requestBody, activeLogger, requestId)
      : res;
  }

  if (upstreamMode === 'anthropic-messages') {
    const res = await handleAsAnthropicMessages(request, targetUrl, authHeaders, requestId, model, activeLogger, effectiveRequestBody, isStreaming, env, route, upstreamMode);
    return clientSpec === 'open-responses'
      ? adaptConverterResponseToOpenResponses(res, requestBody, activeLogger, requestId)
      : res;
  }

  if (upstreamMode === 'gemini-interactions') {
    const res = await handleAsGeminiInteractions(request, targetUrl, authHeaders, requestId, model, activeLogger, effectiveRequestBody, isStreaming, env, route);
    return clientSpec === 'open-responses'
      ? adaptConverterResponseToOpenResponses(res, requestBody, activeLogger, requestId)
      : res;
  }

  if (upstreamMode === 'gemini-generatecontent') {
    const res = await handleAsGemini(request, targetUrl, authHeaders, requestId, model, activeLogger, effectiveRequestBody, isStreaming, env, route, upstreamMode);
    return clientSpec === 'open-responses'
      ? adaptConverterResponseToOpenResponses(res, requestBody, activeLogger, requestId)
      : res;
  }

  // Default: Pass through to OpenAI Responses API upstream
  return handleAsPassthrough(
    request,
    targetUrl,
    authHeaders,
    requestId,
    activeLogger,
    effectiveRequestBody,
    isStreaming,
    env,
    route,
    clientSpec === 'open-responses' && !isOpenResponsesUpstream ? requestBody : undefined,
  );
}

/**
 * Adapt a 200 converter response (JSON or SSE) to Open Responses shape when
 * the `/v1/responses` request was classified as `open-responses`.
 */
async function adaptConverterResponseToOpenResponses(
  res: Response,
  originalRequestBody: Record<string, unknown>,
  logger: Logger,
  requestId: string,
): Promise<Response> {
  if (!res.ok) return res;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream') && res.body) {
    return new Response(
      res.body.pipeThrough(createOpenResponsesSseTransformStream(originalRequestBody, { fillRequiredFields: true })),
      { status: res.status, headers: res.headers },
    );
  }
  if (contentType.includes('application/json')) {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const formatted = formatOpenResponsesResource(
          parsed as Record<string, unknown>,
          originalRequestBody,
          { fillRequiredFields: true },
        );
        return new Response(JSON.stringify(formatted), { status: res.status, headers: res.headers });
      }
    } catch {
      logger.warn(requestId, '[responses] Open Responses adaptation skipped: converter response was not valid JSON');
    }
    return new Response(text, { status: res.status, headers: res.headers });
  }
  return res;
}

/**
 * Handle GET /v1/responses/{response_id} and GET /v1/responses/{response_id}/input_items.
 *
 * Served entirely from the in-memory conversation store (no upstream call).
 * Only available when CONVERSATION_STATE is enabled; otherwise 404. Unknown,
 * expired, or unstored (store: false) response IDs also return 404.
 */
export function handleResponsesRetrievalRequest(
  responseId: string,
  wantInputItems: boolean,
  requestId: string,
  env?: Env,
  logger?: Logger,
): Response {
  const conversationEnabled = env?.CONVERSATION_STATE === 'true' || env?.CONVERSATION_STATE === '1';
  const notFound = (message: string): Response => createResponsesErrorResponse(
    new ResponsesApiError(message, 404, 'not_found'),
    requestId,
  );

  if (!conversationEnabled) {
    logger?.debug(requestId, `[conversation] GET retrieval for ${responseId} but CONVERSATION_STATE is not enabled`);
    return notFound(`Response ${responseId} not found (conversation state is not enabled on this proxy instance).`);
  }

  const entry = getConversation(responseId);
  if (!entry) {
    logger?.debug(requestId, `[conversation] GET retrieval for ${responseId}: not found in store (expired, unknown, or store: false)`);
    return notFound(`Response ${responseId} not found.`);
  }

  if (wantInputItems) {
    const body = { object: 'response.input_items.list', data: entry.inputItems };
    logPipelineStage(logger ?? createLogger({}), requestId, 'outbound', '/v1/responses/{id}/input_items', body);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
    });
  }

  if (!entry.response) {
    return notFound(`Response ${responseId} has no stored response object.`);
  }
  logPipelineStage(logger ?? createLogger({}), requestId, 'outbound', '/v1/responses/{id}', entry.response);
  return new Response(JSON.stringify(entry.response), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
  });
}

/**
 * Convert a Chat Completions body to Claude Messages body.
 * Extracts the system message from the messages array and maps the rest.
 *
 * NOTE: Kept for reference only; there are no call sites. Converted routes use
 * their direct request converters instead. Do not add new call sites here.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function completionsBodyToClaudeBody(completions: OpenAIRequest, model: string): Record<string, unknown> {
  const messages = completions.messages || [];
  const systemMsg = messages.find(m => m.role === 'system');
  const otherMessages = messages.filter(m => m.role !== 'system');

  const claudeBody: Record<string, unknown> = {
    model,
    messages: otherMessages.map(m => {
      if (m.tool_calls) {
        return {
          role: 'assistant',
          content: m.tool_calls.map(tc => ({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: (() => { try { return JSON.parse(tc.function.arguments); } catch { return {}; } })(),
          })),
        };
      }
      if (m.role === 'tool') {
        return {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: m.tool_call_id,
            content: m.content ?? '',
          }],
        };
      }
      return { role: m.role, content: m.content ?? '' };
    }),
    max_tokens: completions.max_tokens ?? 4096,
    stream: completions.stream === true,
  };

  if (systemMsg) claudeBody.system = systemMsg.content;
  if (completions.temperature !== undefined) claudeBody.temperature = completions.temperature;
  if (completions.top_p !== undefined) claudeBody.top_p = completions.top_p;
  if (completions.stop !== undefined) claudeBody.stop_sequences = Array.isArray(completions.stop) ? completions.stop : [completions.stop];

  if (completions.tools && completions.tools.length > 0) {
    claudeBody.tools = completions.tools.map(t => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters ?? { type: 'object', properties: {} },
    }));
  }

  return claudeBody;
}

function restoreResponseToolName(
  flatName: string,
  namespaceMap?: NamespaceMap,
): { name: string; namespace?: string } {
  return namespaceMap?.get(flatName) ?? { name: flatName };
}

/**
 * The Responses `incomplete_details.reason` for a Claude `stop_reason`, or
 * `undefined` when the stop reason is a clean end of turn. Two stop reasons end
 * a turn short of finished:
 *   - `max_tokens` — the model exhausted its token budget;
 *   - `pause_turn` — the model paused a long-running turn, and the client
 *     continues it by resending the response as-is (`messages-create.md:4520`).
 * The spec's enum (`openai-response-final.md:119`) has no member for a pause,
 * and a pause is not a budget exhaustion, so it must not report one: `steered`
 * is its member for a turn that stopped at a safe, continuable boundary, making
 * it the closest continuable-boundary approximation.
 */
function claudeIncompleteReason(stopReason: unknown): 'max_output_tokens' | 'steered' | undefined {
  if (stopReason === 'max_tokens') return 'max_output_tokens';
  if (stopReason === 'pause_turn') return 'steered';
  return undefined;
}

/**
 * Convert a Claude Messages JSON response to Responses API format.
 */
function claudeResponseToResponses(
  claudeJson: Record<string, unknown>,
  model: string,
  allowedTools?: Set<string> | null,
  logger?: Logger,
  requestId?: string,
  namespaceMap?: NamespaceMap,
): Record<string, unknown> {
  const content = (claudeJson.content as Array<Record<string, unknown>>) ?? [];
  const responseId = `resp_${crypto.randomUUID().replace(/-/g, '')}`;
  const created_at = Math.floor(Date.now() / 1000);
  const msgId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  // A stop reason that leaves the response short of a clean end of turn —
  // `max_tokens` (budget exhausted) or `pause_turn` (a long-running turn the
  // model paused) — makes it terminal-incomplete, not completed.
  const incompleteReason = claudeIncompleteReason(claudeJson.stop_reason);
  const isIncomplete = incompleteReason !== undefined;
  if (claudeJson.stop_reason === 'pause_turn') {
    logger?.warn(requestId ?? '', '[responses] Claude stop_reason "pause_turn" projected as status "incomplete" (incomplete_details.reason "steered")');
  }

  const outputItems: unknown[] = [];

  // Text content
  const textBlock = content.find(c => c.type === 'text');
  if (textBlock || content.length === 0) {
    outputItems.push({
      id: msgId,
      type: 'message',
      status: isIncomplete ? 'incomplete' : 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: (textBlock?.text as string) ?? '', annotations: [] }],
    });
  }

  // Tool use content. allowedTools is a hard constraint (spec): calls to tools
  // outside the set are suppressed and reported, never returned to the client.
  let suppressedCalls = 0;
  for (const block of content) {
    if (block.type === 'tool_use') {
      const toolName = restoreResponseToolName(block.name as string, namespaceMap);
      if (allowedTools != null && !allowedTools.has(toolName.name)) {
        suppressedCalls++;
        continue;
      }
      outputItems.push({
        id: block.id ?? `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
        type: 'function_call',
        status: 'completed',
        name: toolName.name,
        ...(toolName.namespace ? { namespace: toolName.namespace } : {}),
        arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
        call_id: block.id ?? `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
      });
    }
  }
  if (suppressedCalls > 0) {
    logger?.warn(requestId ?? '', `[responses] suppressed ${suppressedCalls} tool call(s) outside allowed_tools`);
  }

  const usage = claudeJson.usage as Record<string, unknown> | undefined;
  const cachedTokens = (usage?.cache_read_input_tokens as number | undefined) ?? 0;
  return {
    id: responseId,
    object: 'response',
    created_at,
    status: isIncomplete ? 'incomplete' : 'completed',
    error: null,
    incomplete_details: isIncomplete ? { reason: incompleteReason } : null,
    model: (claudeJson.model as string) ?? model,
    output: outputItems.length > 0 ? outputItems : [{
      id: msgId,
      type: 'message',
      status: isIncomplete ? 'incomplete' : 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: '', annotations: [] }],
    }],
    usage: usage ? {
      input_tokens: usage.input_tokens ?? 0,
      output_tokens: usage.output_tokens ?? 0,
      total_tokens: ((usage.input_tokens as number) ?? 0) + ((usage.output_tokens as number) ?? 0),
      input_tokens_details: { cached_tokens: cachedTokens },
    } : undefined,
  };
}

/**
 * Convert a Claude SSE stream to a Responses API SSE stream.
 *
 * Claude SSE events: message_start, content_block_start, content_block_delta, content_block_stop, message_delta, message_stop
 * Responses SSE events: response.created, response.output_item.added, response.content_part.added, response.output_text.delta, response.output_text.done, response.output_item.done, response.completed
 */
function streamClaudeAsResponses(
  upstreamResponse: Response,
  model: string,
  requestId: string,
  logger?: Logger,
  allowedTools?: Set<string> | null,
  namespaceMap?: NamespaceMap,
): Response {
  const responseId = `resp_${crypto.randomUUID().replace(/-/g, '')}`;
  const itemId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const created_at = Math.floor(Date.now() / 1000);

  let sequenceNumber = 0;
  const nextSeq = () => sequenceNumber++;
  // Set once response.created has been written; gates the response.failed
  // terminal event in the catch below (a stream that never started must
  // surface the error as an HTTP failure instead).
  let streamStarted = false;

  const activeLogger = logger ?? createLogger({});

  function sseEvent(event: string, data: unknown): string {
    logPipelineStage(activeLogger, requestId, 'outbound', '/v1/responses (SSE)', data);
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  async function pump() {
    try {
      await writer.write(encoder.encode(sseEvent('response.created', {
        type: 'response.created',
        sequence_number: nextSeq(),
        response: { id: responseId, object: 'response', created_at, status: 'in_progress', error: null, incomplete_details: null, model, output: [] },
      })));
      streamStarted = true;

      let textPartOpened = false;
      let textOutputIndex = -1; // set when the text item is opened (tool_use blocks may claim index 0 first)
      let stopReason: string | undefined; // message_delta.delta.stop_reason
      let accumulatedText = '';
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      let buffer = '';
      // Map from Claude block index → whether it's a tool_use block
      const toolBlocks = new Map<number, { id: string; name: string; namespace?: string; arguments: string; outputIndex: number }>();
      let suppressedToolCalls = 0; // tool_use blocks rejected by allowedTools
      let nextOutputIndex = 0;

      const reader = upstreamResponse.body?.getReader();
      if (!reader) { await writer.close(); return; }

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const rawChunk = decoder.decode(value, { stream: true });
        logPipelineStage(activeLogger, requestId, 'upstream-response', upstreamResponse.url || '(upstream SSE)', rawChunk);
        buffer += rawChunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (line.startsWith('event: ')) continue; // handled separately via data
          if (!line.startsWith('data: ')) continue;
          const raw = line.slice(6).trim();
          if (!raw) continue;
          let evt: Record<string, unknown>;
          try { evt = JSON.parse(raw); } catch { continue; }

          const type = evt.type as string;

          if (type === 'message_start') {
            const msg = evt.message as Record<string, unknown> | undefined;
            const usage = msg?.usage as Record<string, unknown> | undefined;
            if (usage?.input_tokens) inputTokens = usage.input_tokens as number;
            if (usage?.cache_read_input_tokens) cachedTokens = usage.cache_read_input_tokens as number;
          } else if (type === 'content_block_start') {
            const block = evt.content_block as Record<string, unknown> | undefined;
            const idx = evt.index as number;
            if (block?.type === 'text') {
              if (!textPartOpened) {
                textOutputIndex = nextOutputIndex++;
                await writer.write(encoder.encode(sseEvent('response.output_item.added', {
                  type: 'response.output_item.added',
                  sequence_number: nextSeq(),
                  output_index: textOutputIndex,
                  item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
                })));
                await writer.write(encoder.encode(sseEvent('response.content_part.added', {
                  type: 'response.content_part.added',
                  sequence_number: nextSeq(),
                  item_id: itemId,
                  output_index: textOutputIndex,
                  content_index: 0,
                  part: { type: 'output_text', text: '', annotations: [] },
                })));
                textPartOpened = true;
              }
            } else if (block?.type === 'tool_use') {
              const toolName = restoreResponseToolName(block.name as string ?? '', namespaceMap);
              // allowedTools is a hard constraint (spec): suppress calls to
              // tools outside the set — no lifecycle events, no output entry.
              if (allowedTools != null && !allowedTools.has(toolName.name)) {
                suppressedToolCalls++;
                continue;
              }
              const outputIndex = nextOutputIndex++;
              const toolId = block.id as string ?? `call_${Date.now()}_${idx}`;
              toolBlocks.set(idx, { id: toolId, name: toolName.name, namespace: toolName.namespace, arguments: '', outputIndex });
              await writer.write(encoder.encode(sseEvent('response.output_item.added', {
                type: 'response.output_item.added',
                sequence_number: nextSeq(),
                output_index: outputIndex,
                item: {
                  id: toolId, type: 'function_call', status: 'in_progress', name: toolName.name,
                  ...(toolName.namespace ? { namespace: toolName.namespace } : {}), arguments: '', call_id: toolId,
                },
              })));
            }
          } else if (type === 'content_block_delta') {
            const delta = evt.delta as Record<string, unknown> | undefined;
            const idx = evt.index as number;
            if (delta?.type === 'text_delta') {
              const text = delta.text as string ?? '';
              accumulatedText += text;
              await writer.write(encoder.encode(sseEvent('response.output_text.delta', {
                type: 'response.output_text.delta',
                sequence_number: nextSeq(),
                item_id: itemId,
                output_index: textOutputIndex,
                content_index: 0,
                delta: text,
                logprobs: [], // Claude SSE deltas carry no logprobs
              })));
            } else if (delta?.type === 'input_json_delta') {
              const tool = toolBlocks.get(idx);
              if (tool) {
                const partial = delta.partial_json as string ?? '';
                tool.arguments += partial;
                await writer.write(encoder.encode(sseEvent('response.function_call_arguments.delta', {
                  type: 'response.function_call_arguments.delta',
                  sequence_number: nextSeq(),
                  item_id: tool.id,
                  output_index: tool.outputIndex,
                  delta: partial,
                })));
              }
            }
          } else if (type === 'content_block_stop') {
            const idx = evt.index as number;
            const tool = toolBlocks.get(idx);
            if (tool) {
              await writer.write(encoder.encode(sseEvent('response.function_call_arguments.done', {
                type: 'response.function_call_arguments.done',
                sequence_number: nextSeq(),
                item_id: tool.id,
                output_index: tool.outputIndex,
                arguments: tool.arguments,
              })));
              await writer.write(encoder.encode(sseEvent('response.output_item.done', {
                type: 'response.output_item.done',
                sequence_number: nextSeq(),
                output_index: tool.outputIndex,
                item: {
                  id: tool.id, type: 'function_call', status: 'completed', name: tool.name,
                  ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: tool.arguments, call_id: tool.id,
                },
              })));
            }
          } else if (type === 'message_delta') {
            const deltaBody = evt.delta as Record<string, unknown> | undefined;
            if (typeof deltaBody?.stop_reason === 'string') stopReason = deltaBody.stop_reason;
            const usage = evt.usage as Record<string, unknown> | undefined;
            if (usage?.input_tokens) inputTokens = usage.input_tokens as number;
            if (usage?.output_tokens) outputTokens = usage.output_tokens as number;
            if (usage?.cache_read_input_tokens) cachedTokens = usage.cache_read_input_tokens as number;
          }
        }
      }

      // A stop reason that leaves the turn short of a clean end of turn —
      // `max_tokens` or `pause_turn` — ends the open item and the response
      // terminal-incomplete, not completed.
      const incompleteReason = claudeIncompleteReason(stopReason);
      const isIncomplete = incompleteReason !== undefined;
      if (stopReason === 'pause_turn') {
        activeLogger.warn(requestId, '[responses] Claude stop_reason "pause_turn" projected as status "incomplete" (incomplete_details.reason "steered")');
      }

      if (textPartOpened) {
        await writer.write(encoder.encode(sseEvent('response.output_text.done', {
          type: 'response.output_text.done',
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: textOutputIndex,
          content_index: 0,
          text: accumulatedText,
        })));
        await writer.write(encoder.encode(sseEvent('response.content_part.done', {
          type: 'response.content_part.done',
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: textOutputIndex,
          content_index: 0,
          part: { type: 'output_text', text: accumulatedText, annotations: [] },
        })));
        await writer.write(encoder.encode(sseEvent('response.output_item.done', {
          type: 'response.output_item.done',
          sequence_number: nextSeq(),
          output_index: textOutputIndex,
          item: { id: itemId, type: 'message', status: isIncomplete ? 'incomplete' : 'completed', role: 'assistant', content: [{ type: 'output_text', text: accumulatedText, annotations: [] }] },
        })));
      }

      const outputItems: unknown[] = [];
      if (textPartOpened) {
        outputItems.push({ id: itemId, type: 'message', status: isIncomplete ? 'incomplete' : 'completed', role: 'assistant', content: [{ type: 'output_text', text: accumulatedText, annotations: [] }] });
      }
      for (const tool of toolBlocks.values()) {
        outputItems.push({
          id: tool.id, type: 'function_call', status: 'completed', name: tool.name,
          ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: tool.arguments, call_id: tool.id,
        });
      }
      if (suppressedToolCalls > 0) {
        activeLogger.warn(requestId, `[responses] suppressed ${suppressedToolCalls} tool call(s) outside allowed_tools`);
      }
      if (outputItems.length === 0) {
        // Synthesize an empty message item as a direct-reply fallback when no output
        // items remain (for example, after allowed_tools suppression). It must get
        // the full lifecycle events too: a client rebuilding state from SSE events
        // must not first see this item in the terminal payload.
        const fallbackIndex = nextOutputIndex++;
        const fallbackItem = { id: itemId, type: 'message', status: isIncomplete ? 'incomplete' : 'completed', role: 'assistant', content: [{ type: 'output_text', text: '', annotations: [] }] };
        await writer.write(encoder.encode(sseEvent('response.output_item.added', {
          type: 'response.output_item.added',
          sequence_number: nextSeq(),
          output_index: fallbackIndex,
          item: { ...fallbackItem, status: 'in_progress', content: [] },
        })));
        await writer.write(encoder.encode(sseEvent('response.content_part.added', {
          type: 'response.content_part.added',
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: fallbackIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        })));
        await writer.write(encoder.encode(sseEvent('response.content_part.done', {
          type: 'response.content_part.done',
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: fallbackIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        })));
        await writer.write(encoder.encode(sseEvent('response.output_item.done', {
          type: 'response.output_item.done',
          sequence_number: nextSeq(),
          output_index: fallbackIndex,
          item: fallbackItem,
        })));
        outputItems.push(fallbackItem);
      }

      // Terminal event: response.incomplete when the model exhausted its token
      // budget, otherwise response.completed.
      const terminalEvent = isIncomplete ? 'response.incomplete' : 'response.completed';
      await writer.write(encoder.encode(sseEvent(terminalEvent, {
        type: terminalEvent,
        sequence_number: nextSeq(),
        response: {
          id: responseId,
          object: 'response',
          created_at,
          status: isIncomplete ? 'incomplete' : 'completed',
          error: null,
          incomplete_details: isIncomplete ? { reason: incompleteReason } : null,
          model,
          output: outputItems,
          usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens, input_tokens_details: { cached_tokens: cachedTokens } },
        },
      })));

      await writer.write(encoder.encode('data: [DONE]\n\n'));
    } catch (err) {
      // Upstream failed mid-stream. Once response.created has been sent the spec
      // requires a terminal event — never leave the client with a stream that
      // just stops.
      activeLogger.error(requestId, `Responses stream (claude) failed: ${err instanceof Error ? err.message : String(err)}`);
      if (streamStarted) {
        try {
          await writer.write(encoder.encode(sseEvent('response.failed', {
            type: 'response.failed',
            sequence_number: nextSeq(),
            response: {
              id: responseId,
              object: 'response',
              created_at,
              status: 'failed',
              model,
              output: [],
              incomplete_details: null,
              error: { code: 'server_error', message: err instanceof Error ? err.message : String(err) },
            },
          })));
          await writer.write(encoder.encode('data: [DONE]\n\n'));
        } catch {
          // client is already gone; nothing more can be delivered
        }
      }
    } finally {
      await writer.close();
    }
  }

  pump();

  const streamOutHeaders = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'x-request-id': requestId,
  };
  logPipelineHeaders(activeLogger, requestId, 'outbound', '/v1/responses (SSE)', streamOutHeaders);
  return new Response(readable, { status: 200, headers: streamOutHeaders });
}

/**
 * Handle request by converting Responses API to Claude Messages format and forwarding to anthropic-messages upstream.
 */
async function handleAsAnthropicMessages(
  request: Request,
  targetUrl: string,
  authHeaders: Record<string, string>,
  requestId: string,
  model: string,
  logger: Logger,
  requestBody: Record<string, unknown>,
  isStreaming: boolean,
  env?: Env,
  route?: ModelRouteConfig,
  upstreamMode?: string,
): Promise<Response> {
  const conversationEnabled = env?.CONVERSATION_STATE === 'true' || env?.CONVERSATION_STATE === '1';
  const stateResult = applyConversationState(requestBody, conversationEnabled, logger, requestId);
  if ('error' in stateResult) return stateResult.error;
  const allowedTools = extractAllowedTools(stateResult.body);
  let claudeBody: Record<string, unknown> = responsesToClaudeBody(stateResult.body, model, { logger, requestId });
  const namespaceMap = getNamespaceMap(claudeBody as unknown as OpenAIRequest);

  // before_upstream: apply declared transforms to the upstream-format body.
  // Required for anthropic-messages routes so per-model quirks (e.g. inject
  // missing tool_result blocks for DeepSeek's Anthropic-compatible endpoint)
  // can rewrite the Anthropic-format body before fetch.
  // Paired with the body *before* the transforms run, not after, so the configured
  // `anthropic_beta_map` stays authoritative — `filter_anthropic_beta` is what drops
  // or renames beta entries, and a header added past it reaches a gateway that asked
  // for it to be gone (see the same call in `handlers/openai.ts`). With no map the
  // builtin passes the header through unchanged.
  ensureMcpClientBetaHeader(authHeaders, claudeBody);
  ensureStructuredOutputsBetaHeader(authHeaders, claudeBody);

  if (route) {
    const hookCtx: HookContext = {
      hook: 'before_upstream',
      route,
      upstreamMode: upstreamMode || 'anthropic-messages',
      clientModel: model,
      requestId,
      streaming: isStreaming,
      logger,
    };
    ({ body: claudeBody, headers: authHeaders } = runHook('before_upstream', { body: claudeBody, headers: authHeaders }, hookCtx));
  }

  logger.debug(requestId, `Responses->anthropic-messages: ${JSON.stringify(claudeBody).substring(0, 500)}`);
  if (Array.isArray(claudeBody.messages)) {
    logger.debug(requestId, `Responses->anthropic-messages msg structure: ${JSON.stringify((claudeBody.messages as Array<Record<string, unknown>>).map(m => ({ role: m.role, content: Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>).map(b => b.type === 'tool_use' ? `tu:${b.id}` : b.type === 'tool_result' ? `tr:${b.tool_use_id}` : String(b.type)) : `str:${String(m.content).substring(0, 20)}` })))}`);
  }
  logPipelineStage(logger, requestId, 'upstream-request', targetUrl, claudeBody);
  const anthropicFetchHeaders = {
    'Content-Type': 'application/json',
    ...addForwardedHeaders(normalizeOpenAIAuthHeaders(authHeaders, targetUrl), request),
  };
  logPipelineHeaders(logger, requestId, 'upstream-request', targetUrl, anthropicFetchHeaders);
  const response = await postJsonWithSpool(targetUrl, claudeBody, {
    headers: anthropicFetchHeaders,
    signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
  });

  logPipelineHeaders(logger, requestId, 'upstream-response', targetUrl, response.headers);
  recordResponseStatusCodeFromUpstream(response.status);
  recordUpstreamResponseToolCount('anthropic-messages', 0);
  recordUpstreamRateLimit(model, (name) => response.headers.get(name), targetUrl);

  if (!response.ok) {
    const upstreamBody = await withResponseText(response, requestId, logger, targetUrl, (text) => text, request.signal);
    logger.error(requestId, `Responses->anthropic-messages error: ${response.status}, URL: ${targetUrl}`);
    handleResponsesApiError(response, 'Responses API (via anthropic-messages)', { url: targetUrl, upstreamBody });
  }

  if (isStreaming) {
    return streamClaudeAsResponses(response, model, requestId, logger, allowedTools, namespaceMap);
  }

  // §5.7: one bounded receive instead of `response.text()` — above
  // `threshold_bytes` the body lives on this response's spill while it is
  // received and is read back from disk for the single parse, `max_response_bytes`
  // caps it, and both the spill and the §5.9 lease are released before the client
  // is answered. The receive emits the `upstream-response` stage line itself, so
  // the explicit `logPipelineStage` call and the 500-character debug preview that
  // stood beside it are gone; the stage line carries the whole body at trace
  // level, which the preview only truncated.
  const claudeJson = await receiveJsonResponse<Record<string, unknown>>(
    response, requestId, logger, targetUrl, request.signal,
  );
  const responsesResponse = claudeResponseToResponses(claudeJson, model, allowedTools, logger, requestId, namespaceMap);
  logPipelineStage(logger, requestId, 'outbound', '/v1/responses', responsesResponse);

  const outHeaders = { 'Content-Type': 'application/json', 'x-request-id': requestId };
  logPipelineHeaders(logger, requestId, 'outbound', '/v1/responses', outHeaders);
  return new Response(JSON.stringify(responsesResponse), { status: 200, headers: outHeaders });
}

async function handleAsGeminiInteractions(
  request: Request,
  targetUrl: string,
  authHeaders: Record<string, string>,
  requestId: string,
  model: string,
  logger: Logger,
  requestBody: Record<string, unknown>,
  isStreaming: boolean,
  env?: Env,
  route?: ModelRouteConfig,
): Promise<Response> {
  const conversationEnabled = env?.CONVERSATION_STATE === 'true' || env?.CONVERSATION_STATE === '1';
  const stateResult = applyConversationState(requestBody, conversationEnabled, logger, requestId);
  if ('error' in stateResult) return stateResult.error;
  let effectiveBody = stateResult.body;
  if (route) {
    ({ body: effectiveBody } = runHook('before_conversion', { body: effectiveBody, headers: authHeaders }, {
      hook: 'before_conversion', route, upstreamMode: 'gemini-interactions',
      clientModel: model, requestId, streaming: isStreaming, logger,
    }));
  }
  const allowedTools = extractAllowedTools(effectiveBody);
  let interactionsBody = responsesToInteractionsBody(effectiveBody, model, { logger, requestId });
  const namespaceMap = getNamespaceMap(interactionsBody as unknown as OpenAIRequest);
  const headers = { ...authHeaders };
  repackBearerCredential(headers, 'x-goog-api-key');
  if (route) {
    ({ body: interactionsBody, headers: authHeaders } = runHook('before_upstream', { body: interactionsBody, headers }, {
      hook: 'before_upstream', route, upstreamMode: 'gemini-interactions',
      clientModel: model, requestId, streaming: isStreaming, logger,
    }));
  } else {
    authHeaders = headers;
  }
  const fetchHeaders = {
    'Content-Type': 'application/json',
    ...addForwardedHeaders(authHeaders, request),
  };
  logPipelineStage(logger, requestId, 'upstream-request', targetUrl, interactionsBody);
  logPipelineHeaders(logger, requestId, 'upstream-request', targetUrl, fetchHeaders);
  let response = await postJsonWithSpool(targetUrl, interactionsBody, {
    headers: fetchHeaders,
    signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
  });
  if (route) {
    response = await applyAfterUpstream(response, {
      hook: 'after_upstream', route, upstreamMode: 'gemini-interactions',
      clientModel: model, requestId, streaming: isStreaming, logger, signal: request.signal,
    });
  }
  logPipelineHeaders(logger, requestId, 'upstream-response', targetUrl, response.headers);
  recordResponseStatusCodeFromUpstream(response.status);
  recordUpstreamRateLimit(model, name => response.headers.get(name), targetUrl);
  if (!response.ok) {
    const upstreamBody = await withResponseText(response, requestId, logger, targetUrl, text => text, request.signal);
    handleResponsesApiError(response, 'Responses API (via gemini-interactions)', { url: targetUrl, upstreamBody });
  }
  if (isStreaming) {
    const completions = interactionsAsCompletionsStream(response, model, requestId, logger);
    return streamCompletionsAsResponses(completions, model, requestId, logger, undefined, undefined, namespaceMap, allowedTools);
  }
  const interaction = await receiveJsonResponse<Record<string, unknown>>(
    response, requestId, logger, targetUrl, request.signal,
  );
  const completion = convertInteractionToChatCompletion(interaction, model, requestId, { logger, requestId });
  const responsesResponse = convertCompletionsToResponses(
    completion as unknown as OpenAIResponse, model, namespaceMap, { allowedTools, logger, requestId },
  );
  logPipelineStage(logger, requestId, 'outbound', '/v1/responses', responsesResponse);
  const outHeaders = { 'Content-Type': 'application/json', 'x-request-id': requestId };
  logPipelineHeaders(logger, requestId, 'outbound', '/v1/responses', outHeaders);
  return new Response(JSON.stringify(responsesResponse), { status: 200, headers: outHeaders });
}

async function handleAsGemini(
  request: Request,
  targetUrl: string,
  authHeaders: Record<string, string>,
  requestId: string,
  model: string,
  logger: Logger,
  requestBody: Record<string, unknown>,
  isStreaming: boolean,
  env?: Env,
  route?: ModelRouteConfig,
  upstreamMode?: string,
): Promise<Response> {
  const conversationEnabled = env?.CONVERSATION_STATE === 'true' || env?.CONVERSATION_STATE === '1';
  const stateResult = applyConversationState(requestBody, conversationEnabled, logger, requestId);
  if ('error' in stateResult) return stateResult.error;
  let effectiveBody = stateResult.body;
  if (route) {
    const hookCtx: HookContext = {
      hook: 'before_conversion', route, upstreamMode: upstreamMode || 'gemini-generatecontent',
      clientModel: model, requestId, streaming: isStreaming, logger,
    };
    ({ body: effectiveBody } = runHook('before_conversion', { body: effectiveBody, headers: authHeaders }, hookCtx));
  }
  const allowedTools = extractAllowedTools(effectiveBody);
  let geminiBody = await responsesToGeminiBody(effectiveBody, model, { logger, requestId });
  const namespaceMap = getNamespaceMap(geminiBody as unknown as OpenAIRequest);
  let fullTargetUrl = constructGeminiUrl(targetUrl, request, geminiBody, model);
  if (isStreaming) {
    fullTargetUrl = fullTargetUrl.replace(/:generateContent(\?|$)/, ':streamGenerateContent$1');
    if (!fullTargetUrl.includes('alt=sse')) fullTargetUrl += (fullTargetUrl.includes('?') ? '&' : '?') + 'alt=sse';
  }

  let headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...addForwardedHeaders(authHeaders, request),
  };
  if (route) {
    const hookCtx: HookContext = {
      hook: 'before_upstream', route, upstreamMode: upstreamMode || 'gemini-generatecontent',
      clientModel: model, requestId, streaming: isStreaming, logger,
    };
    ({ body: geminiBody, headers } = runHook('before_upstream', { body: geminiBody, headers }, hookCtx));
  }
  logPipelineStage(logger, requestId, 'upstream-request', fullTargetUrl, geminiBody);
  logPipelineHeaders(logger, requestId, 'upstream-request', fullTargetUrl, headers);
  let response = await postJsonWithSpool(fullTargetUrl, geminiBody, {
    headers,
    signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
  });
  if (route) {
    response = await applyAfterUpstream(response, {
      hook: 'after_upstream', route, upstreamMode: upstreamMode || 'gemini-generatecontent',
      clientModel: model, requestId, streaming: isStreaming, logger, signal: request.signal,
    });
  }
  logPipelineHeaders(logger, requestId, 'upstream-response', fullTargetUrl, response.headers);
  recordResponseStatusCodeFromUpstream(response.status);
  recordUpstreamResponseToolCount(upstreamMode || 'gemini-generatecontent', 0);
  recordUpstreamRateLimit(model, name => response.headers.get(name), fullTargetUrl);
  if (!response.ok) {
    const upstreamBody = await withResponseText(response, requestId, logger, fullTargetUrl, text => text, request.signal);
    handleResponsesApiError(response, 'Responses API (direct gemini)', { url: fullTargetUrl, upstreamBody });
  }

  if (isStreaming) return streamGeminiAsResponses(response, model, requestId, logger, allowedTools, namespaceMap);
  const geminiJson = await receiveJsonResponse<Record<string, unknown>>(
    response, requestId, logger, fullTargetUrl, request.signal,
  );
  const responsesResponse = geminiToResponsesResponse(geminiJson, model, requestId, { logger, requestId, allowedTools, namespaceMap });
  logPipelineStage(logger, requestId, 'outbound', '/v1/responses', responsesResponse);
  return new Response(JSON.stringify(responsesResponse), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
  });
}

function streamGeminiAsResponses(
  upstream: Response,
  model: string,
  requestId: string,
  logger: Logger,
  allowedTools: Set<string> | null,
  namespaceMap?: NamespaceMap,
): Response {
  const contentType = upstream.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    throw new Error(`Gemini upstream answered a streaming request with '${contentType || '(no content-type)'}' instead of text/event-stream`);
  }
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const state = createGeminiResponsesStreamState(model);

  const writeEvent = async (event: Record<string, unknown>): Promise<void> => {
    logPipelineStage(logger, requestId, 'outbound', '/v1/responses (SSE)', event);
    await writer.write(encoder.encode(`event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`));
  };
  const processEvent = async (rawEvent: string): Promise<void> => {
    if (state.finished) return;
    const data = rawEvent.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') return;
    const chunk = JSON.parse(data) as Record<string, unknown>;
    for (const event of geminiChunkToResponsesEvents(state, chunk, { logger, requestId, allowedTools, namespaceMap })) {
      await writeEvent(event);
    }
  };

  (async () => {
    try {
      if (!upstream.body) throw new Error('Gemini upstream returned an empty stream');
      await writeEvent(geminiResponsesCreatedEvent(state));
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const rawChunk = decoder.decode(value, { stream: true });
        logPipelineStage(logger, requestId, 'upstream-response', upstream.url || '(upstream SSE)', rawChunk);
        buffer += rawChunk;
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || '';
        for (const event of events) await processEvent(event);
      }
      buffer += decoder.decode();
      if (buffer.trim()) await processEvent(buffer);
      if (!state.finished) throw new Error(`Gemini stream ended before a finishReason (request ${requestId})`);
      await writer.write(encoder.encode('data: [DONE]\n\n'));
      await writer.close();
    } catch (error) {
      const message = (error as Error).message;
      logger.error(requestId, `Responses direct Gemini streaming error: ${message}`);
      if (!state.finished) {
        try {
          await writeEvent(geminiResponsesFailedEvent(state, message));
          await writer.write(encoder.encode('data: [DONE]\n\n'));
          await writer.close();
        } catch {
          await writer.abort();
        }
      } else {
        await writer.abort();
      }
    }
  })();

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
      'Connection': 'keep-alive', 'x-request-id': requestId,
    },
  });
}

/**
 * Resolve conversation state for a Responses request on a converter path.
 * Merges `previous_response_id` history (prior input + output, in that order)
 * and `conversation` thread items in front of the new input, and strips the
 * stateful fields so they never reach a non-Responses upstream.
 *
 * When CONVERSATION_STATE is enabled, a referenced previous_response_id that is
 * not in the store (expired, evicted, or store:false) fails the request with
 * `previous_response_not_found` — continuing without the prior context would
 * silently answer a different conversation than the client asked about. When
 * state is disabled the field is ignored (dropped) as before.
 */
function applyConversationState(
  requestBody: Record<string, unknown>,
  conversationEnabled: boolean,
  logger: Logger,
  requestId: string,
): { body: Record<string, unknown>; conversationId?: string; newInputItems: unknown[]; mergedInput: unknown[] } | { error: Response } {
  const previousResponseId = requestBody.previous_response_id as string | undefined;
  // `conversation`: string (ConversationID) or { id } (ResponseConversationParam).
  const conversationParam = requestBody.conversation as string | { id?: string } | undefined;
  const conversationId = typeof conversationParam === 'string'
    ? conversationParam
    : conversationParam?.id;
  // Spec: `previous_response_id` "Cannot be used in conjunction with `conversation`".
  if (previousResponseId && conversationId) {
    return {
      error: createResponsesErrorResponse(
        new ResponsesApiError('previous_response_id and conversation cannot be used together.', 400, 'invalid_request', 'previous_response_id'),
        requestId,
      ),
    };
  }

  // Normalize current input to an item array so we can prepend prior history
  const newInputItems = normalizeInputToItems(requestBody.input);
  let mergedInput: unknown[] = newInputItems;

  // If conversation caching is on and client references a prior response,
  // prepend [prior_input_items, prior_output_items] before the new input.
  if (conversationEnabled && previousResponseId) {
    const prior = getConversation(previousResponseId);
    if (prior) {
      mergedInput = [...prior.inputItems, ...prior.outputItems, ...mergedInput];
      logger.debug(requestId, `[conversation] loaded prior=${previousResponseId} (${prior.inputItems.length + prior.outputItems.length} items prepended)`);
    } else {
      logger.debug(requestId, `[conversation] previous_response_id=${previousResponseId} not found in store (expired or unknown)`);
      return {
        error: createResponsesErrorResponse(
          new ResponsesApiError(`Previous response with id '${previousResponseId}' not found.`, 404, 'not_found', 'previous_response_id', 'previous_response_not_found'),
          requestId,
        ),
      };
    }
  }

  // Conversation mode: prepend the accumulated thread items to the new input.
  if (conversationEnabled && conversationId) {
    const threadItems = getConversationThreadItems(conversationId);
    if (threadItems) {
      mergedInput = [...threadItems, ...mergedInput];
      logger.debug(requestId, `[conversation] loaded thread=${conversationId} (${threadItems.length} items prepended)`);
    } else {
      logger.debug(requestId, `[conversation] starting new thread=${conversationId}`);
    }
  }

  // Build effective request body: use merged input, drop stateful fields
  // (non-Responses upstreams do not understand them)
  const body: Record<string, unknown> = { ...requestBody, input: mergedInput };
  delete body.previous_response_id;
  delete body.conversation;
  return { body, conversationId, newInputItems, mergedInput };
}

/**
 * Handle request by converting Responses API format to Chat Completions
 */
async function handleAsCompletions(
  request: Request,
  targetUrl: string,
  authHeaders: Record<string, string>,
  requestId: string,
  model: string,
  logger: Logger,
  requestBody: Record<string, unknown>,
  isStreaming: boolean,
  env?: Env,
  route?: ModelRouteConfig,
  upstreamMode?: string,
): Promise<Response> {
  const conversationEnabled = env?.CONVERSATION_STATE === 'true' || env?.CONVERSATION_STATE === '1';
  const stateResult = applyConversationState(requestBody, conversationEnabled, logger, requestId);
  if ('error' in stateResult) return stateResult.error;
  const { conversationId, newInputItems, mergedInput } = stateResult;
  // Spec default: store=true. store=false → the response is not stored for
  // retrieval or continuation, so skip all conversation-state saves below.
  const storeResponse = requestBody.store !== false;

  let effectiveBody: Record<string, unknown> = stateResult.body;

  // before_conversion: client-schema transforms before format conversion
  if (route) {
    const hookCtxConv: HookContext = {
      hook: 'before_conversion',
      route,
      upstreamMode: upstreamMode || 'openai-completions',
      clientModel: model,
      requestId,
      streaming: isStreaming,
      logger,
    };
    ({ body: effectiveBody } = runHook('before_conversion', { body: effectiveBody, headers: authHeaders }, hookCtxConv));
  }

  // Convert Responses API request to Chat Completions format
  const completionsRequest = convertResponsesToChatCompletions(effectiveBody, model, { logger, requestId });
  const namespaceMap = getNamespaceMap(completionsRequest);
  const customTools = getCustomTools(completionsRequest);
  // allowed_tools is a hard constraint (spec): completions upstreams cannot
  // express it, so it is enforced here on the response side.
  const allowedTools = extractAllowedTools(effectiveBody);

  // Inject stored reasoning_content onto any assistant messages that have tool_calls
  // whose IDs were recorded from a prior thinking-mode response (DeepSeek requires
  // reasoning_content to be passed back when continuing a thinking-mode conversation).
  for (const msg of completionsRequest.messages) {
    if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      const msgAny = msg as unknown as Record<string, unknown>;
      if (!msgAny.reasoning_content) {
        // Try each call_id until we find stored reasoning
        for (const tc of msg.tool_calls) {
          const stored = lookupReasoningForCall(tc.id);
          if (stored) {
            msgAny.reasoning_content = stored;
            logger.debug(requestId, `[reasoning] injected stored reasoning_content for call_id=${tc.id}`);
            break;
          }
        }
      }
    }
  }

  logger.debug(requestId, `Converted to completions format: ${JSON.stringify(completionsRequest)}`);

  // before_upstream: apply declared transforms to the upstream body.
  // (max_tokens → max_completion_tokens rename handled by the transform engine)
  let upstreamBodyResponses: Record<string, unknown> = completionsRequest as unknown as Record<string, unknown>;
  if (route) {
    const hookCtx: HookContext = {
      hook: 'before_upstream',
      route,
      upstreamMode: upstreamMode || 'openai-completions',
      clientModel: model || 'unknown',
      requestId,
      streaming: isStreaming,
      logger,
    };
    ({ body: upstreamBodyResponses, headers: authHeaders } = runHook('before_upstream', { body: upstreamBodyResponses, headers: authHeaders }, hookCtx));
  }
  logPipelineStage(logger, requestId, 'upstream-request', targetUrl, upstreamBodyResponses);
  const completionsFetchHeaders = {
    'Content-Type': 'application/json',
    ...addForwardedHeaders(normalizeOpenAIAuthHeaders(authHeaders, targetUrl), request),
  };
  logPipelineHeaders(logger, requestId, 'upstream-request', targetUrl, completionsFetchHeaders);
  let response = await postJsonWithSpool(targetUrl, upstreamBodyResponses, {
    headers: completionsFetchHeaders,
    signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
  });

  if (route) {
    response = await applyAfterUpstream(response, {
      hook: 'after_upstream', route, upstreamMode: upstreamMode || 'openai-completions',
      clientModel: model, requestId, streaming: isStreaming, logger,
    });
  }

  logPipelineHeaders(logger, requestId, 'upstream-response', targetUrl, response.headers);
  recordResponseStatusCodeFromUpstream(response.status);
  recordUpstreamResponseToolCount('openai-completions', 0);
  recordUpstreamRateLimit(model, (name) => response.headers.get(name), targetUrl);

  if (!response.ok) {
    const bodyPreview = JSON.stringify(completionsRequest);
    const upstreamErrorBody = await withResponseText(response, requestId, logger, targetUrl, (text) => text, request.signal);
    logger.debug(requestId, `Responses->Completions API error code: ${response.status}, URL: ${targetUrl}`);
    handleResponsesApiError(response, 'Responses API (via Completions)', { url: targetUrl, status: response.status, body: bodyPreview, upstreamBody: upstreamErrorBody });
  }

  if (isStreaming) {
    // onComplete saves the conversation state after the stream finishes
    const onComplete = conversationEnabled && storeResponse
      ? (responseId: string, outputItems: unknown[], completedResponse?: Record<string, unknown>) => {
          saveConversation(responseId, mergedInput, outputItems, completedResponse);
          if (conversationId) {
            appendConversationThreadItems(conversationId, [...newInputItems, ...outputItems]);
          }
          logger.debug(requestId, `[conversation] saved responseId=${responseId} (${mergedInput.length} input + ${outputItems.length} output items)`);
        }
      : undefined;
    return streamCompletionsAsResponses(response, model, requestId, logger, onComplete, conversationId, namespaceMap, allowedTools, customTools);
  }

  // Convert Chat Completions response back to Responses API format.
  // §5.7: the same bounded receive as the anthropic-messages branch above — one
  // parse, `max_response_bytes` enforced, nothing of the spool outliving the call.
  // The explicit `upstream-response` stage line and its 1000-character debug
  // preview are gone; the receive logs that stage itself.
  const completionsResponse = await receiveJsonResponse<OpenAIResponse>(
    response, requestId, logger, targetUrl, request.signal,
  );
  const responsesResponse = convertCompletionsToResponses(completionsResponse, model, namespaceMap, { allowedTools, customTools, logger, requestId });
  if (conversationId) {
    (responsesResponse as unknown as Record<string, unknown>).conversation = conversationId;
  }
  logPipelineStage(logger, requestId, 'outbound', '/v1/responses', responsesResponse);

  // Save conversation state for next turn
  if (conversationEnabled && storeResponse) {
    saveConversation(responsesResponse.id, mergedInput, responsesResponse.output, responsesResponse as unknown as Record<string, unknown>);
    if (conversationId) {
      appendConversationThreadItems(conversationId, [...newInputItems, ...responsesResponse.output]);
    }
    logger.debug(requestId, `[conversation] saved responseId=${responsesResponse.id} (${mergedInput.length} input + ${responsesResponse.output.length} output items)`);
  }

  const outHeaders = { ...pickUpstreamAccelHeaders(response), 'Content-Type': 'application/json', 'x-request-id': requestId };
  logPipelineHeaders(logger, requestId, 'outbound', '/v1/responses', outHeaders);
  return new Response(JSON.stringify(responsesResponse), { status: 200, headers: outHeaders });
}

/**
 * Transform a Chat Completions SSE stream into a Responses API SSE stream.
 *
 * Chat Completions events look like:
 *   data: {"id":"...","choices":[{"delta":{"content":"hi"},"index":0}],"model":"..."}
 *
 * Responses API events emitted here:
 *   response.created           – once at start
 *   response.output_item.added – once (message item)
 *   response.content_part.added – once (output_text part)
 *   response.output_text.delta  – one per token chunk
 *   response.output_text.done   – once at end of text
 *   response.output_item.done   – once (message item)
 *   response.completed          – once at end with usage
 */
function streamCompletionsAsResponses(
  upstreamResponse: Response,
  model: string,
  requestId: string,
  logger?: Logger,
  onComplete?: (responseId: string, outputItems: unknown[], completedResponse?: Record<string, unknown>) => void,
  conversationId?: string,
  namespaceMap?: NamespaceMap,
  allowedTools?: Set<string> | null,
  customTools?: Set<string>,
): Response {
  // Given a possibly-flattened tool name, restores the original `name`/`namespace`
  // split recorded by convertResponsesToChatCompletions, if it was a namespaced tool.
  const splitNamespace = (flatName: string): { name: string; namespace?: string } => {
    const entry = namespaceMap?.get(flatName);
    if (!entry) return { name: flatName };
    return { name: entry.name, namespace: entry.namespace };
  };
  const responseId = `resp_${crypto.randomUUID().replace(/-/g, '')}`;
  const itemId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const created_at = Math.floor(Date.now() / 1000);

  let sequenceNumber = 0;
  const nextSeq = () => sequenceNumber++;
  // Set once response.created has been written; gates the response.failed
  // terminal event in the catch below (a stream that never started must
  // surface the error as an HTTP failure instead).
  let streamStarted = false;

  const activeLogger = logger ?? createLogger({});

  function sseEvent(event: string, data: unknown): string {
    logPipelineStage(activeLogger, requestId, 'outbound', '/v1/responses (SSE)', data);
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  // Accumulated state for tool calls streamed as indexed fragments.
  // Map from tool-call index -> { id, name, arguments, isCustom, customExtractor? }
  type ToolCallAccum = {
    id: string;
    name: string;
    arguments: string;
    isCustom: boolean;
    customExtractor?: CustomToolInputExtractor;
  };

  async function pump() {
    try {
      // Emit response.created
      await writer.write(encoder.encode(sseEvent('response.created', {
        type: 'response.created',
        sequence_number: nextSeq(),
        response: { id: responseId, object: 'response', created_at, status: 'in_progress', error: null, incomplete_details: null, model, output: [] },
      })));
      streamStarted = true;

      let accumulatedText = '';
      let accumulatedReasoning = ''; // reasoning_content / thinking tokens from upstream
      let thinkBuffer = ''; // partial <think>/<thinking> tag buffer for streaming extraction
      let textPartOpened = false;
      let textOutputIndex = -1; // set when text item is opened
      let reasoningOutputIndex = -1; // set when the reasoning item is announced (first reasoning delta)
      let reasoningClosed = false;
      const reasoningItemId = `rs_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      let finishReason: string | undefined; // choices[0].finish_reason from the final chunk
      let usageData: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; prompt_cache_hit_tokens?: number } | undefined;
      let upstreamModel = model;
      let buffer = '';
      let rawUpstreamBody = ''; // accumulate for debug logging
      // tool_calls are streamed by index; accumulate across chunks
      const toolCalls: Map<number, ToolCallAccum> = new Map();
      // Track which tool call output_index slots have been opened
      const toolCallOutputIndex: Map<number, number> = new Map();
      // Tool call indices suppressed by the allowedTools constraint — no
      // lifecycle events are emitted for them and they never reach `output`.
      const suppressedToolCalls: Set<number> = new Set();
      let nextOutputIndex = 0; // claimed by the text message item if/when text appears, else tool calls start at 0

      // The reasoning item is synthesized from upstream reasoning_content /
      // <think> tags. It must still get a full lifecycle (added → part added →
      // part done → item done) or a client rebuilding state from SSE events
      // first sees it in the terminal payload.
      const openReasoningItem = async () => {
        if (reasoningOutputIndex !== -1) return;
        reasoningOutputIndex = nextOutputIndex++;
        await writer.write(encoder.encode(sseEvent('response.output_item.added', {
          type: 'response.output_item.added',
          sequence_number: nextSeq(),
          output_index: reasoningOutputIndex,
          item: { id: reasoningItemId, type: 'reasoning', status: 'in_progress', content: [] },
        })));
        await writer.write(encoder.encode(sseEvent('response.content_part.added', {
          type: 'response.content_part.added',
          sequence_number: nextSeq(),
          item_id: reasoningItemId,
          output_index: reasoningOutputIndex,
          content_index: 0,
          part: { type: 'reasoning_text', text: '' },
        })));
      };
      const closeReasoningItem = async () => {
        if (reasoningOutputIndex === -1 || reasoningClosed) return;
        reasoningClosed = true;
        await writer.write(encoder.encode(sseEvent('response.content_part.done', {
          type: 'response.content_part.done',
          sequence_number: nextSeq(),
          item_id: reasoningItemId,
          output_index: reasoningOutputIndex,
          content_index: 0,
          part: { type: 'reasoning_text', text: accumulatedReasoning },
        })));
        await writer.write(encoder.encode(sseEvent('response.output_item.done', {
          type: 'response.output_item.done',
          sequence_number: nextSeq(),
          output_index: reasoningOutputIndex,
          item: { id: reasoningItemId, type: 'reasoning', status: 'completed', content: [{ type: 'reasoning_text', text: accumulatedReasoning }] },
        })));
      };

      const reader = upstreamResponse.body?.getReader();
      if (!reader) {
        await writer.close();
        return;
      }

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        rawUpstreamBody += chunk;
        logPipelineStage(activeLogger, requestId, 'upstream-response', upstreamResponse.url || '(upstream SSE)', chunk);
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const raw = line.slice(6).trim();
          if (raw === '[DONE]') continue;

          let chunk: Record<string, unknown>;
          try {
            chunk = JSON.parse(raw);
          } catch {
            continue;
          }

          if (chunk.model) upstreamModel = chunk.model as string;
          if (chunk.usage) usageData = chunk.usage as typeof usageData;

          const choices = chunk.choices as Array<{
            delta?: {
              content?: string;
              tool_calls?: Array<{
                index: number;
                id?: string;
                type?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string;
            logprobs?: { content?: unknown[] } | null;
          }> | undefined;
          if (!choices?.length) continue;
          if (choices[0].finish_reason) finishReason = choices[0].finish_reason;

          const delta = choices[0].delta;
          if (!delta) continue;

          // --- reasoning content (DeepSeek: delta.reasoning_content, OpenAI: delta.thinking) ---
          // Accumulate so it can be included in the output items for round-trip fidelity.
          const reasoningDelta = (delta as Record<string, unknown>).reasoning_content
            ?? (delta as Record<string, unknown>).thinking;
          if (typeof reasoningDelta === 'string' && reasoningDelta) {
            await openReasoningItem();
            accumulatedReasoning += reasoningDelta;
          }

          // --- text content ---
          if (delta.content) {
            // Buffer chunks that may contain <think>/<thinking> tags; extract reasoning
            // inline and only forward clean text as output_text.delta events.
            let pendingText = thinkBuffer + delta.content;
            thinkBuffer = '';

            const thinkRegex = /<(?:thinking|think)>([\s\S]*?)<\/(?:thinking|think)>/g;
            let lastIdx = 0;
            let m;
            let cleanChunk = '';
            while ((m = thinkRegex.exec(pendingText)) !== null) {
              cleanChunk += pendingText.slice(lastIdx, m.index);
              if (m[1]) await openReasoningItem();
              accumulatedReasoning += m[1];
              lastIdx = thinkRegex.lastIndex;
            }
            // Remainder after last complete tag: may be a partial opening tag — buffer it
            const remainder = pendingText.slice(lastIdx);
            const partialOpen = remainder.lastIndexOf('<');
            if (partialOpen !== -1 && !remainder.slice(partialOpen).includes('>')) {
              // Potential partial tag — hold back from output until next chunk
              cleanChunk += remainder.slice(0, partialOpen);
              thinkBuffer = remainder.slice(partialOpen);
            } else {
              cleanChunk += remainder;
            }

            if (cleanChunk) {
              if (!textPartOpened) {
                // Reasoning precedes text in the output ordering — close the
                // reasoning item before the message item opens.
                await closeReasoningItem();
                // Text message item claims the next available index (always 0 if no tool calls came first)
                textOutputIndex = nextOutputIndex++;
                // Open the message output item and text part on first text delta
                await writer.write(encoder.encode(sseEvent('response.output_item.added', {
                  type: 'response.output_item.added',
                  sequence_number: nextSeq(),
                  output_index: textOutputIndex,
                  item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
                })));
                await writer.write(encoder.encode(sseEvent('response.content_part.added', {
                  type: 'response.content_part.added',
                  sequence_number: nextSeq(),
                  item_id: itemId,
                  output_index: textOutputIndex,
                  content_index: 0,
                  part: { type: 'output_text', text: '', annotations: [] },
                })));
                textPartOpened = true;
              }
              accumulatedText += cleanChunk;
              await writer.write(encoder.encode(sseEvent('response.output_text.delta', {
                type: 'response.output_text.delta',
                sequence_number: nextSeq(),
                item_id: itemId,
                output_index: textOutputIndex,
                content_index: 0,
                delta: cleanChunk,
                logprobs: choices[0].logprobs?.content ?? [],
              })));
            }
          }

          // --- tool call chunks ---
          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index;
              if (suppressedToolCalls.has(idx)) continue;
              if (!toolCalls.has(idx)) {
                // allowedTools is a hard constraint (spec): suppress calls to
                // tools outside the set — no lifecycle events, no output entry.
                // The name normally arrives complete in the first chunk; when it
                // does not we cannot decide yet and the call is treated as allowed.
                const firstName = tc.function?.name ?? '';
                if (allowedTools != null && firstName && !allowedTools.has(splitNamespace(firstName).name)) {
                  suppressedToolCalls.add(idx);
                  continue;
                }
                // First chunk for this tool call index
                const tcId = tc.id ?? `call_${Date.now()}_${idx}`;
                const initialArgs = tc.function?.arguments ?? '';
                const isCustom = customTools?.has(firstName) === true;
                const customExtractor = isCustom ? createCustomToolInputExtractor() : undefined;
                toolCalls.set(idx, { id: tcId, name: firstName, arguments: initialArgs, isCustom, customExtractor });
                const outputIndex = nextOutputIndex++;
                toolCallOutputIndex.set(idx, outputIndex);
                // Emit output_item.added for this tool call
                const { name: addedName, namespace: addedNamespace } = splitNamespace(firstName);
                await writer.write(encoder.encode(sseEvent('response.output_item.added', {
                  type: 'response.output_item.added',
                  sequence_number: nextSeq(),
                  output_index: outputIndex,
                  item: isCustom
                    ? {
                        id: tcId,
                        type: 'custom_tool_call',
                        call_id: tcId,
                        name: addedName,
                        input: '',
                        ...(addedNamespace ? { namespace: addedNamespace } : {}),
                      }
                    : {
                        id: tcId,
                        type: 'function_call',
                        status: 'in_progress',
                        name: addedName,
                        arguments: '',
                        call_id: tcId,
                        ...(addedNamespace ? { namespace: addedNamespace } : {}),
                      },
                })));
                // If the first chunk already carries argument data, emit it as a delta now
                if (initialArgs) {
                  if (isCustom && customExtractor) {
                    const inputDelta = customExtractor.push(initialArgs);
                    if (inputDelta) {
                      await writer.write(encoder.encode(sseEvent('response.custom_tool_call_input.delta', {
                        type: 'response.custom_tool_call_input.delta',
                        sequence_number: nextSeq(),
                        item_id: tcId,
                        output_index: outputIndex,
                        delta: inputDelta,
                      })));
                    }
                  } else {
                    await writer.write(encoder.encode(sseEvent('response.function_call_arguments.delta', {
                      type: 'response.function_call_arguments.delta',
                      sequence_number: nextSeq(),
                      item_id: tcId,
                      output_index: outputIndex,
                      delta: initialArgs,
                    })));
                  }
                }
              } else {
                const accum = toolCalls.get(idx)!;
                if (tc.function?.name) accum.name += tc.function.name;
                if (tc.function?.arguments) {
                  accum.arguments += tc.function.arguments;
                  const outputIndex = toolCallOutputIndex.get(idx)!;
                  if (accum.isCustom && accum.customExtractor) {
                    const inputDelta = accum.customExtractor.push(tc.function.arguments);
                    if (inputDelta) {
                      await writer.write(encoder.encode(sseEvent('response.custom_tool_call_input.delta', {
                        type: 'response.custom_tool_call_input.delta',
                        sequence_number: nextSeq(),
                        item_id: accum.id,
                        output_index: outputIndex,
                        delta: inputDelta,
                      })));
                    }
                  } else {
                    // Emit arguments delta
                    await writer.write(encoder.encode(sseEvent('response.function_call_arguments.delta', {
                      type: 'response.function_call_arguments.delta',
                      sequence_number: nextSeq(),
                      item_id: accum.id,
                      output_index: outputIndex,
                      delta: tc.function.arguments,
                    })));
                  }
                }
              }
            }
          }
        }
      }

      activeLogger.debug(requestId, `[stream] upstream raw body (${rawUpstreamBody.length} bytes):\n${rawUpstreamBody}`);

      // Flush any buffered partial tag as plain text (tag never closed by upstream)
      if (thinkBuffer) {
        accumulatedText += thinkBuffer;
        thinkBuffer = '';
      }

      // Close the reasoning item if it is still open (reasoning with no
      // following text — otherwise it was closed when the text item opened).
      await closeReasoningItem();

      // finish_reason "length" means the model exhausted its token budget —
      // the open item and the response end terminal-incomplete, not completed.
      const isIncomplete = finishReason === 'length';

      // --- close text part if it was opened ---
      if (textPartOpened) {
        await writer.write(encoder.encode(sseEvent('response.output_text.done', {
          type: 'response.output_text.done',
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: textOutputIndex,
          content_index: 0,
          text: accumulatedText,
        })));
        await writer.write(encoder.encode(sseEvent('response.content_part.done', {
          type: 'response.content_part.done',
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: textOutputIndex,
          content_index: 0,
          part: { type: 'output_text', text: accumulatedText, annotations: [] },
        })));
        // Include reasoning_text alongside output_text so Codex echoes it back on
        // the next turn. DeepSeek rejects multi-turn requests when reasoning_content
        // is missing from the assistant message that followed a thinking turn.
        const doneContent: Array<{ type: string; text: string; annotations?: unknown[] }> = [
          { type: 'output_text', text: accumulatedText, annotations: [] },
        ];
        if (accumulatedReasoning) {
          doneContent.push({ type: 'reasoning_text', text: accumulatedReasoning });
        }
        await writer.write(encoder.encode(sseEvent('response.output_item.done', {
          type: 'response.output_item.done',
          sequence_number: nextSeq(),
          output_index: textOutputIndex,
          item: {
            id: itemId,
            type: 'message',
            status: isIncomplete ? 'incomplete' : 'completed',
            role: 'assistant',
            content: doneContent,
          },
        })));
      }

      // --- close each tool call item ---
      const completedToolCalls: Array<Record<string, unknown> & { id: string }> = [];
      const completedToolCallIndices: number[] = []; // output_index per entry, for ordered assembly below
      for (const [idx, accum] of toolCalls) {
        const outputIndex = toolCallOutputIndex.get(idx)!;
        const { name: doneName, namespace: doneNamespace } = splitNamespace(accum.name);
        if (accum.isCustom && accum.customExtractor) {
          const { trailingDelta, input } = accum.customExtractor.finalize(accum.arguments);
          if (trailingDelta) {
            await writer.write(encoder.encode(sseEvent('response.custom_tool_call_input.delta', {
              type: 'response.custom_tool_call_input.delta',
              sequence_number: nextSeq(),
              item_id: accum.id,
              output_index: outputIndex,
              delta: trailingDelta,
            })));
          }
          await writer.write(encoder.encode(sseEvent('response.custom_tool_call_input.done', {
            type: 'response.custom_tool_call_input.done',
            sequence_number: nextSeq(),
            item_id: accum.id,
            output_index: outputIndex,
            input,
          })));
          const doneItem = {
            id: accum.id,
            type: 'custom_tool_call',
            call_id: accum.id,
            name: doneName,
            input,
            ...(doneNamespace ? { namespace: doneNamespace } : {}),
          };
          await writer.write(encoder.encode(sseEvent('response.output_item.done', {
            type: 'response.output_item.done',
            sequence_number: nextSeq(),
            output_index: outputIndex,
            item: doneItem,
          })));
          completedToolCalls.push(doneItem);
        } else {
          await writer.write(encoder.encode(sseEvent('response.function_call_arguments.done', {
            type: 'response.function_call_arguments.done',
            sequence_number: nextSeq(),
            item_id: accum.id,
            output_index: outputIndex,
            arguments: accum.arguments,
          })));
          const doneItem = {
            id: accum.id,
            type: 'function_call',
            status: 'completed',
            name: doneName,
            arguments: accum.arguments,
            call_id: accum.id,
            ...(doneNamespace ? { namespace: doneNamespace } : {}),
          };
          await writer.write(encoder.encode(sseEvent('response.output_item.done', {
            type: 'response.output_item.done',
            sequence_number: nextSeq(),
            output_index: outputIndex,
            item: doneItem,
          })));
          completedToolCalls.push(doneItem);
        }
        completedToolCallIndices.push(outputIndex);
      }

      // Build output array for response.completed. Positions must match the
      // output_index values the lifecycle events carried, so assemble by index.
      const indexedOutput: Array<{ index: number; item: unknown }> = [];

      // Reasoning output item when the upstream produced reasoning content.
      // This preserves the reasoning so Codex can echo it back on the next turn, which
      // is required by thinking-mode upstreams like DeepSeek ("reasoning_content must
      // be passed back to the API").
      if (accumulatedReasoning) {
        indexedOutput.push({
          index: reasoningOutputIndex,
          item: {
            id: reasoningItemId,
            type: 'reasoning',
            status: 'completed',
            content: [{ type: 'reasoning_text', text: accumulatedReasoning }],
          },
        });
      }

      if (textPartOpened) {
        const textContent: Array<{ type: string; text: string; annotations?: unknown[] }> = [{ type: 'output_text', text: accumulatedText, annotations: [] }];
        // Also embed reasoning_text inside the message so it round-trips via assistant
        // message content when Codex sends the conversation back.
        if (accumulatedReasoning) {
          textContent.push({ type: 'reasoning_text', text: accumulatedReasoning });
        }
        indexedOutput.push({
          index: textOutputIndex,
          item: {
            id: itemId,
            type: 'message',
            status: isIncomplete ? 'incomplete' : 'completed',
            role: 'assistant',
            content: textContent,
          },
        });
      }
      for (const [i, tc] of completedToolCalls.entries()) {
        indexedOutput.push({ index: completedToolCallIndices[i], item: tc });
      }
      indexedOutput.sort((a, b) => a.index - b.index);
      const outputItems: unknown[] = indexedOutput.map(e => e.item);

      // If there was reasoning and tool calls, persist the reasoning keyed by each
      // call_id so we can inject it on the next turn when Codex echoes the calls back
      // without the reasoning (which thinking-mode upstreams require).
      if (accumulatedReasoning && completedToolCalls.length > 0) {
        storeReasoningForCalls(completedToolCalls.map(tc => tc.id), accumulatedReasoning);
      }

      if (suppressedToolCalls.size > 0) {
        activeLogger.warn(requestId, `[responses] suppressed ${suppressedToolCalls.size} tool call(s) outside allowed_tools`);
      }

      // If the stream had only thinking/reasoning content (no text, no tool calls),
      // emit a fallback empty-text message item as a direct reply. It gets the full
      // lifecycle events too — a client rebuilding state from SSE events must not first
      // see it in the terminal payload.
      if (outputItems.every((it: unknown) => (it as Record<string, unknown>).type === 'reasoning')) {
        const fallbackIndex = nextOutputIndex++;
        const fallbackItem = {
          id: itemId,
          type: 'message',
          status: isIncomplete ? 'incomplete' : 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: '', annotations: [] }],
        };
        await writer.write(encoder.encode(sseEvent('response.output_item.added', {
          type: 'response.output_item.added',
          sequence_number: nextSeq(),
          output_index: fallbackIndex,
          item: { ...fallbackItem, status: 'in_progress', content: [] },
        })));
        await writer.write(encoder.encode(sseEvent('response.content_part.added', {
          type: 'response.content_part.added',
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: fallbackIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        })));
        await writer.write(encoder.encode(sseEvent('response.content_part.done', {
          type: 'response.content_part.done',
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: fallbackIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        })));
        await writer.write(encoder.encode(sseEvent('response.output_item.done', {
          type: 'response.output_item.done',
          sequence_number: nextSeq(),
          output_index: fallbackIndex,
          item: fallbackItem,
        })));
        outputItems.push(fallbackItem);
      }

      // Build usage for response.completed
      const usage = usageData ? {
        input_tokens: usageData.prompt_tokens ?? 0,
        output_tokens: usageData.completion_tokens ?? 0,
        total_tokens: usageData.total_tokens ?? 0,
        input_tokens_details: { cached_tokens: usageData.prompt_cache_hit_tokens ?? usageData.prompt_tokens_details?.cached_tokens ?? 0 },
      } : undefined;

      // Build the completed response object once; it is both emitted in the
      // terminal event and passed to onComplete for the store
      // (GET /v1/responses/{id} retrieval).
      const completedResponse: Record<string, unknown> = {
        id: responseId,
        object: 'response',
        created_at,
        status: isIncomplete ? 'incomplete' : 'completed',
        error: null,
        incomplete_details: isIncomplete ? { reason: 'max_output_tokens' } : null,
        model: upstreamModel,
        output: outputItems,
        usage,
        ...(conversationId ? { conversation: conversationId } : {}),
      };

      // Save conversation state before emitting the terminal event
      onComplete?.(responseId, outputItems, completedResponse);

      // Emit the terminal response event (response.incomplete when the model
      // exhausted its token budget, otherwise response.completed)
      const terminalEvent = isIncomplete ? 'response.incomplete' : 'response.completed';
      await writer.write(encoder.encode(sseEvent(terminalEvent, {
        type: terminalEvent,
        sequence_number: nextSeq(),
        response: completedResponse,
      })));

      await writer.write(encoder.encode('data: [DONE]\n\n'));
    } catch (err) {
      // Upstream failed mid-stream. Once response.created has been sent the spec
      // requires a terminal event — never leave the client with a stream that
      // just stops. Before anything was sent the error stays silent here because
      // no bytes reached the client yet; the fetch-level error path reports it.
      activeLogger.error(requestId, `Responses stream (completions) failed: ${err instanceof Error ? err.message : String(err)}`);
      if (streamStarted) {
        try {
          await writer.write(encoder.encode(sseEvent('response.failed', {
            type: 'response.failed',
            sequence_number: nextSeq(),
            response: {
              id: responseId,
              object: 'response',
              created_at,
              status: 'failed',
              model,
              output: [],
              incomplete_details: null,
              error: { code: 'server_error', message: err instanceof Error ? err.message : String(err) },
            },
          })));
          await writer.write(encoder.encode('data: [DONE]\n\n'));
        } catch {
          // client is already gone; nothing more can be delivered
        }
      }
    } finally {
      await writer.close();
    }
  }

  pump();

  const streamOutHeaders = {
    ...pickUpstreamAccelHeaders(upstreamResponse),
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'x-request-id': requestId,
  };
  logPipelineHeaders(activeLogger, requestId, 'outbound', '/v1/responses (SSE)', streamOutHeaders);
  return new Response(readable, { status: 200, headers: streamOutHeaders });
}

/**
 * Handle POST /v1/responses/input_tokens request
 *
 * Returns input token count for the given request.
 * Spec: POST /responses/input_tokens → { object: "response.input_tokens", input_tokens: number }
 */
export async function handleResponsesInputTokensRequest(
  request: Request,
  targetUrl: string,
  authHeaders: Record<string, string>,
  requestId: string,
  modelId?: string,
  env?: Env,
  logger?: Logger,
  upstreamMode?: string,
  route?: ModelRouteConfig,
): Promise<Response> {
  const activeLogger = logger ?? createLogger((env ?? {}) as Record<string, unknown>);

  const requestBody = await request.json() as Record<string, unknown>;
  const model = modelId || (requestBody.model as string) || 'unknown';

  activeLogger.debug(requestId, `Responses input_tokens request (mode=${upstreamMode}, model=${model}): ${targetUrl}`);

  if (upstreamMode === 'openai-completions') {
    // Convert to completions format, call with max_tokens=1, extract prompt_tokens from usage
    const completionsRequest = convertResponsesToChatCompletions(requestBody, model, { logger: activeLogger, requestId });
    let countRequest: Record<string, unknown> = { ...completionsRequest, max_tokens: 1, stream: false };

    activeLogger.debug(requestId, `input_tokens -> completions count: ${JSON.stringify(countRequest).substring(0, 500)}`);

    if (route) {
      const hookCtx: HookContext = {
        hook: 'before_upstream', route,
        upstreamMode: 'openai-completions',
        clientModel: model, requestId, streaming: false, logger: activeLogger,
      };
      ({ body: countRequest, headers: authHeaders } = runHook('before_upstream', { body: countRequest, headers: authHeaders }, hookCtx));
    }

    const countFetchHeaders = {
      'Content-Type': 'application/json',
      ...addForwardedHeaders(normalizeOpenAIAuthHeaders(authHeaders, targetUrl), request),
    };
    logPipelineHeaders(activeLogger, requestId, 'upstream-request', targetUrl, countFetchHeaders);
    let response = await postJsonWithSpool(targetUrl, countRequest, {
      headers: countFetchHeaders,
      signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
    });

    if (route) {
      response = await applyAfterUpstream(response, {
        hook: 'after_upstream', route, upstreamMode: 'openai-completions',
        clientModel: model, requestId, streaming: false, logger: activeLogger,
      });
    }

    logPipelineHeaders(activeLogger, requestId, 'upstream-response', targetUrl, response.headers);
    recordResponseStatusCodeFromUpstream(response.status);
    recordUpstreamResponseToolCount('openai-completions', 0);
    recordUpstreamRateLimit(model, (name) => response.headers.get(name), targetUrl);

    if (!response.ok) {
      const upstreamErrorBody = await withResponseText(response, requestId, activeLogger, targetUrl, (text) => text, request.signal);
      activeLogger.error(requestId, `Responses input_tokens error: ${response.status}, URL: ${targetUrl}`);
      handleResponsesApiError(response, 'Responses input_tokens (via Completions)', { url: targetUrl, upstreamBody: upstreamErrorBody });
    }

    // §5.7: bounded receive, as in the other converted readers.
    const completionsResponse = await receiveJsonResponse<OpenAIResponse>(
      response, requestId, activeLogger, targetUrl, request.signal,
    );
    const inputTokens = completionsResponse.usage?.prompt_tokens ?? 0;

    const outHeaders = { ...pickUpstreamAccelHeaders(response), 'Content-Type': 'application/json', 'x-request-id': requestId };
    logPipelineHeaders(activeLogger, requestId, 'outbound', '/v1/responses/input_tokens', outHeaders);
    return new Response(JSON.stringify({ object: 'response.input_tokens', input_tokens: inputTokens }), { status: 200, headers: outHeaders });
  }

  // Passthrough to OpenAI Responses API upstream /responses/input_tokens
  let passthroughBodyInputTokens: Record<string, unknown> = requestBody;
  if (route) {
    const hookCtx: HookContext = {
      hook: 'before_upstream', route,
      upstreamMode: upstreamMode || 'openai-responses',
      clientModel: model, requestId, streaming: false, logger: activeLogger,
    };
    ({ body: passthroughBodyInputTokens, headers: authHeaders } = runHook('before_upstream', { body: passthroughBodyInputTokens, headers: authHeaders }, hookCtx));
  }
  const passthroughInputTokensHeaders = {
    'Content-Type': 'application/json',
    ...addForwardedHeaders(normalizeOpenAIAuthHeaders(authHeaders, targetUrl), request),
  };
  logPipelineHeaders(activeLogger, requestId, 'upstream-request', targetUrl, passthroughInputTokensHeaders);
  let passthroughInputTokensResponse = await postJsonWithSpool(targetUrl, passthroughBodyInputTokens, {
    headers: passthroughInputTokensHeaders,
    signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
  });

  if (route) {
    passthroughInputTokensResponse = await applyAfterUpstream(passthroughInputTokensResponse, {
      hook: 'after_upstream', route, upstreamMode: upstreamMode || 'openai-responses',
      clientModel: model, requestId, streaming: false, logger: activeLogger,
    });
  }

  logPipelineHeaders(activeLogger, requestId, 'upstream-response', targetUrl, passthroughInputTokensResponse.headers);
  recordResponseStatusCodeFromUpstream(passthroughInputTokensResponse.status);
  recordUpstreamResponseToolCount('openai-completions', 0);
  recordUpstreamRateLimit(model, (name) => passthroughInputTokensResponse.headers.get(name), targetUrl);

  if (!passthroughInputTokensResponse.ok) {
    const upstreamErrorBody = await withResponseText(passthroughInputTokensResponse, requestId, activeLogger, targetUrl, (text) => text, request.signal);
    activeLogger.error(requestId, `Responses input_tokens passthrough error: ${passthroughInputTokensResponse.status}, URL: ${targetUrl}`);
    handleResponsesApiError(passthroughInputTokensResponse, 'Responses input_tokens', { url: targetUrl, upstreamBody: upstreamErrorBody });
  }

  const outHeaders = { 'Content-Type': 'application/json', 'x-request-id': requestId };
  logPipelineHeaders(activeLogger, requestId, 'outbound', '/v1/responses/input_tokens', outHeaders);

  // §5.7: receive the body bounded and forward it from the spool — above
  // `threshold_bytes` it lives in a `responses/` spill and is re-read from disk a
  // chunk at a time, so the client's write pace bounds what the proxy holds rather
  // than a whole-body buffer. This path never converts, so nothing here parses the
  // body: the only read is the trace line, which re-reads the spool and only when
  // tracing is on — the convention `handleAsPassthrough` and the request side
  // follow. A null upstream body receives as an empty spool stream, which is the
  // body `new Response(<upstream>.body)` sent before.
  const received = await receiveResponseBody(passthroughInputTokensResponse.body);

  if (activeLogger.traceEnabled) {
    // §5.9 byte admission, opt-in via `max_materialized_body_bytes`, taken only
    // where something is materialized — here the trace read. The body is received
    // but not yet read and the client has no headers yet, so a refusal still
    // leaves neither spill bytes nor a reservation behind (#8).
    let lease: AdmissionLease;
    try {
      lease = await admitResponseMaterialization(received.size, request.signal);
    } catch (error) {
      await received.release();
      throw error;
    }
    try {
      logPipelineStage(activeLogger, requestId, 'upstream-response', passthroughInputTokensResponse.url || targetUrl, await received.readText());
    } finally {
      // Released before the body is handed to the client: the write is bounded by
      // the client's own pace, not by this budget.
      lease.release();
    }
  }

  return new Response(received.readStream(), { status: 200, headers: outHeaders });
}

/**
 * Handle POST /v1/responses/compact request
 *
 * Compact a conversation. Returns a CompactedResponse with object: "response.compaction".
 * Spec: POST /responses/compact
 */
export async function handleResponsesCompactRequest(
  request: Request,
  targetUrl: string,
  authHeaders: Record<string, string>,
  requestId: string,
  modelId?: string,
  env?: Env,
  logger?: Logger,
  upstreamMode?: string,
  route?: ModelRouteConfig,
): Promise<Response> {
  const activeLogger = logger ?? createLogger((env ?? {}) as Record<string, unknown>);

  const requestBody = await request.json() as Record<string, unknown>;
  const model = modelId || (requestBody.model as string) || 'unknown';

  activeLogger.debug(requestId, `Responses compact request (mode=${upstreamMode}, model=${model}): ${targetUrl}`);

  if (upstreamMode === 'openai-completions') {
    // Convert to chat completions, call upstream, wrap as CompactedResponse
    const convertedRequest = convertResponsesToChatCompletions(requestBody, model, { logger: activeLogger, requestId });
    const namespaceMap = getNamespaceMap(convertedRequest);
    const customTools = getCustomTools(convertedRequest);
    let completionsRequest: Record<string, unknown> = convertedRequest as unknown as Record<string, unknown>;

    activeLogger.debug(requestId, `Compact -> completions: ${JSON.stringify(completionsRequest).substring(0, 500)}`);

    if (route) {
      const hookCtx: HookContext = {
        hook: 'before_upstream', route,
        upstreamMode: 'openai-completions',
        clientModel: model, requestId, streaming: false, logger: activeLogger,
      };
      ({ body: completionsRequest, headers: authHeaders } = runHook('before_upstream', { body: completionsRequest, headers: authHeaders }, hookCtx));
    }

    const compactCompletionsHeaders = {
      'Content-Type': 'application/json',
      ...addForwardedHeaders(normalizeOpenAIAuthHeaders(authHeaders, targetUrl), request),
    };
    logPipelineHeaders(activeLogger, requestId, 'upstream-request', targetUrl, compactCompletionsHeaders);
    let compactCompletionsResponse = await postJsonWithSpool(targetUrl, completionsRequest, {
      headers: compactCompletionsHeaders,
      signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
    });

    if (route) {
      compactCompletionsResponse = await applyAfterUpstream(compactCompletionsResponse, {
        hook: 'after_upstream', route, upstreamMode: 'openai-completions',
        clientModel: model, requestId, streaming: false, logger: activeLogger,
      });
    }

    logPipelineHeaders(activeLogger, requestId, 'upstream-response', targetUrl, compactCompletionsResponse.headers);
    recordResponseStatusCodeFromUpstream(compactCompletionsResponse.status);
    recordUpstreamResponseToolCount('openai-completions', 0);
    recordUpstreamRateLimit(model, (name) => compactCompletionsResponse.headers.get(name), targetUrl);

    if (!compactCompletionsResponse.ok) {
      const upstreamErrorBody = await withResponseText(compactCompletionsResponse, requestId, activeLogger, targetUrl, (text) => text, request.signal);
      activeLogger.error(requestId, `Responses compact error: ${compactCompletionsResponse.status}, URL: ${targetUrl}`);
      handleResponsesApiError(compactCompletionsResponse, 'Responses compact (via Completions)', { url: targetUrl, upstreamBody: upstreamErrorBody });
    }

    // §5.7: bounded receive, as in the other converted readers.
    const completionsResponse = await receiveJsonResponse<OpenAIResponse>(
      compactCompletionsResponse, requestId, activeLogger, targetUrl, request.signal,
    );
    const compactedResponse = convertCompletionsToCompactedResponse(completionsResponse, model, namespaceMap, customTools);

    const outHeaders = { ...pickUpstreamAccelHeaders(compactCompletionsResponse), 'Content-Type': 'application/json', 'x-request-id': requestId };
    logPipelineHeaders(activeLogger, requestId, 'outbound', '/v1/responses/compact', outHeaders);
    return new Response(JSON.stringify(compactedResponse), { status: 200, headers: outHeaders });
  }

  // Passthrough to OpenAI Responses API upstream /responses/compact
  let passthroughBodyCompact: Record<string, unknown> = requestBody;
  if (route) {
    const hookCtx: HookContext = {
      hook: 'before_upstream', route,
      upstreamMode: upstreamMode || 'openai-responses',
      clientModel: model, requestId, streaming: false, logger: activeLogger,
    };
    ({ body: passthroughBodyCompact, headers: authHeaders } = runHook('before_upstream', { body: passthroughBodyCompact, headers: authHeaders }, hookCtx));
  }
  const compactPassthroughHeaders = {
    'Content-Type': 'application/json',
    ...addForwardedHeaders(normalizeOpenAIAuthHeaders(authHeaders, targetUrl), request),
  };
  logPipelineHeaders(activeLogger, requestId, 'upstream-request', targetUrl, compactPassthroughHeaders);
  let compactPassthroughResponse = await postJsonWithSpool(targetUrl, passthroughBodyCompact, {
    headers: compactPassthroughHeaders,
    signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
  });

  if (route) {
    compactPassthroughResponse = await applyAfterUpstream(compactPassthroughResponse, {
      hook: 'after_upstream', route, upstreamMode: upstreamMode || 'openai-responses',
      clientModel: model, requestId, streaming: false, logger: activeLogger,
    });
  }

  logPipelineHeaders(activeLogger, requestId, 'upstream-response', targetUrl, compactPassthroughResponse.headers);
  recordResponseStatusCodeFromUpstream(compactPassthroughResponse.status);
  recordUpstreamResponseToolCount('openai-completions', 0);
  recordUpstreamRateLimit(model, (name) => compactPassthroughResponse.headers.get(name), targetUrl);

  if (!compactPassthroughResponse.ok) {
    const upstreamErrorBody = await withResponseText(compactPassthroughResponse, requestId, activeLogger, targetUrl, (text) => text, request.signal);
    activeLogger.error(requestId, `Responses compact passthrough error: ${compactPassthroughResponse.status}, URL: ${targetUrl}`);
    handleResponsesApiError(compactPassthroughResponse, 'Responses compact', { url: targetUrl, upstreamBody: upstreamErrorBody });
  }

  const outHeaders = { 'Content-Type': 'application/json', 'x-request-id': requestId };
  logPipelineHeaders(activeLogger, requestId, 'outbound', '/v1/responses/compact', outHeaders);

  // §5.7: bounded receive and forward from the spool, exactly as the
  // `/input_tokens` passthrough above — nothing is parsed, the trace line is the
  // only read, and a null upstream body receives as an empty spool stream.
  const received = await receiveResponseBody(compactPassthroughResponse.body);

  if (activeLogger.traceEnabled) {
    let lease: AdmissionLease;
    try {
      lease = await admitResponseMaterialization(received.size, request.signal);
    } catch (error) {
      await received.release();
      throw error;
    }
    try {
      logPipelineStage(activeLogger, requestId, 'upstream-response', compactPassthroughResponse.url || targetUrl, await received.readText());
    } finally {
      lease.release();
    }
  }

  return new Response(received.readStream(), { status: 200, headers: outHeaders });
}

/**
 * Handle request by passing through to OpenAI Responses API upstream
 */
async function handleAsPassthrough(
  request: Request,
  targetUrl: string,
  authHeaders: Record<string, string>,
  requestId: string,
  logger: Logger,
  requestBody: Record<string, unknown>,
  isStreaming: boolean,
  env?: Env,
  route?: ModelRouteConfig,
  openResponsesOriginalRequest?: Record<string, unknown>,
): Promise<Response> {
  // §5.3 shape 3, the graduate path: this branch never converts, so a body that
  // still carries refs can be sent as a stream — the skeleton plus one blob
  // chunk at a time, read from L2 as the upstream pulls — instead of as one
  // expanded string. Decided once here, on the inbound body; a `before_upstream`
  // hook below may still re-shape it (no declared transform fetches or encodes
  // inline binary), and a ref-free body — or any request on a deployment with
  // spooling off — sends the expanded string exactly as before.
  const streamRefs = getSpoolConfig().enabled && collectBlobRefs(requestBody).length > 0;
  let upstreamBodyPassthrough: Record<string, unknown> = requestBody;
  if (route) {
    const hookCtx: HookContext = {
      hook: 'before_upstream', route,
      upstreamMode: 'openai-responses',
      clientModel: (requestBody.model as string) || 'unknown',
      requestId, streaming: isStreaming, logger,
    };
    ({ body: upstreamBodyPassthrough, headers: authHeaders } = runHook('before_upstream', { body: upstreamBodyPassthrough, headers: authHeaders }, hookCtx));
  }
  // Pure passthrough: no format conversion, so upstream-request == inbound body.
  logPipelineStage(logger, requestId, 'upstream-request', targetUrl, upstreamBodyPassthrough);
  // The exact `Content-Length` the serializer measured from the skeleton and the
  // refs' recorded sizes (fetch cannot infer a length for a streamed body, and a
  // stale length is worse than none), and `duplex: 'half'` — this repo's
  // streamed-egress convention (src/handlers/passthrough.ts:271, where the plain
  // key needs the `as RequestInit` cast a conditional spread does not).
  const streamed = streamRefs ? createRefAwareJsonBody(upstreamBodyPassthrough) : undefined;
  const passthroughFetchHeaders = {
    'Content-Type': 'application/json',
    ...addForwardedHeaders(normalizeOpenAIAuthHeaders(authHeaders, targetUrl), request),
    ...(streamed ? { 'Content-Length': String(streamed.contentLength) } : {}),
  };
  logPipelineHeaders(logger, requestId, 'upstream-request', targetUrl, passthroughFetchHeaders);
  let response = await fetch(targetUrl, {
    method: 'POST',
    headers: passthroughFetchHeaders,
    body: streamed ? streamed.body : JSON.stringify(upstreamBodyPassthrough),
    ...(streamed ? { duplex: 'half' } : {}),
    signal: createUpstreamAbortSignal(route?.timeout ?? getUpstreamBodyTimeoutMs(env)),
  });

  if (route) {
    response = await applyAfterUpstream(response, {
      hook: 'after_upstream', route, upstreamMode: 'openai-responses',
      clientModel: (requestBody.model as string) || 'unknown',
      requestId, streaming: isStreaming, logger,
    });
  }

  logPipelineHeaders(logger, requestId, 'upstream-response', targetUrl, response.headers);
  recordResponseStatusCodeFromUpstream(response.status);
  recordUpstreamResponseToolCount('openai-completions', 0);
  recordUpstreamRateLimit((requestBody.model as string) || 'unknown', (name) => response.headers.get(name), targetUrl);

  if (!response.ok) {
    const bodyPreview = JSON.stringify(requestBody);
    const upstreamErrorBody = await withResponseText(response, requestId, logger, targetUrl, (text) => text, request.signal);
    logger.debug(requestId, `Responses API error code: ${response.status} from URL: ${targetUrl}`);
    handleResponsesApiError(response, 'Responses API', { url: targetUrl, status: response.status, body: bodyPreview, upstreamBody: upstreamErrorBody });
  }

  if (isStreaming) {
    // Pure passthrough: outbound SSE == upstream-response SSE. §5.7: log the
    // upstream bytes by observing the client's own path, not by teeing a second
    // reader that would pull the stream through beside it.
    const streamOutHeaders = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'x-request-id': requestId,
    };
    logPipelineHeaders(logger, requestId, 'outbound', '/v1/responses', streamOutHeaders);
    let stream = response.body!.pipeThrough(
      observeStream(logger, requestId, 'upstream-response', response.url || targetUrl, 'chunks'),
    );
    if (openResponsesOriginalRequest) {
      stream = stream.pipeThrough(
        createOpenResponsesSseTransformStream(openResponsesOriginalRequest, { fillRequiredFields: false }),
      );
    }
    return new Response(stream, { status: 200, headers: streamOutHeaders });
  }

  // Pure passthrough: outbound body == upstream-response body.
  const outHeaders = { 'Content-Type': 'application/json', 'x-request-id': requestId };

  if (!response.body) {
    logPipelineHeaders(logger, requestId, 'outbound', '/v1/responses', outHeaders);
    return new Response('', { status: 200, headers: outHeaders });
  }

  if (openResponsesOriginalRequest) {
    const text = await withResponseText(response, requestId, logger, targetUrl, (raw) => raw, request.signal);
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const formatted = formatOpenResponsesResource(
          parsed as Record<string, unknown>,
          openResponsesOriginalRequest,
          { fillRequiredFields: false },
        );
        logPipelineStage(logger, requestId, 'outbound', '/v1/responses', formatted);
        logPipelineHeaders(logger, requestId, 'outbound', '/v1/responses', outHeaders);
        return new Response(JSON.stringify(formatted), { status: 200, headers: outHeaders });
      }
    } catch {
      logger.warn(requestId, '[responses] Open Responses adaptation skipped: upstream response was not valid JSON');
    }
    logPipelineHeaders(logger, requestId, 'outbound', '/v1/responses', outHeaders);
    return new Response(text, { status: 200, headers: outHeaders });
  }

  // §5.7: receive the body bounded — above `threshold_bytes` it lives in a
  // `responses/` spill — and forward it from there a chunk at a time. This branch
  // never converts, so the upstream bytes are the client's bytes; the read that
  // used to happen here was only for the trace line below, and it held a whole
  // second copy of the body (and declared no `max_response_bytes`) for a line the
  // default log level discards anyway. The trace re-reads the spool instead, and
  // only when tracing is on — the convention the request side already follows
  // (src/handlers/passthrough.ts:260).
  const received = await receiveResponseBody(response.body);

  if (logger.traceEnabled) {
    // §5.9 byte admission, opt-in via `max_materialized_body_bytes`, taken only
    // where something is materialized: the sole read on this branch is the trace
    // one, so a body nobody is going to read is never charged and never refused.
    // The body is received but not yet read, so a body that has to wait for
    // capacity waits before any of it is materialized, and the client has no
    // headers yet, so a refusal can still be answered. A refusal must leave
    // neither the received bytes on disk nor a reservation on the ledger (#8).
    let lease: AdmissionLease;
    try {
      lease = await admitResponseMaterialization(received.size, request.signal);
    } catch (error) {
      await received.release();
      throw error;
    }
    try {
      logPipelineStage(logger, requestId, 'upstream-response', response.url || targetUrl, await received.readText());
    } finally {
      // The trace text is unreachable here and the client's body has not been
      // handed out yet, so §5.9's "release before network streaming" holds: the
      // write to the client is bounded by its own pace, not by this budget.
      lease.release();
    }
  }

  logPipelineHeaders(logger, requestId, 'outbound', '/v1/responses', outHeaders);
  // Forwarded from the spool rather than from a materialized copy: a spilled body
  // is re-read from disk a chunk at a time, so the client's write pace — not a
  // buffer — bounds what the proxy holds while the response is sent.
  return new Response(received.readStream(), { status: 200, headers: outHeaders });
}
