import type { SessionEngineUsage } from './agent-engine.js';
import { FREEHAND_BASH_TOOL } from './freehand-tools.js';

export interface FreehandToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type FreehandTranscriptMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: FreehandToolCall[] }
  | { role: 'tool'; content: string; tool_call_id: string };

export interface FreehandChatOptions {
  baseUrl: string;
  model: string;
  sessionId: string;
  systemPrompt: string;
  messages: FreehandTranscriptMessage[];
  getApiKey: () => string | undefined;
  signal: AbortSignal;
  onText: (delta: string) => Promise<void>;
}

export interface FreehandChatResult {
  message: Extract<FreehandTranscriptMessage, { role: 'assistant' }>;
  finishReason: string | null;
  usage: SessionEngineUsage;
}

export class FreehandChatError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'FreehandChatError';
  }
}

export function emptyUsage(): SessionEngineUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function normalizeUsage(raw: any): SessionEngineUsage {
  const details = raw?.prompt_tokens_details ?? {};
  return {
    input: Number(raw?.prompt_tokens ?? 0),
    output: Number(raw?.completion_tokens ?? 0),
    cacheRead: Number(details.cached_tokens ?? raw?.prompt_cache_hit_tokens ?? 0),
    cacheWrite: Number(details.cache_write_tokens ?? 0),
  };
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function errorMessage(status: number | undefined, body: string): string {
  let detail = body.trim();
  try {
    const parsed = JSON.parse(body);
    detail = parsed.error?.message ?? parsed.message ?? detail;
  } catch {
    // The response text is already the most useful detail.
  }
  return `${status ? `HTTP ${status}` : 'The model stream failed'}${detail ? `: ${detail.slice(0, 1500)}` : ''}`;
}

async function readResponseError(response: Response): Promise<FreehandChatError> {
  const body = await response.text();
  return new FreehandChatError(
    errorMessage(response.status, body),
    response.status,
    body,
    retryAfterMs(response.headers),
  );
}

function normalizeToolCalls(raw: any[] | undefined): FreehandToolCall[] | undefined {
  if (!raw?.length) return undefined;
  return raw.map((call, index) => ({
    id: String(call.id ?? `call_${index}`),
    type: 'function' as const,
    function: {
      name: String(call.function?.name ?? ''),
      arguments: String(call.function?.arguments ?? '{}'),
    },
  }));
}

function resultFromJson(data: any): FreehandChatResult {
  if (data?.error) {
    const body = JSON.stringify(data);
    throw new FreehandChatError(errorMessage(undefined, body), 200, body);
  }
  const choice = data?.choices?.[0];
  if (!choice?.message) {
    throw new FreehandChatError('The chat completion response did not contain a message.', 200, JSON.stringify(data));
  }
  const message = choice.message;
  return {
    message: {
      role: 'assistant',
      content: typeof message.content === 'string' ? message.content : '',
      tool_calls: normalizeToolCalls(message.tool_calls),
    },
    finishReason: choice.finish_reason ?? null,
    usage: normalizeUsage(data.usage),
  };
}

async function consumeSse(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => Promise<boolean>,
): Promise<boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let stopped = false;

  const dispatch = async (): Promise<void> => {
    if (dataLines.length === 0) return;
    const data = dataLines.join('\n');
    dataLines = [];
    stopped = await onData(data);
  };
  const line = async (raw: string): Promise<void> => {
    const current = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (current === '') {
      await dispatch();
    } else if (current.startsWith('data:')) {
      const value = current.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  };

  try {
    while (!stopped) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        await line(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (stopped) break;
      }
    }
    if (!stopped) {
      buffer += decoder.decode();
      if (buffer) await line(buffer);
      await dispatch();
    }
  } finally {
    reader.releaseLock();
  }
  return stopped;
}

export function retryableFreehandChatError(error: unknown): boolean {
  if (error instanceof FreehandChatError) {
    return error.status === undefined || error.status === 408 || error.status === 409 || error.status === 429
      || (error.status !== undefined && error.status >= 500);
  }
  return error instanceof TypeError;
}

export async function streamFreehandChat(options: FreehandChatOptions): Promise<FreehandChatResult> {
  const key = options.getApiKey();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-agent-session-id': options.sessionId,
  };
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await fetch(`${options.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: options.model,
      messages: [{ role: 'system', content: options.systemPrompt }, ...options.messages],
      tools: [FREEHAND_BASH_TOOL],
      parallel_tool_calls: false,
      stream: true,
      stream_options: { include_usage: true },
    }),
    signal: options.signal,
  });
  if (!response.ok) throw await readResponseError(response);
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    return resultFromJson(await response.json());
  }
  if (!response.body) throw new FreehandChatError('The chat completion stream had no body.');

  let content = '';
  let finishReason: string | null = null;
  let usage = emptyUsage();
  const calls = new Map<number, FreehandToolCall>();
  const sawDone = await consumeSse(response.body, async (raw) => {
    if (raw.trim() === '[DONE]') return true;
    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      return false;
    }
    if (data.error) {
      const body = JSON.stringify(data);
      throw new FreehandChatError(errorMessage(200, body), 200, body);
    }
    if (data.usage) usage = normalizeUsage(data.usage);
    const choice = data.choices?.[0];
    if (!choice) return false;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (typeof delta?.content === 'string' && delta.content) {
      content += delta.content;
      await options.onText(delta.content);
    }
    for (const fragment of delta?.tool_calls ?? []) {
      const index = Number(fragment.index ?? 0);
      const current = calls.get(index) ?? {
        id: '',
        type: 'function' as const,
        function: { name: '', arguments: '' },
      };
      current.id += fragment.id ?? '';
      current.function.name += fragment.function?.name ?? '';
      current.function.arguments += fragment.function?.arguments ?? '';
      calls.set(index, current);
    }
    return false;
  });
  if (!sawDone && !finishReason) {
    throw new FreehandChatError('The chat completion stream ended before a finish reason or [DONE].');
  }
  const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  return {
    message: {
      role: 'assistant',
      content,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
    },
    finishReason,
    usage,
  };
}
