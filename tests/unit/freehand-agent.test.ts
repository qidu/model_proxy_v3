import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFreehandSessionEngine, type FreehandSessionEngine } from '../../src/freehand-agent.js';
import type { SessionEngineEvent } from '../../src/agent-engine.js';
import {
  executeFreehandBash,
  truncateFreehandOutput,
  validateFreehandBashArguments,
} from '../../src/freehand-tools.js';

interface MockCall {
  id?: string;
  name?: string;
  arguments: string;
}

interface MockReply {
  text?: string;
  calls?: MockCall[];
  finishReason?: string;
  status?: number;
  body?: string;
  usage?: { input: number; output: number; cached?: number; written?: number };
}

interface CapturedRequest {
  path: string;
  headers: import('node:http').IncomingHttpHeaders;
  body: any;
}

const servers: Server[] = [];
let tempDir: string;
let workDir: string;
let sessionDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'freehand-engine-test-'));
  workDir = join(tempDir, 'work');
  sessionDir = join(tempDir, 'session');
  mkdirSync(workDir);
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
  }
  rmSync(tempDir, { recursive: true, force: true });
});

function ssePayload(reply: MockReply): string {
  const events: any[] = [];
  const text = reply.text ?? '';
  if (text) {
    const midpoint = Math.ceil(text.length / 2);
    events.push({ choices: [{ delta: { content: text.slice(0, midpoint) } }] });
    events.push({ choices: [{ delta: { content: text.slice(midpoint) } }] });
  }
  for (let index = 0; index < (reply.calls ?? []).length; index += 1) {
    const call = reply.calls![index];
    const midpoint = Math.ceil(call.arguments.length / 2);
    events.push({
      choices: [{
        delta: {
          tool_calls: [{
            index,
            id: call.id ?? `call_${index + 1}`,
            type: 'function',
            function: { name: call.name ?? 'bash', arguments: call.arguments.slice(0, midpoint) },
          }],
        },
      }],
    });
    events.push({
      choices: [{
        delta: { tool_calls: [{ index, function: { arguments: call.arguments.slice(midpoint) } }] },
      }],
    });
  }
  const finishReason = reply.finishReason ?? (reply.calls?.length ? 'tool_calls' : 'stop');
  events.push({ choices: [{ delta: {}, finish_reason: finishReason }] });
  const usage = reply.usage ?? { input: 10, output: 2, cached: 1, written: 0 };
  events.push({
    choices: [],
    usage: {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      prompt_tokens_details: { cached_tokens: usage.cached ?? 0, cache_write_tokens: usage.written ?? 0 },
    },
  });
  return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;
}

