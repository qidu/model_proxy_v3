import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import handler from '../../src/index.js';
import { clearProxyConfigCache } from '../../src/utils/config-loader.js';
import type { Env } from '../../src/types/shared.js';

const realFetch = globalThis.fetch;
let tempDir = '';
let configPath = '';

function makeEnv(): Env {
  return {
    PROXY_CONFIG_PATH: configPath,
    LOG_LEVEL: 'error',
    VERSION: 'accel-buffering-test',
  };
}

function writeConfig(toml: string): void {
  writeFileSync(configPath, toml, 'utf8');
  clearProxyConfigCache();
}

function mockSseUpstream(chunks: string[], extraHeaders: Record<string, string> = {}): void {
  globalThis.fetch = (async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', ...extraHeaders },
    });
  }) as typeof fetch;
}

describe('SSE X-Accel-Buffering response header', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'proxy-accel-buffering-'));
    configPath = join(tempDir, 'proxy_config.toml');
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    clearProxyConfigCache();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('sets X-Accel-Buffering: no on converted /v1/messages SSE responses', async () => {
    writeConfig(`
[models.default]
upstream_mode = "openai-completions"
base_url = "https://upstream.example"
api_key = "upstream-key"
`);
    mockSseUpstream([
      'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"gpt-test","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n',
      'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"gpt-test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);

    const res = await handler.fetch(new Request('http://proxy/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'client-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-test',
        max_tokens: 32,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }), makeEnv());

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    await res.text();
  });

  it('sets X-Accel-Buffering: no on native /v1/responses pass-through SSE responses', async () => {
    writeConfig(`
[models.default]
upstream_mode = "openai-responses"
base_url = "https://upstream.example"
api_key = "upstream-key"
`);
    mockSseUpstream([
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[]}}\n\n',
    ]);

    const res = await handler.fetch(new Request('http://proxy/v1/responses', {
      method: 'POST',
      headers: { Authorization: 'Bearer client-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5',
        stream: true,
        input: 'hi',
      }),
    }), makeEnv());

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    await res.text();
  });

  it('sets X-Accel-Buffering: no on /passthrough/* SSE responses even when upstream omits it', async () => {
    writeConfig(`
[models.passthrough]
p1 = { base = "https://upstream.example", mode = "openai-completions", key = "upstream-key" }
`);
    mockSseUpstream([
      'data: {"id":"cmpl-2","object":"chat.completion.chunk","created":1,"model":"gpt-test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);

    const res = await handler.fetch(new Request('http://proxy/passthrough/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer client-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-test',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }), makeEnv());

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    await res.text();
  });

  it('preserves an explicit X-Accel-Buffering header already present on an SSE response', async () => {
    writeConfig(`
[models.claude]
upstream_mode = "anthropic-messages"
base_url = "https://upstream.example"
api_key = "upstream-key"
"claude-*" = {}
`);
    mockSseUpstream(
      ['event: message_stop\ndata: {"type":"message_stop"}\n\n'],
      { 'X-Accel-Buffering': 'yes' },
    );

    const res = await handler.fetch(new Request('http://proxy/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'client-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 32,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }), makeEnv());

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-accel-buffering'), 'yes');
    await res.text();
  });

  it('does not add X-Accel-Buffering to non-streaming JSON responses', async () => {
    writeConfig(`
[models.default]
upstream_mode = "openai-completions"
base_url = "https://upstream.example"
api_key = "upstream-key"
`);
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: 'cmpl-3',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-test',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

    const res = await handler.fetch(new Request('http://proxy/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'client-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-test',
        max_tokens: 32,
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }), makeEnv());

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    assert.equal(res.headers.get('x-accel-buffering'), null);
    await res.text();
  });

  describe('preserves upstream X-Accel-* headers from openai-completions to all endpoints', () => {
    const accelHeaders = {
      'X-Accel-Buffering': 'no',
      'X-Accel-Limit-Rate': '262144',
      'X-Accel-Expires': '0',
      'X-Upstream-Ignored': 'drop-me',
    };

    const jsonCompletion = () => JSON.stringify({
      id: 'cmpl-accel',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-test',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });

    const sseCompletionChunks = [
      'data: {"id":"cmpl-accel","object":"chat.completion.chunk","created":1,"model":"gpt-test","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
      'data: {"id":"cmpl-accel","object":"chat.completion.chunk","created":1,"model":"gpt-test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ];

    function writeDefaultOpenAiConfig(): void {
      writeConfig(`
[models.default]
upstream_mode = "openai-completions"
base_url = "https://upstream.example"
api_key = "upstream-key"

[models.EMBEDDING]
upstream_mode = "openai-completions"
base_url = "https://upstream.example"
api_key = "upstream-key"
"embed-test" = {}
`);
    }

    function mockJsonUpstream(body: unknown, extraHeaders: Record<string, string> = accelHeaders, status = 200): void {
      globalThis.fetch = (async () => new Response(
        typeof body === 'string' ? body : JSON.stringify(body),
        { status, headers: { 'Content-Type': 'application/json', ...extraHeaders } },
      )) as typeof fetch;
    }

    it('preserves X-Accel-* on /v1/messages (streaming and non-streaming) and keeps non-accel dropped', async () => {
      writeDefaultOpenAiConfig();

      mockSseUpstream(sseCompletionChunks, { 'X-Accel-Limit-Rate': '102400', 'X-Upstream-Ignored': 'drop-me' });
      const sseRes = await handler.fetch(new Request('http://proxy/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': 'client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      }), makeEnv());
      assert.equal(sseRes.status, 200);
      assert.equal(sseRes.headers.get('x-accel-limit-rate'), '102400');
      assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
      assert.equal(sseRes.headers.get('x-upstream-ignored'), null);
      await sseRes.text();

      mockJsonUpstream(jsonCompletion());
      const jsonRes = await handler.fetch(new Request('http://proxy/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': 'client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      }), makeEnv());
      assert.equal(jsonRes.status, 200);
      assert.equal(jsonRes.headers.get('x-accel-buffering'), 'no');
      assert.equal(jsonRes.headers.get('x-accel-limit-rate'), '262144');
      assert.equal(jsonRes.headers.get('x-accel-expires'), '0');
      assert.equal(jsonRes.headers.get('x-upstream-ignored'), null);
      await jsonRes.text();
    });

    it('preserves X-Accel-* on /v1/responses (SSE, JSON, input_tokens, compact)', async () => {
      writeDefaultOpenAiConfig();

      mockSseUpstream(sseCompletionChunks, accelHeaders);
      const sseRes = await handler.fetch(new Request('http://proxy/v1/responses', {
        method: 'POST',
        headers: { Authorization: 'Bearer client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', stream: true, input: 'hi' }),
      }), makeEnv());
      assert.equal(sseRes.status, 200);
      assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
      assert.equal(sseRes.headers.get('x-accel-limit-rate'), '262144');
      assert.equal(sseRes.headers.get('x-accel-expires'), '0');
      assert.equal(sseRes.headers.get('x-upstream-ignored'), null);
      await sseRes.text();

      mockJsonUpstream(jsonCompletion());
      const jsonRes = await handler.fetch(new Request('http://proxy/v1/responses', {
        method: 'POST',
        headers: { Authorization: 'Bearer client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', stream: false, input: 'hi' }),
      }), makeEnv());
      assert.equal(jsonRes.status, 200);
      assert.equal(jsonRes.headers.get('x-accel-limit-rate'), '262144');
      assert.equal(jsonRes.headers.get('x-accel-expires'), '0');
      assert.equal(jsonRes.headers.get('x-upstream-ignored'), null);
      await jsonRes.text();

      mockJsonUpstream(jsonCompletion());
      const inputTokensRes = await handler.fetch(new Request('http://proxy/v1/responses/input_tokens', {
        method: 'POST',
        headers: { Authorization: 'Bearer client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', input: 'hi' }),
      }), makeEnv());
      assert.equal(inputTokensRes.status, 200);
      assert.equal(inputTokensRes.headers.get('x-accel-limit-rate'), '262144');
      await inputTokensRes.text();

      mockJsonUpstream(jsonCompletion());
      const compactRes = await handler.fetch(new Request('http://proxy/v1/responses/compact', {
        method: 'POST',
        headers: { Authorization: 'Bearer client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', input: 'hi' }),
      }), makeEnv());
      assert.equal(compactRes.status, 200);
      assert.equal(compactRes.headers.get('x-accel-limit-rate'), '262144');
      await compactRes.text();
    });

    it('preserves X-Accel-* on /v1/chat/completions, /v1/interactions, Gemini generateContent, and /v1/embeddings', async () => {
      writeDefaultOpenAiConfig();

      // /v1/chat/completions (native openai-completions)
      mockSseUpstream(sseCompletionChunks, accelHeaders);
      const chatRes = await handler.fetch(new Request('http://proxy/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      }), makeEnv());
      assert.equal(chatRes.status, 200);
      assert.equal(chatRes.headers.get('x-accel-buffering'), 'no');
      assert.equal(chatRes.headers.get('x-accel-limit-rate'), '262144');
      await chatRes.text();

      // /v1/interactions (SSE + JSON)
      mockSseUpstream(sseCompletionChunks, accelHeaders);
      const interSse = await handler.fetch(new Request('http://proxy/v1/interactions', {
        method: 'POST',
        headers: { 'x-goog-api-key': 'client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', stream: true, input: 'hi' }),
      }), makeEnv());
      assert.equal(interSse.status, 200);
      assert.equal(interSse.headers.get('x-accel-limit-rate'), '262144');
      assert.equal(interSse.headers.get('x-accel-expires'), '0');
      assert.equal(interSse.headers.get('x-upstream-ignored'), null);
      await interSse.text();

      mockJsonUpstream(jsonCompletion());
      const interJson = await handler.fetch(new Request('http://proxy/v1/interactions', {
        method: 'POST',
        headers: { 'x-goog-api-key': 'client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', stream: false, input: 'hi' }),
      }), makeEnv());
      assert.equal(interJson.status, 200);
      assert.equal(interJson.headers.get('x-accel-limit-rate'), '262144');
      await interJson.text();

      // :streamGenerateContent and :generateContent
      mockSseUpstream(sseCompletionChunks, accelHeaders);
      const gemSse = await handler.fetch(new Request('http://proxy/v1beta/models/gpt-test:streamGenerateContent?alt=sse', {
        method: 'POST',
        headers: { 'x-goog-api-key': 'client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      }), makeEnv());
      assert.equal(gemSse.status, 200);
      assert.equal(gemSse.headers.get('x-accel-limit-rate'), '262144');
      assert.equal(gemSse.headers.get('x-accel-buffering'), 'no');
      await gemSse.text();

      mockJsonUpstream(jsonCompletion());
      const gemJson = await handler.fetch(new Request('http://proxy/v1beta/models/gpt-test:generateContent', {
        method: 'POST',
        headers: { 'x-goog-api-key': 'client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      }), makeEnv());
      assert.equal(gemJson.status, 200);
      assert.equal(gemJson.headers.get('x-accel-limit-rate'), '262144');
      await gemJson.text();

      // /v1/embeddings
      mockJsonUpstream({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], model: 'embed-test', usage: { prompt_tokens: 2, total_tokens: 2 } });
      const embedRes = await handler.fetch(new Request('http://proxy/v1/embeddings', {
        method: 'POST',
        headers: { Authorization: 'Bearer client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'embed-test', input: 'hello' }),
      }), makeEnv());
      assert.equal(embedRes.status, 200);
      assert.equal(embedRes.headers.get('x-accel-limit-rate'), '262144');
      assert.equal(embedRes.headers.get('x-accel-expires'), '0');
      assert.equal(embedRes.headers.get('x-upstream-ignored'), null);
      await embedRes.text();
    });

    it('preserves X-Accel-* on upstream error responses from openai-completions', async () => {
      writeDefaultOpenAiConfig();
      mockJsonUpstream(
        { error: { message: 'rate limited', type: 'rate_limit_error' } },
        { 'X-Accel-Buffering': 'no', 'X-Accel-Limit-Rate': '65536', 'X-Upstream-Ignored': 'drop-me' },
        429,
      );

      const errRes = await handler.fetch(new Request('http://proxy/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': 'client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-test', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      }), makeEnv());
      assert.equal(errRes.status, 429);
      assert.equal(errRes.headers.get('x-accel-buffering'), 'no');
      assert.equal(errRes.headers.get('x-accel-limit-rate'), '65536');
      assert.equal(errRes.headers.get('x-upstream-ignored'), null);
      await errRes.text();
    });
  });
});
