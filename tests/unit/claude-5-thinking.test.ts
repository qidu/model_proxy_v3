import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { geminiToClaudeBody } from '../../src/converters/gemini-to-claude-request.js';
import { interactionsToClaudeBody } from '../../src/converters/interactions-to-claude.js';
import { responsesToClaudeBody } from '../../src/converters/responses-to-claude-request.js';
import { handleClaudeRequest } from '../../src/handlers/claude.js';
import { createLogger } from '../../src/utils/logger.js';

const TARGET = 'https://upstream.example/v1/messages';
const ENV = { LOG_LEVEL: 'error' } as any;
const LOGGER = createLogger({});
const realFetch = globalThis.fetch;

function claudeResponse(): Response {
  return new Response(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('Claude 5 adaptive thinking egress', () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  it('normalizes a native Messages request using the resolved target model', async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      upstreamBody = JSON.parse(await new Response(init?.body as BodyInit).text());
      return claudeResponse();
    }) as typeof fetch;

    const response = await handleClaudeRequest(new Request('http://proxy/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        model: 'client-alias', max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'enabled', budget_tokens: 3000 },
        output_config: { format: { type: 'json_schema', schema: { type: 'object' } } },
      }),
    }), TARGET, { 'x-api-key': 'upstream-key' }, 'req-claude-5', 'claude-opus-5-5', ENV, LOGGER);

    assert.equal(response.status, 200);
    assert.deepEqual(upstreamBody!.thinking, { type: 'adaptive' });
    assert.deepEqual(upstreamBody!.output_config, {
      effort: 'medium', format: { type: 'json_schema', schema: { type: 'object' } },
    });
    assert.equal(upstreamBody!.model, 'claude-opus-5-5');
  });

  it('replaces disabled thinking on a native target that requires thinking', async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      upstreamBody = JSON.parse(await new Response(init?.body as BodyInit).text());
      return claudeResponse();
    }) as typeof fetch;

    await handleClaudeRequest(new Request('http://proxy/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        model: 'claude-opus-5-5', max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'disabled' },
      }),
    }), TARGET, { 'x-api-key': 'upstream-key' }, 'req-claude-5-disabled', 'claude-opus-5-5', ENV, LOGGER);

    assert.deepEqual(upstreamBody!.thinking, { type: 'adaptive' });
    assert.equal('output_config' in upstreamBody!, false);
  });

  it('uses adaptive thinking and the native default effort for Responses reasoning summaries', () => {
    const body = responsesToClaudeBody({
      input: 'hi', reasoning: { summary: 'auto' },
    }, 'claude-opus-5-5');
    assert.deepEqual(body.thinking, { type: 'adaptive' });
    assert.equal('output_config' in body, false);
  });

  it('does not require a manual budget for Interactions on Claude 5', () => {
    const body = interactionsToClaudeBody({
      input: 'hi', generation_config: { max_output_tokens: 1024, thinking_summaries: 'auto' },
    }, 'claude-sonnet-5-5');
    assert.deepEqual(body.thinking, { type: 'adaptive' });
    assert.equal('output_config' in body, false);
  });

  it('translates a generateContent thinking budget to adaptive effort', async () => {
    const body = await geminiToClaudeBody({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 3000 } },
    }, 'claude-fable-5-2');
    assert.deepEqual(body.thinking, { type: 'adaptive' });
    assert.deepEqual(body.output_config, { effort: 'medium' });
  });
});
