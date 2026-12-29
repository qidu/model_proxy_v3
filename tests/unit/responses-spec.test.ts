import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectResponsesSpec,
  canonicalizeOpenResponsesRequestForOpenAI,
  formatOpenResponsesItem,
  formatOpenResponsesResource,
  formatOpenResponsesStreamEvent,
  createOpenResponsesSseTransformStream,
} from '../../src/utils/responses-spec.js';
import { handleResponsesRequest } from '../../src/handlers/responses.js';
import { handlePassthroughRequest } from '../../src/handlers/passthrough.js';
import { createLogger } from '../../src/utils/logger.js';
import type { ModelRouteConfig, ProxyConfig } from '../../src/utils/config-loader.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function parseSseFrames(text: string): Array<{ event?: string; data: string; json?: Record<string, unknown> }> {
  const frames: Array<{ event?: string; data: string; json?: Record<string, unknown> }> = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    const data = dataLines.join('\n');
    let json: Record<string, unknown> | undefined;
    if (data && data !== '[DONE]') {
      try { json = JSON.parse(data); } catch { /* leave undefined */ }
    }
    frames.push({ event, data, json });
  }
  return frames;
}

describe('detectResponsesSpec', () => {
  it('detects open-responses from slug-prefixed tools[].type', () => {
    assert.equal(
      detectResponsesSpec({ model: 'm', input: 'hi', tools: [{ type: 'acme:custom_document_search' }] }),
      'open-responses',
    );
    assert.equal(
      detectResponsesSpec({
        model: 'm',
        input: 'hi',
        tools: [{ type: 'function', name: 'f' }, { type: 'openai:web_search' }],
      }),
      'open-responses',
    );
    assert.equal(
      detectResponsesSpec({ model: 'm', input: 'hi', tools: [{ type: 'anthropic:bash' }] }),
      'open-responses',
    );
  });

  it('detects openai-responses from unprefixed OpenAI built-in tools', () => {
    for (const type of [
      'web_search_preview',
      'web_search_preview_2025_03_11',
      'file_search',
      'code_interpreter',
      'computer',
      'computer_use_preview',
      'image_generation',
      'shell',
      'apply_patch',
      'programmatic_tool_calling',
      'custom',
    ]) {
      assert.equal(
        detectResponsesSpec({ model: 'm', input: 'hi', tools: [{ type }] }),
        'openai-responses',
        `expected openai-responses for tool type ${type}`,
      );
    }
  });

  it('detects open-responses from slug-prefixed input[].type', () => {
    assert.equal(
      detectResponsesSpec({
        model: 'm',
        input: [
          { type: 'message', role: 'user', content: 'hi' },
          { type: 'acme:search_result', id: 'sr_1', status: 'completed' },
        ],
      }),
      'open-responses',
    );
    assert.equal(
      detectResponsesSpec({
        model: 'm',
        input: [{ type: 'openai:web_search_call', id: 'ws_1', status: 'completed' }],
      }),
      'open-responses',
    );
  });

  it('detects openai-responses from unprefixed OpenAI proprietary input items', () => {
    for (const type of [
      'computer_call',
      'computer_call_output',
      'local_shell_call',
      'shell_call',
      'shell_call_output',
      'apply_patch_call',
      'apply_patch_call_output',
      'tool_search_call',
      'tool_search_output',
      'configuration_update',
      'compaction_trigger',
      'custom_tool_call',
    ]) {
      assert.equal(
        detectResponsesSpec({ model: 'm', input: [{ type, id: 'x' }] }),
        'openai-responses',
        `expected openai-responses for input item type ${type}`,
      );
    }
  });

  it('detects openai-responses from top-level include, conversation, or prompt', () => {
    assert.equal(detectResponsesSpec({ model: 'm', input: 'hi', include: ['reasoning.encrypted_content'] }), 'openai-responses');
    assert.equal(detectResponsesSpec({ model: 'm', input: 'hi', conversation: 'conv_123' }), 'openai-responses');
    assert.equal(detectResponsesSpec({ model: 'm', input: 'hi', prompt: { id: 'pmpt_1' } }), 'openai-responses');
  });

  it('follows decision-matrix precedence: *:* in tools[] or input[] wins over OpenAI built-ins and top-level params', () => {
    // tools[] slug wins over top-level include/conversation
    assert.equal(
      detectResponsesSpec({
        model: 'm',
        input: 'hi',
        tools: [{ type: 'openai:web_search' }],
        include: ['reasoning.encrypted_content'],
      }),
      'open-responses',
    );
    // input[] slug wins over top-level include
    assert.equal(
      detectResponsesSpec({
        model: 'm',
        input: [{ type: 'acme:search_result', id: 'sr_1' }],
        include: ['reasoning.encrypted_content'],
      }),
      'open-responses',
    );
    // input[] slug wins over tools[] unprefixed OpenAI built-in (OpenAI never defines *:* syntax)
    assert.equal(
      detectResponsesSpec({
        model: 'm',
        tools: [{ type: 'file_search' }],
        input: [{ type: 'acme:search_result', id: 'sr_1' }],
      }),
      'open-responses',
    );
  });

  it('classifies neutral requests (including item_reference, compaction, and reasoning with content arrays) as dual-compatible', () => {
    assert.equal(detectResponsesSpec({ model: 'm', input: 'hello' }), 'dual-compatible');
    assert.equal(
      detectResponsesSpec({
        model: 'm',
        tools: [{ type: 'function', name: 'get_weather', parameters: {} }],
        input: [
          { type: 'item_reference', id: 'msg_1' },
          { type: 'compaction', id: 'cmp_1', encrypted_content: 'abc' },
          { type: 'reasoning', id: 'rs_1', content: [{ type: 'reasoning_text', text: 'thinking' }] },
          { type: 'message', role: 'user', content: 'hi' },
        ],
      }),
      'dual-compatible',
    );
  });
});

