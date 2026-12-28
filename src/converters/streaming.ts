/**
 * Streaming response converter from OpenAI SSE to Claude SSE
 */

import { countTokensWithTiktoken, getTiktokenTokenizer } from '../utils/token-counting.js';
import { TokenCountingConfig, SYNTHETIC_THINKING_SIGNATURE } from './openai-to-claude.js';
import { stringify } from '../utils/stringify.js';

const THINK_OPEN_TAGS = ['<thinking>', '<think>'];

/** Length of the longest suffix of `text` that is a strict prefix of `<think>` or `<thinking>`. */
function partialOpenThinkTagLength(text: string): number {
    const lastLt = text.lastIndexOf('<');
    if (lastLt === -1 || text.length - lastLt >= '<thinking>'.length) return 0;
    const maxLen = Math.min(text.length, '<thinking>'.length - 1);
    for (let len = maxLen; len >= 1; len--) {
        const suffix = text.slice(text.length - len);
        if (THINK_OPEN_TAGS.some(tag => tag.startsWith(suffix))) {
            return len;
        }
    }
    return 0;
}

/**
 * `inputTokens` is the request's input-token estimate, resolved by the caller
 * before the response stream exists (§5.3). This transformer lives as long as
 * the downstream send, so it takes the resulting scalar rather than the request
 * body: closing over the body would pin the whole request — inline base64
 * payloads included — until the client stops reading.
 */
