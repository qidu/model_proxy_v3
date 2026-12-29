/**
 * Manual/live ACP v1 integration runner: spawns `dist/server.js --acp` over
 * stdio, connects an official `@agentclientprotocol/sdk` client, runs a prompt
 * task against the configured `proxy_config.toml`, streams ACP updates, and
 * closes cleanly on stdin EOF.
 *
 * Usage:
 *   npm run build
 *   npx tsx tests/integration/run-acp-task.ts [model] [engine] [workDir] [prompt]
 *
 * Examples:
 *   npx tsx tests/integration/run-acp-task.ts qn-ds-v41-new pi . "Summarize recent git changes."
 *   npx tsx tests/integration/run-acp-task.ts qn-ds-v41-new freehand . "Describe test changes."
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.on('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function main(): Promise<void> {
  const model = process.argv[2] || 'qn-ds-v41-new';
  const engine = process.argv[3] || 'pi';
  const taskDir = resolve(process.argv[4] || process.cwd());
  const task =
    process.argv[5] ||
    'Describe the current uncommitted test changes in this repository. Use bash (e.g. git status, git diff tests/, or inspect new test files) to inspect them, do not modify any files, and summarize concisely.';

  const port = await getFreePort();
  console.error(`[client] taskDir=${taskDir} proxyPort=${port} model=${model} engine=${engine}`);

  const child = spawn(process.execPath, ['dist/server.js', '--acp', '--model', model, '--agent-engine', engine], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      PROXY_CONFIG_PATH: process.env.PROXY_CONFIG_PATH || join(process.cwd(), 'proxy_config.toml'),
    },
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    process.stderr.write(`[server stderr] ${chunk}`);
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
  );

  try {
    await acp.client({ name: 'live-task-verifier' }).connectWith(stream, async (agent) => {
      const init = await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: 'live-task-verifier', version: '0.1.0' },
      });
      console.log('[ACP initialize]', JSON.stringify(init.agentInfo), 'protocolVersion=', init.protocolVersion);

      const preview = await agent.request(acp.methods.agent.session.options, { cwd: taskDir });
      const modelOpt = preview.configOptions?.find((o) => o.id === 'model');
      const engineOpt = preview.configOptions?.find((o) => o.id === 'engine');
      console.log('[ACP session/options]', `defaultModel=${modelOpt?.currentValue}`, `defaultEngine=${engineOpt?.currentValue}`);

      await agent.buildSession(taskDir).withSession(async (session) => {
        console.log('[ACP session/new]', `sessionId=${session.sessionId}`);
        console.log('[ACP session/prompt] sending task...');
        const promptDone = session.prompt(task);

        let textOut = '';
        let thoughtChars = 0;
        let toolEvents = 0;

        for (;;) {
          const msg = await session.nextUpdate();
          if (msg.kind === 'stop') {
            console.log(`\n[ACP stop] stopReason=${msg.stopReason}`);
            break;
          }
          const u = msg.update;
          if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
            textOut += u.content.text;
            process.stdout.write(u.content.text);
          } else if (u.sessionUpdate === 'agent_thought_chunk' && u.content.type === 'text') {
            thoughtChars += u.content.text.length;
          } else if (u.sessionUpdate === 'tool_call') {
            toolEvents += 1;
            console.log(`\n[ACP tool_call(${u.toolCallId}): ${u.name} [${u.kind}] ${u.title}]`);
          } else if (u.sessionUpdate === 'tool_call_update') {
            toolEvents += 1;
            const previewText =
              u.content?.[0]?.type === 'content' && u.content[0].content.type === 'text'
                ? u.content[0].content.text.trim().replace(/\s+/g, ' ').slice(0, 120)
                : '';
            console.log(`[ACP tool_call_update(${u.toolCallId}): status=${u.status}${previewText ? ` output="${previewText}"` : ''}]`);
          }
        }

        await promptDone;
        console.log(`[summary] textChars=${textOut.length} thoughtChars=${thoughtChars} toolEvents=${toolEvents}`);

        await agent.request(acp.methods.agent.session.close, { sessionId: session.sessionId });
        console.log('[ACP session/close] ok');
      });
    });

    child.stdin.end();
    const exit = await exitPromise;
    console.log(`[server exit] code=${exit.code} signal=${exit.signal}`);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

main().catch((err) => {
  console.error('[client fatal]', err);
  process.exit(1);
});