describe('canonicalizeOpenResponsesRequestForOpenAI', () => {
  it('strips openai: prefix from tools, input, and tool_choice while preserving other slugs and references', () => {
    const untouchedMsg = { type: 'message', role: 'user', content: 'hi' };
    const acmeTool = { type: 'acme:custom_document_search', documents: [] };
    const original: Record<string, unknown> = {
      model: 'gpt-5',
      tools: [{ type: 'openai:web_search' }, acmeTool],
      input: [untouchedMsg, { type: 'openai:web_search_call', id: 'ws_1', status: 'completed' }, { type: 'acme:search_result', id: 'sr_1' }],
      tool_choice: { type: 'openai:web_search' },
    };

    const canonical = canonicalizeOpenResponsesRequestForOpenAI(original);

    assert.notEqual(canonical, original);
    assert.deepEqual(canonical.tools, [{ type: 'web_search' }, acmeTool]);
    assert.equal((canonical.tools as unknown[])[1], acmeTool);
    assert.equal((canonical.input as unknown[])[0], untouchedMsg);
    assert.deepEqual((canonical.input as unknown[])[1], { type: 'web_search_call', id: 'ws_1', status: 'completed' });
    assert.deepEqual((canonical.input as unknown[])[2], { type: 'acme:search_result', id: 'sr_1' });
    assert.deepEqual(canonical.tool_choice, { type: 'web_search' });
    // Original object must not be mutated
    assert.equal(((original.tools as Array<Record<string, unknown>>)[0]).type, 'openai:web_search');
  });

  it('returns the exact same object reference when no openai: prefix is present', () => {
    const body = { model: 'gpt-5', tools: [{ type: 'acme:search' }], input: 'hello' };
    assert.equal(canonicalizeOpenResponsesRequestForOpenAI(body), body);
  });
});

