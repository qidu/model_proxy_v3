/**
 * Unit and SDK integration tests for the ACP v1 server (src/acp-server.ts),
 * tested directly against the official `@agentclientprotocol/sdk` client.
 *
 * Run with:
 *   npx tsx --test tests/unit/acp-server.test.ts
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import {
  createAcpAgentApp,
  mapToolKind,
  promptBlocksToText,
  startAcpServer,
  type AcpServerSource,
} from '../../src/acp-server.js';
import type { Env } from '../../src/types/shared.js';
import type { ProxyConfig } from '../../src/utils/config-loader.js';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'mpv3-acp-test-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function sampleConfig(): ProxyConfig {
  return {
    models: {
      default: {
        base_url: 'http://127.0.0.1:1',
        upstream_mode: 'anthropic-messages',
        api_key: 'test-key',
        sonnet: { target: 'claude-sonnet-5' },
        haiku: { target: 'claude-haiku-5' },
      },
    },
    composite: {
      smart: {
        sonnet: { share: 100, primary: true },
      },
    },
    schedule: {
      daily: {
        haiku: [{ from: 0, to: 24 }],
      },
    },
  };
}

function makeSource(port: number, overrides: Partial<AcpServerSource> = {}): AcpServerSource {
  return {
    env: { VERSION: '3.3.2-test' } as Env,
    loadConfig: async () => sampleConfig(),
    port,
    shutdown: () => {},
    probeSkillsCliFn: async () => false,
    ...overrides,
  };
}

async function withMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: any) => void,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const parsed = raw ? JSON.parse(raw) : undefined;
      handler(req, res, parsed);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await fn(address.port);
  } finally {
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => (error ? rejectClose(error) : resolveClose()));
      server.closeAllConnections();
    });
  }
}

function anthropicSse(events: Array<{ event: string; data: unknown }>): string {
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
}

function openaiSse(frames: unknown[]): string {
  return `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

describe('ACP helpers', () => {
  it('maps built-in tool names to ACP ToolKind values', () => {
    assert.equal(mapToolKind('read_file'), 'read');
    assert.equal(mapToolKind('write_file'), 'edit');
    assert.equal(mapToolKind('bash'), 'execute');
    assert.equal(mapToolKind('find_skill'), 'search');
    assert.equal(mapToolKind('add_skill'), 'fetch');
    assert.equal(mapToolKind('unknown_tool'), 'other');
  });

  it('converts text, resource_link, and text resource blocks to prompt text', () => {
    const text = promptBlocksToText([
      { type: 'text', text: 'Inspect this file.' },
      { type: 'resource_link', name: 'README', uri: 'file:///repo/README.md', description: 'docs' },
      { type: 'resource', resource: { uri: 'file:///repo/a.ts', text: 'export const x = 1;' } },
    ]);
    assert.match(text, /Inspect this file\./);
    assert.match(text, /\[Resource: README \(file:\/\/\/repo\/README\.md\) — docs\]/);
    assert.match(text, /\[Embedded resource: file:\/\/\/repo\/a\.ts\]\nexport const x = 1;/);
  });

  it('rejects unsupported image and binary resource blocks with invalidParams', () => {
    assert.throws(
      () => promptBlocksToText([{ type: 'image', mimeType: 'image/png', data: 'AAAA' }]),
      (err: unknown) => err instanceof acp.RequestError && err.code === -32602,
    );
    assert.throws(
      () => promptBlocksToText([{ type: 'resource', resource: { uri: 'file:///a.bin', blob: 'AAAA' } }]),
      (err: unknown) => err instanceof acp.RequestError && err.code === -32602,
    );
  });
});

// ---------------------------------------------------------------------------
// Protocol handshake, options, and validation
// ---------------------------------------------------------------------------

describe('ACP server handshake and session management', () => {
  it('completes initialize and previews ordered model/engine options via session/options', async () => {
    const { app, disposeAllSessions } = createAcpAgentApp(makeSource(1, { defaultModel: 'sonnet' }));
    try {
      await acp.client({ name: 'test-client' }).connectWith(app, async (agent) => {
        const init = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientInfo: { name: 'test-client', version: '0.1.0' },
        });
        assert.equal(init.protocolVersion, acp.PROTOCOL_VERSION);
        assert.equal(init.agentInfo?.name, 'model-proxy-v3');
        assert.equal(init.agentInfo?.version, '3.3.2-test');
        assert.equal(init.agentCapabilities?.loadSession, false);
        assert.equal(init.agentCapabilities?.promptCapabilities?.embeddedContext, true);
        assert.deepEqual(init.agentCapabilities?.sessionCapabilities?.list, {});
        assert.deepEqual(init.agentCapabilities?.sessionCapabilities?.close, {});
        assert.deepEqual(init.agentCapabilities?.sessionCapabilities?.options, {});

        const preview = await agent.request(acp.methods.agent.session.options, { cwd: workDir });
        assert.ok(preview.configOptions && preview.configOptions.length === 3);

        const modelOpt = preview.configOptions.find((o) => o.id === 'model');
        assert.ok(modelOpt && modelOpt.type === 'select');
        assert.equal(modelOpt.currentValue, 'sonnet');
        // buildModelPickerItems order: composite -> schedule -> target models
        assert.deepEqual(
          (modelOpt.options as acp.SessionConfigSelectOption[]).map((o) => o.value),
          ['smart', 'daily', 'sonnet', 'haiku'],
        );

        const engineOpt = preview.configOptions.find((o) => o.id === 'engine');
        assert.ok(engineOpt && engineOpt.type === 'select');
        assert.equal(engineOpt.currentValue, 'pi');
        assert.deepEqual(
          (engineOpt.options as acp.SessionConfigSelectOption[]).map((o) => o.value),
          ['pi', 'freehand'],
        );

        const endpointOpt = preview.configOptions.find((o) => o.id === 'endpoint');
        assert.ok(endpointOpt && endpointOpt.type === 'select');
        assert.equal(endpointOpt.currentValue, 'anthropic-messages');
        assert.deepEqual(
          (endpointOpt.options as acp.SessionConfigSelectOption[]).map((o) => o.value),
          ['anthropic-messages', 'openai-completions', 'openai-responses', 'open-responses', 'google-generative-ai'],
        );
      });
    } finally {
      disposeAllSessions();
    }
  });

  it('validates cwd and duplicate configId, ignores unknown config options, and supports list/close', async () => {
    const { app, disposeAllSessions } = createAcpAgentApp(makeSource(1));
    try {
      await acp.client({ name: 'test-client' }).connectWith(app, async (agent) => {
        await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION });

        // Relative cwd must fail with invalidParams (-32602).
        await assert.rejects(
          () => agent.request(acp.methods.agent.session.new, { cwd: 'relative/path', mcpServers: [] }),
          (err: unknown) => err instanceof acp.RequestError && err.code === -32602,
        );

        // Duplicate configId must fail with invalidParams (-32602).
        await assert.rejects(
          () =>
            agent.request(acp.methods.agent.session.new, {
              cwd: workDir,
              mcpServers: [],
              configOptions: [
                { configId: 'model', value: 'sonnet' },
                { configId: 'model', value: 'haiku' },
              ],
            }),
          (err: unknown) => err instanceof acp.RequestError && err.code === -32602,
        );

        // Valid option applies; unknown/unavailable options are ignored per ACP v1 spec.
        const created = await agent.request(acp.methods.agent.session.new, {
          cwd: workDir,
          mcpServers: [],
          configOptions: [
            { configId: 'model', value: 'haiku' },
            { configId: 'unknown_opt', value: 'x' },
            { configId: 'engine', value: 'nonexistent-engine' },
          ],
        });
        assert.ok(created.sessionId);
        assert.equal(
          created.configOptions?.find((o) => o.id === 'model')?.currentValue,
          'haiku',
        );
        assert.equal(
          created.configOptions?.find((o) => o.id === 'engine')?.currentValue,
          'pi',
        );

        // session/list returns the active session and respects cwd filter.
        const listed = await agent.request(acp.methods.agent.session.list, {});
        assert.equal(listed.sessions.length, 1);
        assert.equal(listed.sessions[0].sessionId, created.sessionId);
        assert.equal(listed.sessions[0].cwd, workDir);

        const filteredOut = await agent.request(acp.methods.agent.session.list, { cwd: '/does/not/match' });
        assert.deepEqual(filteredOut.sessions, []);

        // session/close removes the session; subsequent prompt throws -32002 (sessionNotFound).
        await agent.request(acp.methods.agent.session.close, { sessionId: created.sessionId });
        const afterClose = await agent.request(acp.methods.agent.session.list, {});
        assert.deepEqual(afterClose.sessions, []);

        await assert.rejects(
          () =>
            agent.request(acp.methods.agent.session.prompt, {
              sessionId: created.sessionId,
              prompt: [{ type: 'text', text: 'hello' }],
            }),
          (err: unknown) => err instanceof acp.RequestError && err.code === -32002,
        );
      });
    } finally {
      disposeAllSessions();
    }
  });
});

// ---------------------------------------------------------------------------
// End-to-end Pi & FreeHand prompt execution with mock loopback upstream
// ---------------------------------------------------------------------------

describe('ACP server prompt execution', () => {
  it('streams Pi thinking, tool_call/tool_call_update, and agent_message_chunk over loopback', { timeout: 5000 }, async () => {
    const requests: Array<{ path: string; headers: IncomingMessage['headers']; body: any }> = [];

    await withMockServer(
      (req, res, body) => {
        requests.push({ path: req.url ?? '', headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });

        if (requests.length === 1) {
          res.end(
            anthropicSse([
              {
                event: 'message_start',
                data: {
                  type: 'message_start',
                  message: {
                    id: 'msg_1',
                    type: 'message',
                    role: 'assistant',
                    model: 'sonnet',
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 10, output_tokens: 1 },
                  },
                },
              },
              {
                event: 'content_block_start',
                data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
              },
              {
                event: 'content_block_delta',
                data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Planning file write.' } },
              },
              { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
              {
                event: 'content_block_start',
                data: {
                  type: 'content_block_start',
                  index: 1,
                  content_block: { type: 'tool_use', id: 'toolu_write_1', name: 'write_file', input: {} },
                },
              },
              {
                event: 'content_block_delta',
                data: {
                  type: 'content_block_delta',
                  index: 1,
                  delta: {
                    type: 'input_json_delta',
                    partial_json: JSON.stringify({ path: 'hello.txt', content: 'from acp' }),
                  },
                },
              },
              { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
              {
                event: 'message_delta',
                data: { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } },
              },
              { event: 'message_stop', data: { type: 'message_stop' } },
            ]),
          );
          return;
        }

        res.end(
          anthropicSse([
            {
              event: 'message_start',
              data: {
                type: 'message_start',
                message: {
                  id: 'msg_2',
                  type: 'message',
                  role: 'assistant',
                  model: 'sonnet',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 20, output_tokens: 1 },
                },
              },
            },
            {
              event: 'content_block_start',
              data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            },
            {
              event: 'content_block_delta',
              data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Created ' } },
            },
            {
              event: 'content_block_delta',
              data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello.txt.' } },
            },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            {
              event: 'message_delta',
              data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
            },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]),
        );
      },
      async (port) => {
        const { app, disposeAllSessions } = createAcpAgentApp(makeSource(port, { defaultModel: 'sonnet' }));
        try {
          await acp.client({ name: 'test-client' }).connectWith(app, async (agent) => {
            await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION });
            await agent.buildSession(workDir).withSession(async (session) => {
              const updates: acp.SessionUpdate[] = [];
              const promptPromise = session.prompt('Write hello.txt');

              for (;;) {
                const msg = await session.nextUpdate();
                if (msg.kind === 'stop') {
                  assert.equal(msg.stopReason, 'end_turn');
                  break;
                }
                updates.push(msg.update);
              }
              const response = await promptPromise;
              assert.equal(response.stopReason, 'end_turn');

              // Real file was created in workDir by Pi's write_file tool.
              assert.equal(readFileSync(join(workDir, 'hello.txt'), 'utf8'), 'from acp');

              // Session ID propagates as x-agent-session-id to the loopback proxy.
              assert.equal(requests.length, 2);
              assert.equal(requests[0].headers['x-agent-session-id'], session.sessionId);
              assert.equal(requests[0].body.model, 'sonnet');

              // Verify ACP updates: thought -> tool_call -> tool_call_update -> text chunks.
              const thoughts = updates
                .filter((u): u is Extract<acp.SessionUpdate, { sessionUpdate: 'agent_thought_chunk' }> => u.sessionUpdate === 'agent_thought_chunk')
                .map((u) => (u.content.type === 'text' ? u.content.text : ''))
                .join('');
              assert.equal(thoughts, 'Planning file write.');

              const toolStart = updates.find(
                (u): u is Extract<acp.SessionUpdate, { sessionUpdate: 'tool_call' }> => u.sessionUpdate === 'tool_call',
              );
              assert.ok(toolStart);
              assert.equal(toolStart.toolCallId, 'toolu_write_1');
              assert.equal(toolStart.name, 'write_file');
              assert.equal(toolStart.kind, 'edit');
              assert.equal(toolStart.status, 'in_progress');
              assert.match(toolStart.title, /write_file: hello\.txt/);

              const toolEnd = updates.find(
                (u): u is Extract<acp.SessionUpdate, { sessionUpdate: 'tool_call_update' }> => u.sessionUpdate === 'tool_call_update',
              );
              assert.ok(toolEnd);
              assert.equal(toolEnd.toolCallId, 'toolu_write_1');
              assert.equal(toolEnd.status, 'completed');

              const text = updates
                .filter((u): u is Extract<acp.SessionUpdate, { sessionUpdate: 'agent_message_chunk' }> => u.sessionUpdate === 'agent_message_chunk')
                .map((u) => (u.content.type === 'text' ? u.content.text : ''))
                .join('');
              assert.equal(text, 'Created hello.txt.');
            });
          });
        } finally {
          disposeAllSessions();
        }
      },
    );
  });

  it('switches engine to FreeHand via session/set_config_option and streams bash tool updates', { timeout: 5000 }, async () => {
    const requests: Array<{ path: string; body: any }> = [];

    await withMockServer(
      (req, res, body) => {
        requests.push({ path: req.url ?? '', body });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });

        if (requests.length === 1) {
          res.end(
            openaiSse([
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_fh_1',
                          type: 'function',
                          function: {
                            name: 'bash',
                            arguments: JSON.stringify({
                              command: `node -e "process.stdout.write('acp freehand ok')"`,
                              description: 'echo marker',
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              },
              { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
              { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
            ]),
          );
          return;
        }

        res.end(
          openaiSse([
            { choices: [{ delta: { content: 'FreeHand ' } }] },
            { choices: [{ delta: { content: 'done.' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
            { choices: [], usage: { prompt_tokens: 15, completion_tokens: 4 } },
          ]),
        );
      },
      async (port) => {
        const { app, disposeAllSessions } = createAcpAgentApp(makeSource(port));
        try {
          await acp.client({ name: 'test-client' }).connectWith(app, async (agent) => {
            await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION });
            await agent.buildSession(workDir).withSession(async (session) => {
              // Invalid model rejected with -32602.
              await assert.rejects(
                () =>
                  agent.request(acp.methods.agent.session.setConfigOption, {
                    sessionId: session.sessionId,
                    configId: 'model',
                    value: 'does-not-exist',
                  }),
                (err: unknown) => err instanceof acp.RequestError && err.code === -32602,
              );

              // Switch engine to FreeHand and model to haiku.
              await agent.request(acp.methods.agent.session.setConfigOption, {
                sessionId: session.sessionId,
                configId: 'model',
                value: 'haiku',
              });
              const updated = await agent.request(acp.methods.agent.session.setConfigOption, {
                sessionId: session.sessionId,
                configId: 'engine',
                value: 'freehand',
              });
              assert.equal(updated.configOptions.find((o) => o.id === 'engine')?.currentValue, 'freehand');
              assert.equal(updated.configOptions.find((o) => o.id === 'model')?.currentValue, 'haiku');

              const updates: acp.SessionUpdate[] = [];
              const promptPromise = session.prompt('Run bash marker');
              for (;;) {
                const msg = await session.nextUpdate();
                if (msg.kind === 'stop') {
                  assert.equal(msg.stopReason, 'end_turn');
                  break;
                }
                updates.push(msg.update);
              }
              await promptPromise;

              assert.equal(requests.length, 2);
              assert.equal(new URL(requests[0].path, 'http://loopback').pathname, '/v1/chat/completions');
              assert.equal(requests[0].body.model, 'haiku');

              const toolStart = updates.find(
                (u): u is Extract<acp.SessionUpdate, { sessionUpdate: 'tool_call' }> => u.sessionUpdate === 'tool_call',
              );
              assert.ok(toolStart);
              assert.equal(toolStart.toolCallId, 'call_fh_1');
              assert.equal(toolStart.kind, 'execute');
              assert.equal(toolStart.title, 'bash: echo marker');

              const toolEnd = updates.find(
                (u): u is Extract<acp.SessionUpdate, { sessionUpdate: 'tool_call_update' }> => u.sessionUpdate === 'tool_call_update',
              );
              assert.ok(toolEnd);
              assert.equal(toolEnd.toolCallId, 'call_fh_1');
              assert.equal(toolEnd.status, 'completed');
              const outputText =
                toolEnd.content?.[0]?.type === 'content' && toolEnd.content[0].content.type === 'text'
                  ? toolEnd.content[0].content.text
                  : '';
              assert.match(outputText, /acp freehand ok/);

              const reply = updates
                .filter((u): u is Extract<acp.SessionUpdate, { sessionUpdate: 'agent_message_chunk' }> => u.sessionUpdate === 'agent_message_chunk')
                .map((u) => (u.content.type === 'text' ? u.content.text : ''))
                .join('');
              assert.equal(reply, 'FreeHand done.');
            });
          });
        } finally {
          disposeAllSessions();
        }
      },
    );
  });

  it('cancels an in-flight prompt turn on session/cancel and returns stopReason "cancelled"', { timeout: 5000 }, async () => {
    let upstreamStartedResolve: (() => void) | undefined;
    const upstreamStarted = new Promise<void>((resolve) => {
      upstreamStartedResolve = resolve;
    });

    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          anthropicSse([
            {
              event: 'message_start',
              data: {
                type: 'message_start',
                message: {
                  id: 'msg_cancel',
                  type: 'message',
                  role: 'assistant',
                  model: 'sonnet',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 5, output_tokens: 1 },
                },
              },
            },
          ]),
        );
        upstreamStartedResolve?.();
        // Keep stream open until client aborts.
      },
      async (port) => {
        const { app, disposeAllSessions } = createAcpAgentApp(makeSource(port, { defaultModel: 'sonnet' }));
        try {
          await acp.client({ name: 'test-client' }).connectWith(app, async (agent) => {
            await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION });
            const created = await agent.request(acp.methods.agent.session.new, {
              cwd: workDir,
              mcpServers: [],
            });

            const promptPromise = agent.request(acp.methods.agent.session.prompt, {
              sessionId: created.sessionId,
              prompt: [{ type: 'text', text: 'Long running task' }],
            });

            await upstreamStarted;
            await agent.notify(acp.methods.agent.session.cancel, { sessionId: created.sessionId });

            const response = await promptPromise;
            assert.equal(response.stopReason, 'cancelled');
          });
        } finally {
          disposeAllSessions();
        }
      },
    );
  });

  it('speaks NDJSON over startAcpServer stdio streams and calls shutdown on EOF', { timeout: 5000 }, async () => {
    await withMockServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          anthropicSse([
            {
              event: 'message_start',
              data: {
                type: 'message_start',
                message: {
                  id: 'msg_ndjson',
                  type: 'message',
                  role: 'assistant',
                  model: 'smart',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 5, output_tokens: 2 },
                },
              },
            },
            {
              event: 'content_block_start',
              data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            },
            {
              event: 'content_block_delta',
              data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello over ndjson' } },
            },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            {
              event: 'message_delta',
              data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
            },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]),
        );
      },
      async (port) => {
        const clientToServer = new PassThrough();
        const serverToClient = new PassThrough();
        let shutdownCalls = 0;
        let resolveShutdown!: () => void;
        const shutdownPromise = new Promise<void>((resolve) => {
          resolveShutdown = resolve;
        });

        const stopAcp = startAcpServer(
          makeSource(port, {
            shutdown: () => {
              shutdownCalls += 1;
              resolveShutdown();
            },
          }),
          { input: clientToServer, output: serverToClient },
        );

        const clientStream = acp.ndJsonStream(
          Writable.toWeb(clientToServer) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(serverToClient) as unknown as ReadableStream<Uint8Array>,
        );

        try {
          await acp.client({ name: 'ndjson-client' }).connectWith(clientStream, async (agent) => {
            const init = await agent.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
            });
            assert.equal(init.agentInfo?.name, 'model-proxy-v3');

            await agent.buildSession(workDir).withSession(async (session) => {
              const promptPromise = session.prompt('Say hello');
              const text = await session.readText();
              const response = await promptPromise;
              assert.equal(text, 'hello over ndjson');
              assert.equal(response.stopReason, 'end_turn');
            });
          });

          // Ending the client input stream (stdin EOF) must trigger shutdown().
          clientToServer.end();
          await shutdownPromise;
          assert.equal(shutdownCalls, 1);
        } finally {
          stopAcp();
        }
      },
    );
  });

  it('spawns src/server.ts --acp over real stdio and routes a prompt through the loopback proxy', { timeout: 10000 }, async () => {
    const upstreamRequests: Array<{ url: string; body: any }> = [];

    await withMockServer(
      (req, res, body) => {
        upstreamRequests.push({ url: req.url ?? '', body });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          anthropicSse([
            {
              event: 'message_start',
              data: {
                type: 'message_start',
                message: {
                  id: 'msg_stdio',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-5',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 6, output_tokens: 2 },
                },
              },
            },
            {
              event: 'content_block_start',
              data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            },
            {
              event: 'content_block_delta',
              data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'stdio proxy ok' } },
            },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            {
              event: 'message_delta',
              data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
            },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]),
        );
      },
      async (upstreamPort) => {
        // Reserve an ephemeral port for the spawned proxy HTTP server.
        const proxyPort = await new Promise<number>((resolvePort, rejectPort) => {
          const probe = createServer();
          probe.on('error', rejectPort);
          probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address();
            const port = addr && typeof addr === 'object' ? addr.port : 0;
            probe.close((err) => (err ? rejectPort(err) : resolvePort(port)));
          });
        });

        const configPath = join(workDir, 'proxy_config.toml');
        writeFileSync(
          configPath,
          [
            '[models.default]',
            'upstream_mode = "anthropic-messages"',
            `base_url = "http://127.0.0.1:${upstreamPort}"`,
            'api_key = "test-upstream-key"',
            'sonnet = { target = "claude-sonnet-5" }',
            '',
          ].join('\n'),
        );

        const mockBin = join(workDir, 'mock-bin');
        writeFileSync(join(workDir, '.keep'), '');
        const { mkdirSync } = await import('node:fs');
        mkdirSync(mockBin, { recursive: true });
        const npxPath = join(mockBin, process.platform === 'win32' ? 'npx.cmd' : 'npx');
        writeFileSync(npxPath, process.platform === 'win32' ? '@echo off\r\nexit /b 1\r\n' : '#!/bin/sh\nexit 1\n');
        chmodSync(npxPath, 0o755);

        const child = spawn(
          process.execPath,
          ['--import', 'tsx', 'src/server.ts', '--acp', '--model', 'sonnet'],
          {
            cwd: process.cwd(),
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
              ...process.env,
              PORT: String(proxyPort),
              PROXY_CONFIG_PATH: configPath,
              PATH: `${mockBin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
            },
          },
        );

        let stderrText = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          stderrText += chunk;
        });

        const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
          child.once('exit', (code, signal) => resolveExit({ code, signal }));
        });

        const stream = acp.ndJsonStream(
          Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
        );

        try {
          await acp.client({ name: 'subprocess-test-client' }).connectWith(stream, async (agent) => {
            const init = await agent.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
            });
            assert.equal(init.agentInfo?.name, 'model-proxy-v3');

            await agent.buildSession(workDir).withSession(async (session) => {
              const promptPromise = session.prompt('Ping through proxy');
              const text = await session.readText();
              const response = await promptPromise;
              assert.equal(text, 'stdio proxy ok');
              assert.equal(response.stopReason, 'end_turn');
            });
          });

          // Verify the request actually traversed model_proxy_v3 and translated alias -> target model.
          assert.equal(upstreamRequests.length, 1, `unexpected upstream count; stderr:\n${stderrText}`);
          assert.match(upstreamRequests[0].url, /\/v1\/messages/);
          assert.equal(upstreamRequests[0].body.model, 'claude-sonnet-5');
          assert.match(stderrText, /\[INFO\] Starting ACP server over stdio \(engine: pi, default model: sonnet\)/);

          // Closing stdin triggers graceful shutdown and exit 0.
          child.stdin.end();
          const exit = await exitPromise;
          assert.equal(exit.code, 0, `expected exit 0; stderr:\n${stderrText}`);
        } finally {
          if (child.exitCode === null && !child.killed) {
            child.kill();
          }
        }
      },
    );
  });

  it('honors configured --endpoint and runtime session/set_config_option endpoint switching', async () => {
    const seenPaths: string[] = [];
    await withMockServer(
      (req, res) => {
        seenPaths.push(req.url ?? '');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if ((req.url ?? '').includes('/v1/chat/completions')) {
          res.end(
            openaiSse([
              { id: 'c1', object: 'chat.completion.chunk', model: 'sonnet', choices: [{ index: 0, delta: { role: 'assistant', content: 'via completions' }, finish_reason: null }] },
              { id: 'c1', object: 'chat.completion.chunk', model: 'sonnet', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
            ]),
          );
          return;
        }
        if ((req.url ?? '').includes('/v1/responses')) {
          res.end(
            [
              `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', object: 'response', status: 'in_progress', model: 'sonnet', output: [] } })}\n\n`,
              `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
              `event: response.content_part.added\ndata: ${JSON.stringify({ type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })}\n\n`,
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'via responses' })}\n\n`,
              `event: response.output_text.done\ndata: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text: 'via responses' })}\n\n`,
              `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'via responses', annotations: [] }] } })}\n\n`,
              `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', object: 'response', status: 'completed', model: 'sonnet', output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'via responses', annotations: [] }] }], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } })}\n\n`,
            ].join(''),
          );
          return;
        }
        res.end();
      },
      async (port) => {
        const { app, disposeAllSessions } = createAcpAgentApp(
          makeSource(port, { defaultModel: 'sonnet', endpoint: 'openai-completions' }),
        );
        try {
          await acp.client({ name: 'endpoint-test-client' }).connectWith(app, async (agent) => {
            await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION });

            const preview = await agent.request(acp.methods.agent.session.options, { cwd: workDir });
            assert.equal(preview.configOptions?.find((o) => o.id === 'endpoint')?.currentValue, 'openai-completions');

            await agent.buildSession(workDir).withSession(async (session) => {
              const p1 = session.prompt('first');
              const t1 = await session.readText();
              assert.equal((await p1).stopReason, 'end_turn');
              assert.equal(t1, 'via completions');

              // Switch endpoint schema at runtime using short alias 'responses'
              const updated = await agent.request(acp.methods.agent.session.setConfigOption, {
                sessionId: session.sessionId,
                configId: 'endpoint',
                value: 'responses',
              });
              assert.equal(updated.configOptions.find((o) => o.id === 'endpoint')?.currentValue, 'openai-responses');

              const p2 = session.prompt('second');
              const t2 = await session.readText();
              assert.equal((await p2).stopReason, 'end_turn');
              assert.equal(t2, 'via responses');

              // Switching engine to freehand locks endpoint to openai-completions and rejects others
              const toFreehand = await agent.request(acp.methods.agent.session.setConfigOption, {
                sessionId: session.sessionId,
                configId: 'engine',
                value: 'freehand',
              });
              assert.equal(toFreehand.configOptions.find((o) => o.id === 'endpoint')?.currentValue, 'openai-completions');
              await assert.rejects(
                () =>
                  agent.request(acp.methods.agent.session.setConfigOption, {
                    sessionId: session.sessionId,
                    configId: 'endpoint',
                    value: 'responses',
                  }),
                (err: unknown) => err instanceof acp.RequestError && err.code === -32602,
              );
            });
          });
        } finally {
          disposeAllSessions();
        }
      },
    );

    assert.deepEqual(seenPaths, ['/v1/chat/completions', '/v1/responses']);
  });
});