export function createStreamTransformer(
    model: string,
    requestId: string,
    inputTokens = 0,
    tokenCountingConfig?: TokenCountingConfig,
    includeThinking = false
) {
    let initialized = false;
    let done = false;
    let buffer = "";
    let hasToolCalls = false;
    let hasRefusal = false;
    // The last `finish_reason` the upstream reported, recorded as it arrives.
    // It cannot be recovered from the frame that precedes [DONE]: that frame may
    // be in an earlier network chunk, or the `choices: []` usage chunk that
    // stream_options.include_usage makes upstream emit after the finish chunk.
    let upstreamFinishReason: string | null = null;
    let thinkingStarted = false;
    const messageMutex = requestId || `msg_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const toolCalls: {
        [index: number]: {
            id: string,
            name: string,
            pendingArgs: string,
            claudeIndex: number,
            started: boolean,
            closed: boolean
        }
    } = {};
    const toolCallOrder: number[] = [];
    let activeToolCallIndex: number | null = null;
    let contentBlockIndex = -1;
    let activeBlock: { type: 'text' | 'thinking' | 'tool', index: number } | null = null;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    // Thinking content accumulation state
    let accumulatedThinkingContent = "";
    let accumulatedSignature = "";
    let thinkingBlockIndex = -1;

    // Token counting state
    let outputTokens = 0;
    let tokenizer: any = null;
    let tokenizerReady = false;

    // Upstream-reported usage (from stream_options.include_usage final chunk,
    // which may arrive in any transform() call before [DONE])
    let upstreamPromptTokens = 0;
    let upstreamCompletionTokens = 0;
    let upstreamCachedTokens = 0;
    let upstreamCacheWrittenTokens = 0;

    const captureUpstreamUsage = (usage: any) => {
        if (!usage || typeof usage !== 'object') return;
        if (typeof usage.prompt_tokens === 'number' && usage.prompt_tokens > 0) {
            upstreamPromptTokens = usage.prompt_tokens;
        }
        if (typeof usage.completion_tokens === 'number' && usage.completion_tokens > 0) {
            upstreamCompletionTokens = usage.completion_tokens;
        }
        // OpenAI-style cached tokens
        const detailsCached = usage.prompt_tokens_details?.cached_tokens;
        const detailsCacheWrite = usage.prompt_tokens_details?.cache_write_tokens ?? usage.cache_write_tokens;
        // DeepSeek-style cache hit/miss tokens
        const cacheHit = usage.prompt_cache_hit_tokens;
        const cacheMiss = usage.prompt_cache_miss_tokens;
        if (typeof detailsCached === 'number' && detailsCached > 0) {
            upstreamCachedTokens = detailsCached;
        } else if (typeof cacheHit === 'number' && cacheHit > 0) {
            upstreamCachedTokens = cacheHit;
        }
        if (typeof detailsCacheWrite === 'number' && detailsCacheWrite > 0) {
            upstreamCacheWrittenTokens = detailsCacheWrite;
        } else if (typeof cacheMiss === 'number' && cacheMiss > 0) {
            upstreamCacheWrittenTokens = cacheMiss;
        }
    };

    // Prepare the tokenizer for output counting
    const initializeTokenCounting = async () => {
        if (tokenCountingConfig?.enabled) {
            try {
                tokenizer = await getTiktokenTokenizer(tokenCountingConfig.modelName);
                tokenizerReady = true;
            } catch (e) {
                tokenizerReady = false;
            }
        }
    };

    // Count output tokens for text content
    const countOutputTokens = (text: string) => {
        if (!tokenizerReady || !text) return;
        try {
            outputTokens += countTokensWithTiktoken(text, { tokenizer, useLocalCounting: true });
        } catch (e) {
            // Ignore counting errors
        }
    };

    // Count output tokens for tool call arguments
    const countToolCallTokens = (args: string) => {
        if (!tokenizerReady || !args) return;
        try {
            outputTokens += countTokensWithTiktoken(args, { tokenizer, useLocalCounting: true });
        } catch (e) {
            // Ignore counting errors
        }
    };

    // Count thinking tokens separately
    const countThinkingTokens = (thinkingText: string) => {
        if (!tokenizerReady || !thinkingText) return;
        try {
            outputTokens += countTokensWithTiktoken(thinkingText, { tokenizer, useLocalCounting: true });
        } catch (e) {
            // Ignore counting errors
        }
    };

    // Build the final usage object, preferring upstream-reported counts over
    // local tiktoken estimates, and including cache fields when available.
    // Per Anthropic Messages (`messages-create.md:4561`), total input tokens is
    // `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`,
    // whereas OpenAI's `prompt_tokens` already includes cached and cache-written tokens.
    const buildFinalUsage = () => {
        const uncachedPromptTokens = upstreamPromptTokens > 0
            ? Math.max(0, upstreamPromptTokens - upstreamCachedTokens - upstreamCacheWrittenTokens)
            : inputTokens;
        const usage: Record<string, number> = {
            input_tokens: uncachedPromptTokens,
            output_tokens: upstreamCompletionTokens > 0 ? upstreamCompletionTokens : outputTokens,
        };
        if (upstreamCachedTokens > 0) {
            usage.cache_read_input_tokens = upstreamCachedTokens;
        }
        if (upstreamCacheWrittenTokens > 0) {
            usage.cache_creation_input_tokens = upstreamCacheWrittenTokens;
        }
        return usage;
    };

    const sendEvent = (controller: TransformStreamDefaultController, event: string, data: object) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${stringify(data)}\n\n`));
    };

    const closeActiveBlock = (controller: TransformStreamDefaultController) => {
        if (!activeBlock) return;

        if (activeBlock.type === 'thinking') {
            sendEvent(controller, 'content_block_delta', {
                type: 'content_block_delta',
                index: activeBlock.index,
                delta: {
                    type: 'signature_delta',
                    signature: accumulatedSignature || SYNTHETIC_THINKING_SIGNATURE
                }
            });
        }

        sendEvent(controller, 'content_block_stop', {
            type: 'content_block_stop',
            index: activeBlock.index
        });

        if (activeBlock.type === 'thinking') {
            thinkingStarted = false;
            thinkingBlockIndex = -1;
            accumulatedSignature = '';
        }
        if (activeBlock.type === 'tool' && activeToolCallIndex !== null) {
            const tc = toolCalls[activeToolCallIndex];
            if (tc) tc.closed = true;
            activeToolCallIndex = null;
        }
        activeBlock = null;
    };

    const flushPendingToolCalls = (controller: TransformStreamDefaultController) => {
        for (const index of toolCallOrder) {
            const tc = toolCalls[index];
            if (!tc || tc.started || !tc.id || !tc.name) continue;
            closeActiveBlock(controller);
            contentBlockIndex++;
            tc.claudeIndex = contentBlockIndex;
            tc.started = true;
            hasToolCalls = true;
            activeBlock = { type: 'tool', index: contentBlockIndex };
            activeToolCallIndex = index;

            sendEvent(controller, 'content_block_start', {
                type: 'content_block_start',
                index: contentBlockIndex,
                content_block: {
                    type: 'tool_use',
                    id: tc.id,
                    name: tc.name,
                    input: {}
                }
            });

            if (tc.pendingArgs) {
                sendEvent(controller, 'content_block_delta', {
                    type: 'content_block_delta',
                    index: contentBlockIndex,
                    delta: { type: 'input_json_delta', partial_json: tc.pendingArgs }
                });
                tc.pendingArgs = '';
            }

            closeActiveBlock(controller);
        }
    };

    const openTextBlock = (controller: TransformStreamDefaultController): number => {
        if (activeBlock?.type === 'text') return activeBlock.index;
        closeActiveBlock(controller);
        flushPendingToolCalls(controller);
        const index = ++contentBlockIndex;
        activeBlock = { type: 'text', index };
        sendEvent(controller, 'content_block_start', {
            type: 'content_block_start',
            index,
            content_block: { type: 'text', text: '' }
        });
        return index;
    };

    const openThinkingBlock = (controller: TransformStreamDefaultController): number => {
        if (activeBlock?.type === 'thinking') return activeBlock.index;
        closeActiveBlock(controller);
        flushPendingToolCalls(controller);
        thinkingStarted = true;
        thinkingBlockIndex = ++contentBlockIndex;
        activeBlock = { type: 'thinking', index: thinkingBlockIndex };
        sendEvent(controller, 'content_block_start', {
            type: 'content_block_start',
            index: thinkingBlockIndex,
            content_block: { type: 'thinking', thinking: '' }
        });
        return thinkingBlockIndex;
    };

    const flushPendingThinkingContent = (controller: TransformStreamDefaultController) => {
        if (!accumulatedThinkingContent) return;
        const remaining = accumulatedThinkingContent;
        accumulatedThinkingContent = '';

        const openTagMatch = /<(?:thinking|think)>/.exec(remaining);
        if (openTagMatch) {
            const textBefore = remaining.substring(0, openTagMatch.index);
            if (textBefore.trim()) {
                countOutputTokens(textBefore);
                const index = openTextBlock(controller);
                sendEvent(controller, 'content_block_delta', {
                    type: 'content_block_delta',
                    index,
                    delta: { type: 'text_delta', text: textBefore }
                });
            }
            const thinkingAfter = remaining.substring(openTagMatch.index + openTagMatch[0].length);
            if (thinkingAfter) {
                if (!thinkingStarted) openThinkingBlock(controller);
                countThinkingTokens(thinkingAfter);
                sendEvent(controller, 'content_block_delta', {
                    type: 'content_block_delta',
                    index: thinkingBlockIndex,
                    delta: { type: 'thinking_delta', thinking: thinkingAfter }
                });
            }
        } else {
            countOutputTokens(remaining);
            const index = openTextBlock(controller);
            sendEvent(controller, 'content_block_delta', {
                type: 'content_block_delta',
                index,
                delta: { type: 'text_delta', text: remaining }
            });
        }
    };

    // Process thinking extraction from text content
    const processThinkingExtraction = (textContent: string, controller: TransformStreamDefaultController) => {
        // Add to buffer for processing
        accumulatedThinkingContent += textContent;

        // Try to extract complete thinking blocks
        const thinkingRegex = /<(?:thinking|think)>([\s\S]*?)<\/(?:thinking|think)>/g;
        let match;
        let lastIndex = 0;
        let hasCompleteThinkingBlock = false;

        while ((match = thinkingRegex.exec(accumulatedThinkingContent)) !== null) {
            // Send any text before this thinking block
            if (match.index > lastIndex) {
                const textBefore = accumulatedThinkingContent.substring(lastIndex, match.index);
                if (textBefore.trim()) {
                    countOutputTokens(textBefore);
                    const index = openTextBlock(controller);
                    sendEvent(controller, 'content_block_delta', {
                        type: 'content_block_delta',
                        index,
                        delta: { type: 'text_delta', text: textBefore }
                    });
                }
            }

            // Extract thinking content
            const thinkingContent = match[1];

            // Start thinking block if not already started
            if (!thinkingStarted) openThinkingBlock(controller);

            // Send thinking delta
            countThinkingTokens(thinkingContent);
            sendEvent(controller, 'content_block_delta', {
                type: 'content_block_delta',
                index: thinkingBlockIndex,
                delta: { type: 'thinking_delta', thinking: thinkingContent }
            });

            lastIndex = thinkingRegex.lastIndex;
            hasCompleteThinkingBlock = true;
        }

        // If we found complete thinking blocks, remove processed content
        if (hasCompleteThinkingBlock) {
            accumulatedThinkingContent = accumulatedThinkingContent.substring(lastIndex);
        }

        // If we have remaining text after thinking blocks, send everything except
        // any trailing prefix that could still complete an opening <think>/<thinking> tag.
        if (accumulatedThinkingContent && !accumulatedThinkingContent.includes('<thinking>') && !accumulatedThinkingContent.includes('<think>')) {
            const holdLen = partialOpenThinkTagLength(accumulatedThinkingContent);
            const emitText = holdLen > 0
                ? accumulatedThinkingContent.slice(0, accumulatedThinkingContent.length - holdLen)
                : accumulatedThinkingContent;
            if (emitText) {
                countOutputTokens(emitText);
                const index = openTextBlock(controller);
                sendEvent(controller, 'content_block_delta', {
                    type: 'content_block_delta',
                    index,
                    delta: { type: 'text_delta', text: emitText }
                });
            }
            accumulatedThinkingContent = holdLen > 0
                ? accumulatedThinkingContent.slice(accumulatedThinkingContent.length - holdLen)
                : '';
        }
    };

    const processLine = (line: string, controller: TransformStreamDefaultController): boolean => {
        const trimmedLine = line.replace(/\r$/, '');
        if (!trimmedLine.startsWith('data:')) return false;
        const data = trimmedLine.startsWith('data: ') ? trimmedLine.substring(6) : trimmedLine.substring(5);

        if (data.trim() === '[DONE]') {
            flushPendingThinkingContent(controller);
            closeActiveBlock(controller);
            flushPendingToolCalls(controller);

            // Determine final stop reason from the reason recorded as the
            // chunks streamed by, not from the frame before [DONE].
            let finalStopReason = "end_turn";
            if (upstreamFinishReason === 'tool_calls' || upstreamFinishReason === 'tool_use') finalStopReason = 'tool_use';
            else if (upstreamFinishReason === 'length') finalStopReason = 'max_tokens';
            // Completions' spelling of a policy block, in the Claude dialect's
            // member for it (`messages-create.md:4521`). A streamed `delta.refusal`
            // is also reported via `stop_reason: "refusal"` rather than as answer text.
            else if (upstreamFinishReason === 'content_filter' || hasRefusal) finalStopReason = 'refusal';
            else if ((!upstreamFinishReason || upstreamFinishReason === 'stop') && hasToolCalls) finalStopReason = 'tool_use';

            // Send message_delta with final token counts
            sendEvent(controller, 'message_delta', {
                type: 'message_delta',
                delta: { stop_reason: finalStopReason, stop_sequence: null },
                usage: buildFinalUsage()
            });

            // Send message_stop
            sendEvent(controller, 'message_stop', {
                type: 'message_stop'
            });

            done = true;
            controller.terminate();
            return true;
        }

        let openaiChunk: any;
        try {
            openaiChunk = JSON.parse(data);
        } catch (e) {
            throw new Error(`Invalid JSON in upstream SSE data (request ${requestId || 'unknown'})`);
        }

        if (openaiChunk && typeof openaiChunk === 'object' && openaiChunk.error) {
            const errMsg = typeof openaiChunk.error === 'string'
                ? openaiChunk.error
                : (openaiChunk.error.message || stringify(openaiChunk.error));
            throw new Error(`Upstream SSE error: ${errMsg} (request ${requestId || 'unknown'})`);
        }

        // With stream_options.include_usage, the usage arrives in a
        // final chunk that has an empty choices array — capture it
        // before skipping such chunks.
        captureUpstreamUsage(openaiChunk.usage);
        // Record the terminal reason here, before the empty-choices
        // skip below: the usage chunk that follows the finish chunk
        // has `choices: []`, so a later reconstruction would miss it.
        const chunkFinishReason = openaiChunk.choices?.[0]?.finish_reason;
        if (typeof chunkFinishReason === 'string') upstreamFinishReason = chunkFinishReason;
        if (!openaiChunk.choices || !Array.isArray(openaiChunk.choices) || openaiChunk.choices.length === 0) {
            return false;
        }
        const delta = openaiChunk.choices[0]?.delta;
        if (!delta) return false;

        // Handle thinking/reasoning content & signature before text/tool deltas.
        // `delta.reasoning_content` is always forwarded as a thinking block —
        // upstream thinking models (e.g. DeepSeek) may produce it even when the
        // client did not explicitly request thinking, and the round-trip requires
        // it to be present in the assistant history on the next turn.
        // Processing reasoning and signature first ensures a chunk carrying both
        // reasoning/signature and content emits thinking and keeps its signature
        // before closing the thinking block to open text.
        {
            const reasoningContent = delta.reasoning_content || delta.reasoning;
            if (reasoningContent && typeof reasoningContent === 'string') {
                if (!thinkingStarted) openThinkingBlock(controller);

                countThinkingTokens(reasoningContent);
                sendEvent(controller, 'content_block_delta', {
                    type: 'content_block_delta',
                    index: thinkingBlockIndex,
                    delta: { type: 'thinking_delta', thinking: reasoningContent }
                });
            }

            // Handle signature delta for thinking verification
            const signatureContent = delta.signature;
            if (signatureContent && typeof signatureContent === 'string') {
                accumulatedSignature += signatureContent;
            }

            // Also check for signature in the chunk metadata (similar to non-streaming)
            const reasoningItemId = openaiChunk.reasoning_item_id;
            const responseSignature = openaiChunk.signature;

            if (reasoningItemId && !accumulatedSignature) {
                accumulatedSignature = reasoningItemId;
            } else if (responseSignature && !accumulatedSignature) {
                accumulatedSignature = responseSignature;
            }
        }

        // Handle structured-output refusal deltas: Anthropic Messages has no refusal
        // content block, so record it to report `stop_reason: "refusal"` instead of
        // presenting refusal text as a normal answer (`responses-to-claude.ts:94`).
        if (typeof delta.refusal === 'string' && delta.refusal !== '') {
            hasRefusal = true;
        }

        // Handle text content delta
        if (delta.content) {
            const textContent = delta.content;

            // Check if this chunk contains thinking markers or ends with a split opening tag
            if (
                textContent.includes('<thinking>') ||
                textContent.includes('</thinking>') ||
                textContent.includes('<think>') ||
                textContent.includes('</think>') ||
                accumulatedThinkingContent ||
                partialOpenThinkTagLength(textContent) > 0
            ) {
                processThinkingExtraction(textContent, controller);
            } else {
                countOutputTokens(textContent);
                const index = openTextBlock(controller);
                sendEvent(controller, 'content_block_delta', {
                    type: 'content_block_delta',
                    index,
                    delta: { type: 'text_delta', text: textContent }
                });
            }
        }

        // Handle tool call deltas
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
            for (const tc_delta of delta.tool_calls) {
                const index = tc_delta.index ?? 0;
                if (!toolCalls[index]) {
                    toolCalls[index] = {
                        id: '',
                        name: '',
                        pendingArgs: '',
                        claudeIndex: 0,
                        started: false,
                        closed: false
                    };
                    toolCallOrder.push(index);
                }
                const tc = toolCalls[index];

                if (tc.closed) {
                    throw new Error(`Upstream emitted tool_call delta for already-closed tool index ${index} (request ${requestId || 'unknown'})`);
                }

                if (tc_delta.id) tc.id = tc_delta.id;
                if (tc_delta.function?.name) tc.name = tc_delta.function.name;
                if (tc_delta.function?.arguments) {
                    countToolCallTokens(tc_delta.function.arguments);
                    if (tc.started) {
                        sendEvent(controller, 'content_block_delta', {
                            type: 'content_block_delta',
                            index: tc.claudeIndex,
                            delta: { type: 'input_json_delta', partial_json: tc_delta.function.arguments }
                        });
                    } else {
                        tc.pendingArgs += tc_delta.function.arguments;
                    }
                }

                // Start the active tool_use block when id and name are known and no
                // other tool block is currently open. Additional parallel tool calls
                // buffer their arguments until the active tool block closes, so
                // interleaved deltas never hit an already-stopped block.
                if (tc.id && tc.name && !tc.started && activeToolCallIndex === null) {
                    flushPendingThinkingContent(controller);
                    closeActiveBlock(controller);
                    contentBlockIndex++;
                    tc.claudeIndex = contentBlockIndex;
                    tc.started = true;
                    hasToolCalls = true;
                    activeBlock = { type: 'tool', index: contentBlockIndex };
                    activeToolCallIndex = index;

                    sendEvent(controller, 'content_block_start', {
                        type: 'content_block_start',
                        index: contentBlockIndex,
                        content_block: {
                            type: 'tool_use',
                            id: tc.id,
                            name: tc.name,
                            input: {}
                        }
                    });

                    if (tc.pendingArgs) {
                        sendEvent(controller, 'content_block_delta', {
                            type: 'content_block_delta',
                            index: tc.claudeIndex,
                            delta: { type: 'input_json_delta', partial_json: tc.pendingArgs }
                        });
                        tc.pendingArgs = '';
                    }
                }
            }
        }

        return false;
    };

    return {
        async transform(chunk: Uint8Array, controller: TransformStreamDefaultController) {
            if (!initialized) {
                // Initialize output token counting (must complete before the
                // first delta so the tokenizer is ready for it). Input tokens
                // were resolved by the caller and arrive on the parameter.
                await initializeTokenCounting();

                // Send message_start event with input tokens
                sendEvent(controller, 'message_start', {
                    type: 'message_start',
                    message: {
                        id: messageMutex,
                        type: 'message',
                        role: 'assistant',
                        model,
                        content: [],
                        stop_reason: null,
                        stop_sequence: null,
                        usage: { input_tokens: inputTokens, output_tokens: outputTokens }
                    }
                });
                initialized = true;
            }

            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
                if (processLine(line, controller)) return;
            }
        },

        flush(controller: TransformStreamDefaultController) {
            buffer += decoder.decode();
            if (!done && buffer.trim()) {
                for (const line of buffer.split("\n")) {
                    if (processLine(line, controller)) return;
                }
            }
            if (!done) {
                // A normal OpenAI stream terminates through the [DONE] branch above,
                // which calls controller.terminate(). Reaching flush without it is an
                // unexpected EOF, not a successful response to finalize.
                throw new Error(`Upstream SSE stream ended before [DONE] (request ${requestId || 'unknown'})`);
            }
        }
    };
}