async function mockProxy(replies: MockReply[]): Promise<{
  baseUrl: string;
  requests: CapturedRequest[];
  replies: MockReply[];
}> {
  const requests: CapturedRequest[] = [];
  const pending = [...replies];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(raw) });
      const reply = pending.shift();
      if (!reply) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unexpected extra request' } }));
        return;
      }
      if (reply.status) {
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(reply.body ?? JSON.stringify({ error: { message: 'rejected edit' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(ssePayload(reply));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests, replies: pending };
}

async function engineFor(replies: MockReply[], options: { maxOutputChars?: number } = {}): Promise<{
  engine: FreehandSessionEngine;
  requests: CapturedRequest[];
  replies: MockReply[];
}> {
  const proxy = await mockProxy(replies);
  const engine = await createFreehandSessionEngine({
    model: 'sample-alias',
    baseUrl: proxy.baseUrl,
    sessionId: 'session-fixed-id',
    workDir,
    sessionDir,
    getApiKey: () => 'test-key',
    retryDelayMs: 1,
    maxOutputChars: options.maxOutputChars,
  });
  return { engine, ...proxy };
}

function bashCall(command: string, id?: string): MockCall {
  return { id, arguments: JSON.stringify({ command, description: 'Run the test command' }) };
}

function nodeCommand(source: string): string {
  return `node -e "${source}"`;
}

function editTranscriptCommand(action: string): string {
  return nodeCommand(
    "const fs=require('fs');const path=require('path');"
    + "const p=path.join(process.env.FREEHAND_SESSION,'transcript.json');"
    + `const t=JSON.parse(fs.readFileSync(p,'utf8'));${action}`,
  );
}

function transcript(engine: FreehandSessionEngine): any[] {
  return JSON.parse(readFileSync(engine.transcriptPath, 'utf8')).items;
}

describe('FreehandSessionEngine', () => {
  it('states the requested-scope boundary in the prompt and every turn status', async () => {
    const { engine, requests } = await engineFor([
      { calls: [bashCall(nodeCommand("process.stdout.write('reviewed')"))] },
      { text: 'done' },
    ]);

    engine.setBudget({ tokens: 50_000, turns: 40 });
    await engine.prompt('Review the README diff');

    const system = requests[0].body.messages[0];
    assert.equal(system.role, 'system');
    assert.match(system.content, /Treat the user's requested scope as a hard boundary/);
    assert.match(system.content, /For a request scoped to a file or diff, inspect only that file or diff/);
    assert.match(system.content, /stop and ask for permission first/);
    const statuses = transcript(engine).filter((item) => item.content?.startsWith('[harness] turn '));
    assert.equal(statuses.length, 2);
    for (const status of statuses) {
      assert.match(status.content, /budget 50000 tokens \/ 40 turns/);
      assert.match(status.content, /obey the original requested scope; do not expand the task$/);
    }
    const nextRequestStatus = requests[1].body.messages.find(
      (item: any) => item.content?.startsWith('[harness] turn '),
    );
    assert.match(nextRequestStatus.content, /budget 50000 tokens \/ 40 turns/);
  });

  it('runs tool calls sequentially and sends their results through loopback chat completions', async () => {
    const first = nodeCommand("require('fs').writeFileSync('first.txt','one')");
    const second = nodeCommand("process.stdout.write(require('fs').readFileSync('first.txt','utf8'))");
    const { engine, requests, replies } = await engineFor([
      { calls: [bashCall(first, 'first-call'), bashCall(second, 'second-call')] },
      { text: 'task complete' },
    ]);
    const events: SessionEngineEvent[] = [];
    engine.subscribe((event) => { events.push(event); });

    await engine.prompt('Do the task');

    assert.equal(replies.length, 0);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].path, '/v1/chat/completions');
    assert.equal(requests[0].headers.authorization, 'Bearer test-key');
    assert.equal(requests[0].headers['x-agent-session-id'], 'session-fixed-id');
    assert.equal(requests[1].headers['x-agent-session-id'], 'session-fixed-id');
    assert.deepEqual(requests[0].body.tools.map((tool: any) => tool.function.name), ['bash']);
    assert.equal(requests[0].body.parallel_tool_calls, false);
    assert.ok(existsSync(join(workDir, 'first.txt')));
    const toolMessages = requests[1].body.messages.filter((message: any) => message.role === 'tool');
    assert.deepEqual(toolMessages.map((message: any) => message.tool_call_id), ['first-call', 'second-call']);
    assert.match(toolMessages[0].content, /\[exit 0/);
    assert.match(toolMessages[1].content, /one/);
    assert.equal(events.filter((event) => event.type === 'tool_execution_start').length, 2);
    assert.equal(events.filter((event) => event.type === 'tool_execution_end').length, 2);
    assert.equal(events.filter((event) => event.type === 'turn_end').length, 2);
    assert.equal(events.filter((event) => event.type === 'text_delta')
      .map((event) => event.type === 'text_delta' ? event.delta : '').join(''), 'task complete');
    assert.equal(events.at(-1)?.type, 'agent_end');
    assert.equal(transcript(engine).filter((item) => item.role === 'tool').length, 2);
  });

  it('adopts a command transcript edit and preserves the current assistant/tool tail', async () => {
    const edit = editTranscriptCommand("t.items[0].content='edited task';fs.writeFileSync(p,JSON.stringify(t))");
    const { engine, requests } = await engineFor([
      { calls: [bashCall(edit)] },
      { text: 'done' },
    ]);

    await engine.prompt('original task');

    const secondMessages = requests[1].body.messages;
    assert.ok(secondMessages.some((message: any) => message.role === 'user' && message.content === 'edited task'));
    assert.ok(secondMessages.some((message: any) => message.role === 'assistant' && message.tool_calls));
    assert.ok(secondMessages.some((message: any) => message.role === 'tool'));
    assert.ok(secondMessages.some((message: any) => message.content?.includes('loaded your edited transcript')));
    assert.ok(!secondMessages.some((message: any) => message.content === 'original task'));
  });

  it('keeps the previous context when an edited transcript is malformed', async () => {
    const edit = nodeCommand(
      "require('fs').writeFileSync(require('path').join(process.env.FREEHAND_SESSION,'transcript.json'),'{bad')",
    );
    const { engine, requests } = await engineFor([{ calls: [bashCall(edit)] }, { text: 'done' }]);

    await engine.prompt('original task');

    const secondMessages = requests[1].body.messages;
    assert.ok(secondMessages.some((message: any) => message.content === 'original task'));
    assert.ok(secondMessages.some((message: any) => message.content?.includes('could not be loaded')));
  });

  it('restores the last accepted transcript when the API rejects an edit', async () => {
    const edit = editTranscriptCommand("t.items[0].content='edited task';fs.writeFileSync(p,JSON.stringify(t))");
    const { engine, requests } = await engineFor([
      { calls: [bashCall(edit)] },
      { status: 400 },
      { text: 'recovered' },
    ]);

    await engine.prompt('original task');

    assert.equal(requests.length, 3);
    const thirdMessages = requests[2].body.messages;
    assert.ok(thirdMessages.some((message: any) => message.content === 'original task'));
    assert.ok(!thirdMessages.some((message: any) => message.content === 'edited task'));
    assert.ok(thirdMessages.some((message: any) => message.content?.includes('last accepted transcript was restored')));
  });

  it('continues after a length-limited reply and retries empty replies', async () => {
    const limited = await engineFor([{ text: 'partial', finishReason: 'length' }, { text: 'finished' }]);
    await limited.engine.prompt('task');
    assert.equal(limited.requests.length, 2);
    assert.ok(limited.requests[1].body.messages.some((message: any) => message.content === 'partial'));

    rmSync(sessionDir, { recursive: true, force: true });
    const empty = await engineFor([{ text: '' }, { text: '' }, { text: 'answered' }]);
    const errors: string[] = [];
    empty.engine.subscribe((event) => {
      if (event.type === 'agent_end' && event.error) errors.push(event.error);
    });
    await empty.engine.prompt('task');
    assert.equal(empty.requests.length, 3);
    assert.deepEqual(errors, []);
  });

  it('retries a retryable HTTP failure before failing the task', async () => {
    const { engine, requests, replies } = await engineFor([
      { status: 500, body: JSON.stringify({ error: { message: 'temporary failure' } }) },
      { text: 'recovered' },
    ]);
    const errors: string[] = [];
    engine.subscribe((event) => {
      if (event.type === 'agent_end' && event.error) errors.push(event.error);
    });

    await engine.prompt('task');

    assert.equal(requests.length, 2);
    assert.equal(replies.length, 0);
    assert.deepEqual(errors, []);
  });

  it('stops cleanly when a budget subscriber aborts at turn end', async () => {
    const { engine, requests } = await engineFor([{ text: 'would otherwise continue' }]);
    const errors: string[] = [];
    engine.subscribe((event) => {
      if (event.type === 'turn_end') engine.abort();
      if (event.type === 'agent_end' && event.error) errors.push(event.error);
    });

    await engine.prompt('task');

    assert.equal(requests.length, 1);
    assert.deepEqual(errors, []);
  });

  it('injects steering at the next turn boundary', async () => {
    const { engine, requests } = await engineFor([
      { calls: [bashCall(nodeCommand("process.stdout.write('tool')"))] },
      { text: 'done' },
    ]);
    let turns = 0;
    engine.subscribe((event) => {
      if (event.type === 'turn_end' && ++turns === 1) engine.steer('steered input');
    });

    await engine.prompt('task');

    assert.equal(requests.length, 2);
    assert.ok(requests[1].body.messages.some((message: any) => message.content === 'steered input'));
  });

  it('waits for a no-tool reply before running a follow-up in the same session', async () => {
    const { engine, requests } = await engineFor([{ text: 'first answer' }, { text: 'follow-up answer' }]);
    let turns = 0;
    engine.subscribe((event) => {
      if (event.type === 'turn_end' && ++turns === 1) engine.followUp('next task');
    });

    await engine.prompt('first task');

    assert.equal(requests.length, 2);
    assert.ok(requests[1].body.messages.some((message: any) => message.content === 'first answer'));
    assert.ok(requests[1].body.messages.some((message: any) => message.content === 'next task'));
  });
});

describe('FreeHand bash tool', () => {
  function options(signal: AbortSignal = new AbortController().signal) {
    const outputDir = join(sessionDir, 'log', 'outputs');
    mkdirSync(outputDir, { recursive: true });
    return {
      workDir,
      sessionDir,
      outputPath: join(outputDir, 'output.txt'),
      signal,
      maxOutputChars: 50,
    };
  }

  it('validates required arguments and timeout bounds', () => {
    assert.throws(() => validateFreehandBashArguments({ command: 'true' }), /description/);
    assert.throws(
      () => validateFreehandBashArguments({ command: 'true', description: 'test', timeout_s: 0 }),
      /between 1 and 86400/,
    );
    assert.throws(() => validateFreehandBashArguments('true'), /JSON object/);
  });

  it('returns command failure output and exit status to the model', async () => {
    const result = await executeFreehandBash({
      command: nodeCommand("process.stderr.write('failure output');process.exit(7)"),
      description: 'Fail deliberately',
    }, options());
    assert.equal(result.exitCode, 7);
    assert.match(result.text, /failure output/);
    assert.match(result.text, /\[exit 7/);
  });

  it('honors the model-set timeout', async () => {
    const result = await executeFreehandBash({
      command: nodeCommand('setTimeout(()=>{},10000)'),
      description: 'Wait until the timeout',
      timeout_s: 1,
    }, options());
    assert.match(result.text, /\[killed after 1s timeout\]/);
  });

  it('truncates long output while retaining the full output path', async () => {
    const result = await executeFreehandBash({
      command: nodeCommand("process.stdout.write('abcdefghij'.repeat(20))"),
      description: 'Produce long output',
    }, options());
    assert.match(result.text, /chars truncated; full output:/);
    assert.ok(result.text.startsWith('abcdefghij'));
    assert.ok(result.text.includes('[exit 0'));
    assert.equal(truncateFreehandOutput('short', 50, 'unused'), 'short');
  });

  it('kills a running command when aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(executeFreehandBash({
      command: nodeCommand('setTimeout(()=>{},10000)'),
      description: 'Wait for cancellation',
      timeout_s: 10,
    }, options(controller.signal)), /aborted/);
    assert.ok(Date.now() - started < 5000);
  });
});