describe('formatOpenResponsesItem / Resource / StreamEvent', () => {
  it('prefixes unprefixed non-standard items with openai:, adds required id/status, cleans message/reasoning/function_call', () => {
    const ws = formatOpenResponsesItem({ id: 'ws_1', type: 'web_search_call', status: 'completed', action: { type: 'search' } });
    assert.equal(ws.type, 'openai:web_search_call');

    const custom = formatOpenResponsesItem({ id: 'ct_1', call_id: 'call_1', type: 'custom_tool_call', name: 'sql', input: 'SELECT 1' }, 'in_progress');
    assert.equal(custom.type, 'openai:custom_tool_call');
    assert.equal(custom.status, 'in_progress');

    const alreadyPrefixed = formatOpenResponsesItem({ id: 'sr_1', type: 'acme:search_result', status: 'completed' });
    assert.equal(alreadyPrefixed.type, 'acme:search_result');

    const reasoning = formatOpenResponsesItem({ id: 'rs_1', type: 'reasoning', content: [{ type: 'reasoning_text', text: 'plan' }] });
    assert.equal(reasoning.type, 'reasoning');
    assert.equal(reasoning.status, 'completed');
    assert.deepEqual(reasoning.summary, []);

    const msg = formatOpenResponsesItem({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [
        { type: 'output_text', text: 'answer' },
        { type: 'reasoning_text', text: 'plan' },
      ],
    });
    assert.deepEqual(msg.content, [{ type: 'output_text', text: 'answer', annotations: [] }]);

    const fn = formatOpenResponsesItem({
      id: 'fc_1',
      type: 'function_call',
      call_id: 'call_1',
      name: 'query',
      namespace: 'db',
      arguments: '{}',
      status: 'completed',
    });
    assert.equal('namespace' in fn, false);
  });

  it('populates ResponseResource required fields when fillRequiredFields is true', () => {
    const shaped = formatOpenResponsesResource(
      {
        id: 'resp_1',
        object: 'response',
        created_at: 1700000000,
        status: 'completed',
        model: 'm',
        output: [{ id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 2 } },
      },
      { tools: [{ type: 'openai:web_search' }], temperature: 0.3, instructions: 'be brief' },
      { fillRequiredFields: true },
    );

    assert.equal(typeof shaped.completed_at, 'number');
    assert.equal(shaped.instructions, 'be brief');
    assert.equal(shaped.temperature, 0.3);
    assert.deepEqual(shaped.tools, [{ type: 'openai:web_search' }]);
    assert.equal(shaped.tool_choice, 'auto');
    assert.equal(shaped.truncation, 'disabled');
    assert.equal(shaped.parallel_tool_calls, true);
    assert.deepEqual(shaped.text, { format: { type: 'text' } });
    assert.equal(shaped.store, true);
    assert.equal(shaped.background, false);
    assert.equal(shaped.service_tier, 'default');
    assert.deepEqual(shaped.metadata, {});
    assert.deepEqual(shaped.usage, {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 0 },
    });
  });

  it('prefixes non-standard streaming event types and normalizes embedded item/response', () => {
    const evt = formatOpenResponsesStreamEvent({
      type: 'response.web_search_call.in_progress',
      sequence_number: 2,
      item_id: 'ws_1',
      output_index: 0,
    });
    assert.equal(evt.type, 'openai:response.web_search_call.in_progress');

    const added = formatOpenResponsesStreamEvent({
      type: 'response.output_item.added',
      sequence_number: 1,
      output_index: 0,
      item: { id: 'ct_1', call_id: 'c1', type: 'custom_tool_call', name: 'sql', input: '' },
    });
    assert.equal(added.type, 'response.output_item.added');
    assert.deepEqual(added.item, {
      id: 'ct_1',
      call_id: 'c1',
      type: 'openai:custom_tool_call',
      name: 'sql',
      input: '',
      status: 'in_progress',
    });
  });

  it('transforms SSE streams chunk-by-chunk while preserving keep-alives and [DONE]', async () => {
    const rawSse = [
      ': keep-alive\n\n',
      'event: response.web_search_call.in_progress\ndata: {"type":"response.web_search_call.in_progress","sequence_number":1,"item_id":"ws_1"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","sequence_number":2,"output_index":0,"item":{"id":"ws_1","type":"web_search_call","status":"completed"}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const encoder = new TextEncoder();
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split across arbitrary small chunks to verify reassembly
        for (let i = 0; i < rawSse.length; i += 17) {
          controller.enqueue(encoder.encode(rawSse.slice(i, i + 17)));
        }
        controller.close();
      },
    });

    const outText = await new Response(input.pipeThrough(createOpenResponsesSseTransformStream())).text();
    assert.ok(outText.includes(': keep-alive\n\n'));
    const frames = parseSseFrames(outText);
    assert.equal(frames[1].event, 'openai:response.web_search_call.in_progress');
    assert.equal(frames[1].json?.type, 'openai:response.web_search_call.in_progress');
    assert.equal(frames[2].event, 'response.output_item.done');
    assert.equal((frames[2].json?.item as Record<string, unknown>).type, 'openai:web_search_call');
    assert.equal(frames[3].data, '[DONE]');
  });
});

