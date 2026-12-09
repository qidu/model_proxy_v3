import { closeSync, openSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { findDangerousPattern, findPathEscapingRmMv } from './agent-tools.js';

const DEFAULT_TIMEOUT_S = 120;
const DEFAULT_MAX_OUTPUT_CHARS = 40_000;
const OUTPUT_READ_LIMIT = 4_000_000;

export const FREEHAND_BASH_TOOL = {
  type: 'function',
  function: {
    name: 'bash',
    description: 'Run a shell command in the working directory. Returns combined stdout+stderr and the exit code. '
      + 'The process group is killed after timeout_s seconds (default 120).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to execute' },
        timeout_s: { type: 'integer', description: 'Seconds before the command is killed (1-86400)' },
        description: { type: 'string', description: 'A clear, concise description of what this command does' },
      },
      required: ['command', 'description'],
      additionalProperties: false,
    },
  },
} as const;

export interface FreehandBashArguments {
  command: string;
  timeout_s?: number;
  description: string;
}

export interface FreehandBashOptions {
  workDir: string;
  sessionDir: string;
  outputPath: string;
  signal: AbortSignal;
  maxOutputChars?: number;
}

export interface FreehandBashResult {
  text: string;
  exitCode: number | null;
  outputPath: string;
  durationMs: number;
}

export function validateFreehandBashArguments(raw: unknown): FreehandBashArguments {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('arguments must be a JSON object; nothing was run');
  }
  const args = raw as Record<string, unknown>;
  if (typeof args.command !== 'string' || !args.command.trim()) {
    throw new Error('missing or invalid argument command; nothing was run');
  }
  if (typeof args.description !== 'string' || !args.description.trim()) {
    throw new Error('missing or invalid argument description; nothing was run');
  }
  if (args.timeout_s !== undefined
    && (typeof args.timeout_s !== 'number' || !Number.isInteger(args.timeout_s)
      || args.timeout_s < 1 || args.timeout_s > 86400)) {
    throw new Error('timeout_s must be an integer between 1 and 86400; nothing was run');
  }
  return {
    command: args.command as string,
    description: args.description as string,
    timeout_s: args.timeout_s as number | undefined,
  };
}

function killProcessGroup(child: ReturnType<typeof spawn>): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    // The process exited between the timeout/abort and this kill attempt.
  }
}

async function readOutput(path: string): Promise<string> {
  const info = await stat(path);
  if (info.size <= OUTPUT_READ_LIMIT) return readFile(path, 'utf8');
  const handle = await open(path, 'r');
  try {
    const size = OUTPUT_READ_LIMIT / 2;
    const first = Buffer.alloc(size);
    const last = Buffer.alloc(size);
    await handle.read(first, 0, size, 0);
    await handle.read(last, 0, size, info.size - size);
    return `${first.toString('utf8')}\n…[${info.size - OUTPUT_READ_LIMIT} bytes omitted here; full output: ${path}]…\n`
      + last.toString('utf8');
  } finally {
    await handle.close();
  }
}

export function truncateFreehandOutput(text: string, limit: number, outputPath: string): string {
  if (text.length <= limit) return text;
  const side = Math.floor(limit / 2);
  return `${text.slice(0, side)}\n…[${text.length - limit} chars truncated; full output: ${outputPath}]…\n`
    + text.slice(text.length - side);
}

export async function executeFreehandBash(
  rawArguments: unknown,
  options: FreehandBashOptions,
): Promise<FreehandBashResult> {
  const args = validateFreehandBashArguments(rawArguments);
  const blocked = findDangerousPattern(args.command);
  if (blocked) throw new Error(`command matches a denylisted pattern (${blocked})`);
  const pathEscape = findPathEscapingRmMv(args.command, options.workDir);
  if (pathEscape) throw new Error(pathEscape);
  if (options.signal.aborted) throw new Error('command aborted before it started');

  const timeout = args.timeout_s ?? DEFAULT_TIMEOUT_S;
  const shell = process.platform === 'win32'
    ? { command: 'cmd.exe', args: ['/c'] }
    : { command: 'bash', args: ['-lc'] };
  const outputFd = openSync(options.outputPath, 'w', 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(shell.command, [...shell.args, args.command], {
      cwd: options.workDir,
      env: { ...process.env, FREEHAND_SESSION: options.sessionDir },
      stdio: ['ignore', outputFd, outputFd],
      detached: process.platform !== 'win32',
    });
  } finally {
    closeSync(outputFd);
  }

  const startedAt = Date.now();
  let timedOut = false;
  const onAbort = () => killProcessGroup(child);
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(child);
  }, timeout * 1000);
  options.signal.addEventListener('abort', onAbort, { once: true });

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      let settled = false;
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
      child.once('close', (exitCode) => {
        if (settled) return;
        settled = true;
        resolve(exitCode);
      });
      if (options.signal.aborted) killProcessGroup(child);
    });
    if (options.signal.aborted) throw new Error('command aborted');
    const durationMs = Date.now() - startedAt;
    const raw = await readOutput(options.outputPath);
    const shown = truncateFreehandOutput(raw, options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS, options.outputPath);
    const suffix = timedOut
      ? `[killed after ${timeout}s timeout]`
      : `[exit ${code}, ${(durationMs / 1000).toFixed(1)}s]`;
    return {
      text: `${shown.trimEnd()}${shown.trim() ? '\n' : ''}${suffix}`,
      exitCode: code,
      outputPath: options.outputPath,
      durationMs,
    };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onAbort);
  }
}