describe('/v1/responses spec detection & shaping integration', () => {
  const logger = createLogger({ LOG_LEVEL: 'error' });

  it('canonicalizes open-responses request to openai-responses upstream and adapts JSON response back to open-responses', async () => {
    let seenUpstreamBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenUpstreamBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        id: 'resp_upstream_1',
        object: 'response',
        created_at: 1700000001,
        status: 'completed',
        model: 'gpt-5',
        output: [
          { id: 'ws_1', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'news' } },
          { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'Here you go', annotations: [] }] },
        ],
        usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const req = new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5',
        tools: [{ type: 'openai:web_search' }],
        input: [
          { type: 'openai:web_search_call', id: 'ws_0', status: 'completed' },
          { type: 'message', role: 'user', content: 'summarize' },
        ],
      }),
    });

    const route: ModelRouteConfig = {
      targetUrl: 'https://api.openai.com/v1',
      upstreamMode: 'openai-responses',
      transforms: [],
    };
    const res = await handleResponsesRequest(req, 'https://api.openai.com/v1/responses', {}, 'req-1', 'gpt-5', {}, logger, 'openai-responses', route);
    assert.equal(res.status, 200);

    // Upstream saw canonicalized OpenAI Responses request
    assert.deepEqual(seenUpstreamBody?.tools, [{ type: 'web_search' }]);
    assert.equal(((seenUpstreamBody?.input as Array<Record<string, unknown>>)[0]).type, 'web_search_call');

    // Client receives Open Responses shaped output items
    const json = await res.json() as Record<string, unknown>;
    const output = json.output as Array<Record<string, unknown>>;
    assert.equal(output[0].type, 'openai:web_search_call');
    assert.equal(output[1].type, 'message');
  });

  it('adapts SSE stream from openai-responses upstream back to open-responses for open-responses clients', async () => {
    const upstreamSse = [
      'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_s1","object":"response","created_at":1700000001,"status":"in_progress","model":"gpt-5","output":[]}}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"id":"ws_1","type":"web_search_call","status":"in_progress"}}\n\n',
      'event: response.web_search_call.searching\ndata: {"type":"response.web_search_call.searching","sequence_number":2,"item_id":"ws_1","output_index":0}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","sequence_number":3,"output_index":0,"item":{"id":"ws_1","type":"web_search_call","status":"completed"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","sequence_number":4,"response":{"id":"resp_s1","object":"response","created_at":1700000001,"status":"completed","model":"gpt-5","output":[{"id":"ws_1","type":"web_search_call","status":"completed"}]}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    globalThis.fetch = (async () => new Response(upstreamSse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;

    const req = new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5',
        stream: true,
        tools: [{ type: 'openai:web_search' }],
        input: 'search latest news',
      }),
    });

    const route: ModelRouteConfig = {
      targetUrl: 'https://api.openai.com/v1',
      upstreamMode: 'openai-responses',
      transforms: [],
    };
    const res = await handleResponsesRequest(req, 'https://api.openai.com/v1/responses', {}, 'req-2', 'gpt-5', {}, logger, 'openai-responses', route);
    assert.equal(res.status, 200);

    const frames = parseSseFrames(await res.text());
    assert.equal((frames[1].json?.item as Record<string, unknown>).type, 'openai:web_search_call');
    assert.equal(frames[2].event, 'openai:response.web_search_call.searching');
    assert.equal(frames[2].json?.type, 'openai:response.web_search_call.searching');
    assert.equal((frames[3].json?.item as Record<string, unknown>).type, 'openai:web_search_call');
    const completedOutput = (frames[4].json?.response as Record<string, unknown>).output as Array<Record<string, unknown>>;
    assert.equal(completedOutput[0].type, 'openai:web_search_call');
  });

  it('leaves request and response untouched when configured route upstreamMode is open-responses', async () => {
    let seenUpstreamBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenUpstreamBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        id: 'resp_or_1',
        object: 'response',
        status: 'completed',
        output: [{ id: 'ws_1', type: 'web_search_call', status: 'completed' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const req = new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'open-model',
        tools: [{ type: 'openai:web_search' }],
        input: 'hi',
      }),
    });

    // resolveUpstreamTarget canonicalizes attemptUpstreamMode to 'openai-responses',
    // while route.upstreamMode preserves the configured 'open-responses'.
    const route: ModelRouteConfig = {
      targetUrl: 'https://openresponses.example/v1',
      upstreamMode: 'open-responses',
      transforms: [],
    };
    const res = await handleResponsesRequest(req, 'https://openresponses.example/v1/responses', {}, 'req-3', 'open-model', {}, logger, 'openai-responses', route);
    assert.equal(res.status, 200);
    assert.deepEqual(seenUpstreamBody?.tools, [{ type: 'openai:web_search' }]);
    const json = await res.json() as Record<string, unknown>;
    // Native open-responses upstream response is passed through verbatim
    assert.equal(((json.output as Array<Record<string, unknown>>)[0]).type, 'web_search_call');
  });

  it('shapes converter (openai-completions) JSON and SSE responses to Open Responses when client requests open-responses', async () => {
    let seenCompletionsBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenCompletionsBody = JSON.parse(String(init?.body));
      if (seenCompletionsBody?.stream === true) {
        const sse = [
          'data: {"id":"cmpl_1","object":"chat.completion.chunk","model":"deepseek-r1","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"step 1"},"finish_reason":null}]}\n\n',
          'data: {"id":"cmpl_1","object":"chat.completion.chunk","model":"deepseek-r1","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":null}]}\n\n',
          'data: {"id":"cmpl_1","object":"chat.completion.chunk","model":"deepseek-r1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"run_sql","arguments":"{\\"input\\":\\"SELECT 1\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"id":"cmpl_1","object":"chat.completion.chunk","model":"deepseek-r1","choices":[],"usage":{"prompt_tokens":15,"completion_tokens":10,"total_tokens":25}}\n\n',
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({
        id: 'cmpl_1',
        object: 'chat.completion',
        created: 1700000001,
        model: 'deepseek-r1',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            reasoning_content: 'step 1',
            content: 'running query',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run_sql', arguments: '{"input":"SELECT 1"}' } }],
          },
        }],
        usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const payload = {
      model: 'deepseek-r1',
      temperature: 0.2,
      tools: [{ type: 'openai:custom', name: 'run_sql', description: 'Run SQL' }],
      input: 'query users',
    };

    // 1. Non-streaming open-responses via openai-completions converter
    const jsonRes = await handleResponsesRequest(
      new Request('http://localhost/v1/responses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
      'https://upstream.example/v1/chat/completions',
      {},
      'req-4',
      'deepseek-r1',
      {},
      logger,
      'openai-completions',
    );
    assert.equal(jsonRes.status, 200);
    // Upstream received converted custom tool (openai:custom -> custom -> completions function)
    assert.equal(((seenCompletionsBody?.tools as Array<Record<string, unknown>>)[0]).type, 'function');

    const body = await jsonRes.json() as Record<string, unknown>;
    assert.equal(typeof body.completed_at, 'number');
    assert.equal(body.temperature, 0.2);
    assert.deepEqual(body.tools, payload.tools);
    assert.equal(body.tool_choice, 'auto');
    assert.equal(body.truncation, 'disabled');
    assert.deepEqual(body.usage, {
      input_tokens: 15,
      output_tokens: 10,
      total_tokens: 25,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    });

    const out = body.output as Array<Record<string, unknown>>;
    const reasoningItem = out.find(i => i.type === 'reasoning');
    assert.ok(reasoningItem);
    assert.deepEqual(reasoningItem.summary, []);
    const msgItem = out.find(i => i.type === 'message');
    assert.ok(msgItem);
    assert.deepEqual(msgItem.content, [{ type: 'output_text', text: 'running query', annotations: [] }]);
    const customItem = out.find(i => i.type === 'openai:custom_tool_call');
    assert.ok(customItem);
    assert.equal(customItem.status, 'completed');
    assert.equal(customItem.input, 'SELECT 1');

    // 2. Streaming open-responses via openai-completions converter
    const sseRes = await handleResponsesRequest(
      new Request('http://localhost/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, stream: true }),
      }),
      'https://upstream.example/v1/chat/completions',
      {},
      'req-5',
      'deepseek-r1',
      {},
      logger,
      'openai-completions',
    );
    assert.equal(sseRes.status, 200);
    const frames = parseSseFrames(await sseRes.text());
    const customDelta = frames.find(f => f.event === 'openai:response.custom_tool_call_input.delta');
    assert.ok(customDelta, 'expected prefixed custom_tool_call_input.delta event');
    const customDone = frames.find(f => f.event === 'openai:response.custom_tool_call_input.done');
    assert.ok(customDone, 'expected prefixed custom_tool_call_input.done event');
    const completed = frames.find(f => f.event === 'response.completed');
    assert.ok(completed?.json?.response);
    const completedResp = completed.json.response as Record<string, unknown>;
    assert.equal(typeof completedResp.completed_at, 'number');
    const completedOut = completedResp.output as Array<Record<string, unknown>>;
    assert.ok(completedOut.some(i => i.type === 'openai:custom_tool_call' && i.status === 'completed'));
    const completedMsg = completedOut.find(i => i.type === 'message');
    assert.deepEqual(completedMsg?.content, [{ type: 'output_text', text: 'done', annotations: [] }]);
  });

  it('keeps openai-responses converter behavior unchanged for non-open-responses requests', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: 'cmpl_2',
      object: 'chat.completion',
      created: 1700000001,
      model: 'deepseek-r1',
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', reasoning_content: 'hidden thought', content: 'hello' },
      }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

    const res = await handleResponsesRequest(
      new Request('http://localhost/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-r1', input: 'hi' }),
      }),
      'https://upstream.example/v1/chat/completions',
      {},
      'req-6',
      'deepseek-r1',
      {},
      logger,
      'openai-completions',
    );
    const body = await res.json() as Record<string, unknown>;
    // OpenAI Responses converter path preserves existing minimal envelope & Codex reasoning_text round-trip
    assert.equal('completed_at' in body, false);
    const msg = (body.output as Array<Record<string, unknown>>).find(i => i.type === 'message');
    const parts = msg?.content as Array<Record<string, unknown>>;
    assert.ok(parts.some(p => p.type === 'reasoning_text'));
  });

  it('does NOT modify request or response bodies on /passthrough/v1/responses', async () => {
    const rawRequestBody = JSON.stringify({
      model: 'gpt-5',
      tools: [{ type: 'openai:web_search' }],
      input: [{ type: 'openai:web_search_call', id: 'ws_0', status: 'completed' }],
    });
    const rawResponseBody = JSON.stringify({
      id: 'resp_pt_1',
      object: 'response',
      status: 'completed',
      output: [{ id: 'ws_1', type: 'web_search_call', status: 'completed' }],
    });

    let seenRawBody = '';
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.body instanceof Uint8Array) {
        seenRawBody = new TextDecoder().decode(init.body);
      } else if (init?.body instanceof ReadableStream) {
        seenRawBody = await new Response(init.body).text();
      } else {
        seenRawBody = String(init?.body ?? '');
      }
      return new Response(rawResponseBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const proxyConfig: ProxyConfig = {
      passthrough: {
        openai: { base: 'https://api.openai.com', mode: 'openai-responses', key: 'sk-test' },
      },
    } as unknown as ProxyConfig;

    const req = new Request('http://localhost/passthrough/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawRequestBody,
    });

    const res = await handlePassthroughRequest(
      req,
      '/passthrough/v1/responses',
      proxyConfig,
      {},
      logger,
      'req-pt-1',
      {},
      'user-key',
      undefined,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(seenRawBody, rawRequestBody);
    assert.equal(await res.text(), rawResponseBody);
  });
});
