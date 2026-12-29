import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import type {
  SessionEngine,
  SessionEngineBudget,
  SessionEngineEvent,
  SessionEngineListener,
  SessionEngineUsage,
} from './agent-engine.js';
import {
  FreehandChatError,
  retryableFreehandChatError,
  streamFreehandChat,
  type FreehandChatResult,
  type FreehandToolCall,
  type FreehandTranscriptMessage,
} from './freehand-chat.js';
import { buildFreehandSystemPrompt } from './freehand-prompt.js';
import { executeFreehandBash } from './freehand-tools.js';

const MAX_REQUEST_RETRIES = 2;
const MAX_EMPTY_REPLIES = 3;

export interface FreehandSessionEngineOptions {
  model: string;
  baseUrl: string;
  sessionId: string;
  workDir: string;
  getApiKey: () => string | undefined;
  projectInstructions?: string;
  sessionDir?: string;
  retryDelayMs?: number;
  maxOutputChars?: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hash(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function transcriptItems(raw: string): FreehandTranscriptMessage[] {
  const parsed = JSON.parse(raw);
  const items = parsed?.items ?? parsed;
  if (!Array.isArray(items) || !items.every((item) => item && typeof item === 'object' && !Array.isArray(item))) {
    throw new Error('expected {"items": [...]}');
  }
  return items as FreehandTranscriptMessage[];
}

async function atomicWrite(path: string, raw: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, raw, { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, path);
}

export class FreehandSessionEngine implements SessionEngine {
  readonly transcriptPath: string;

  private readonly listeners = new Set<SessionEngineListener>();
  private readonly steeringQueue: string[] = [];
  private readonly followUpQueue: string[] = [];
  private readonly outputDir: string;
  private readonly systemPrompt: string;
  private messages: FreehandTranscriptMessage[] = [];
  private activeAbort: AbortController | null = null;
  private transcriptHash = '';
  private savedLength = 0;
  private lastGoodRaw: string | null = null;
  private editedPending = false;
  private turns = 0;
  private toolCalls = 0;
  private lastContextTokens = 0;
  private totalUsage: SessionEngineUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private budget: SessionEngineBudget = {};
  private readonly startedAt = Date.now();

  private constructor(
    private readonly options: FreehandSessionEngineOptions,
    readonly sessionDir: string,
  ) {
    this.transcriptPath = join(sessionDir, 'transcript.json');
    this.outputDir = join(sessionDir, 'log', 'outputs');
    this.systemPrompt = buildFreehandSystemPrompt(this.transcriptPath, options.projectInstructions);
  }

  static async create(options: FreehandSessionEngineOptions): Promise<FreehandSessionEngine> {
    const sessionDir = options.sessionDir ?? await mkdtemp(join(tmpdir(), 'freehand-proxy-'));
    const engine = new FreehandSessionEngine({ ...options, sessionDir }, sessionDir);
    await mkdir(engine.outputDir, { recursive: true });
    await mkdir(join(sessionDir, '.state'), { recursive: true });
    await engine.saveTranscript();
    return engine;
  }

  subscribe(listener: SessionEngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async prompt(input: string): Promise<void> {
    await this.start(input);
  }

  async continue(): Promise<void> {
    await this.start();
  }

  steer(input: string): void {
    this.steeringQueue.push(input);
  }

  followUp(input: string): void {
    this.followUpQueue.push(input);
  }

  hasQueuedMessages(): boolean {
    return this.steeringQueue.length > 0 || this.followUpQueue.length > 0;
  }

  setBudget(budget: SessionEngineBudget): void {
    this.budget = { ...budget };
  }

  abort(): void {
    this.activeAbort?.abort();
  }

  private async emit(event: SessionEngineEvent): Promise<void> {
    for (const listener of [...this.listeners]) await listener(event);
  }

  private async start(input?: string): Promise<void> {
    if (this.activeAbort) throw new Error('A FreeHand task is already running.');
    if (input !== undefined) {
      this.messages.push({ role: 'user', content: input });
      await this.saveTranscript();
    }
    const controller = new AbortController();
    this.activeAbort = controller;
    let error: string | undefined;
    try {
      await this.runLoop(controller.signal);
    } catch (caught) {
      if (!controller.signal.aborted) error = errorText(caught);
    } finally {
      this.activeAbort = null;
    }
    await this.emit({ type: 'agent_end', error });
  }

  private async saveTranscript(good = true): Promise<void> {
    const raw = `${JSON.stringify({ items: this.messages }, null, 1)}\n`;
    await atomicWrite(this.transcriptPath, raw);
    this.transcriptHash = hash(raw);
    this.savedLength = this.messages.length;
    if (good && !this.editedPending) {
      this.lastGoodRaw = raw;
      await atomicWrite(join(this.sessionDir, '.state', 'transcript.last_good.json'), raw);
    }
  }

  private async loadTranscriptIfEdited(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.transcriptPath, 'utf8');
    } catch (error: any) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (hash(raw) === this.transcriptHash) return;
    const tail = this.messages.slice(this.savedLength);
    try {
      const items = transcriptItems(raw);
      this.messages = [...items, ...tail];
      this.editedPending = true;
      this.messages.push({
        role: 'user',
        content: `[harness] loaded your edited transcript.json (${items.length} items`
          + `${tail.length ? `; ${tail.length} current-turn items appended` : ''}).`,
      });
    } catch (error) {
      this.messages.push({
        role: 'user',
        content: `[harness] transcript.json was edited but could not be loaded (${errorText(error)}); `
          + 'the previous transcript is used.',
      });
    }
    await this.saveTranscript(false);
  }

  private restoreLastGood(error: unknown): boolean {
    if (!this.editedPending || !this.lastGoodRaw || !(error instanceof FreehandChatError)) return false;
    if (error.status !== 400 && error.status !== 422 && error.status !== 200) return false;
    this.messages = transcriptItems(this.lastGoodRaw);
    this.messages.push({
      role: 'user',
      content: `[harness] the API rejected your edited transcript (${error.message}); `
        + 'the last accepted transcript was restored.',
    });
    this.editedPending = false;
    return true;
  }

  private async sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, milliseconds);
      const onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async callModel(signal: AbortSignal): Promise<FreehandChatResult> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await streamFreehandChat({
          baseUrl: this.options.baseUrl,
          model: this.options.model,
          sessionId: this.options.sessionId,
          systemPrompt: this.systemPrompt,
          messages: this.messages,
          getApiKey: this.options.getApiKey,
          signal,
          onText: async (delta) => this.emit({ type: 'text_delta', delta }),
        });
        this.editedPending = false;
        return result;
      } catch (error) {
        if (signal.aborted) throw error;
        if (this.restoreLastGood(error)) {
          await this.saveTranscript();
          attempt = -1;
          continue;
        }
        if (attempt >= MAX_REQUEST_RETRIES || !retryableFreehandChatError(error)) throw error;
        const retryAfter = error instanceof FreehandChatError ? error.retryAfterMs : undefined;
        await this.sleep(retryAfter ?? (this.options.retryDelayMs ?? 200) * 2 ** attempt, signal);
      }
    }
  }

  private account(usage: SessionEngineUsage): void {
    this.lastContextTokens = usage.input;
    this.totalUsage.input += usage.input;
    this.totalUsage.output += usage.output;
    this.totalUsage.cacheRead += usage.cacheRead;
    this.totalUsage.cacheWrite += usage.cacheWrite;
  }

  private statusLine(): string {
    const elapsed = ((Date.now() - this.startedAt) / 60_000).toFixed(1);
    const budget = [
      this.budget.tokens === undefined ? '' : `${this.budget.tokens} tokens`,
      this.budget.turns === undefined ? '' : `${this.budget.turns} turns`,
    ].filter(Boolean).join(' / ');
    const budgetStatus = budget ? ` | budget ${budget}` : '';
    return `[harness] turn ${this.turns} | context ${this.lastContextTokens} tokens | `
      + `total in ${this.totalUsage.input} `
      + `(cached ${this.totalUsage.cacheRead}) out ${this.totalUsage.output} | cost unknown | ${elapsed} min elapsed`
      + `${budgetStatus} | obey the original requested scope; do not expand the task`;
  }

  private async runTool(call: FreehandToolCall, signal: AbortSignal): Promise<string> {
    let args: unknown;
    try {
      args = JSON.parse(call.function.arguments || '{}');
    } catch (error) {
      return `bash: arguments are not valid JSON (${errorText(error)})`;
    }
    if (call.function.name !== 'bash') return `unknown tool ${call.function.name}`;
    this.toolCalls += 1;
    try {
      const result = await executeFreehandBash(args, {
        workDir: this.options.workDir,
        sessionDir: this.sessionDir,
        outputPath: join(this.outputDir, `t${String(this.turns).padStart(4, '0')}_c${this.toolCalls}.txt`),
        signal,
        maxOutputChars: this.options.maxOutputChars,
      });
      return result.text;
    } catch (error) {
      if (signal.aborted) throw error;
      return `bash: the tool call failed (${errorText(error)})`;
    }
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    let emptyReplies = 0;
    for (;;) {
      if (signal.aborted) return;
      await this.loadTranscriptIfEdited();
      this.turns += 1;
      const result = await this.callModel(signal);
      this.account(result.usage);
      const calls = result.message.tool_calls ?? [];
      if (!result.message.content.trim() && calls.length === 0 && result.finishReason !== 'length') {
        emptyReplies += 1;
        await this.emit({ type: 'turn_end', usage: result.usage });
        if (signal.aborted) return;
        if (emptyReplies >= MAX_EMPTY_REPLIES) {
          throw new Error('The model returned no assistant text or tool calls in 3 consecutive responses.');
        }
        await this.sleep(this.options.retryDelayMs ?? 200, signal);
        continue;
      }
      emptyReplies = 0;
      this.messages.push(result.message);
      for (let index = 0; index < calls.length; index += 1) {
        if (signal.aborted) return;
        const call = calls[index];
        if (!call.id) call.id = `call_${this.turns}_${index + 1}`;
        let parsedArgs: unknown = call.function.arguments;
        try {
          parsedArgs = JSON.parse(call.function.arguments || '{}');
        } catch {
          // keep raw arguments string for diagnostics; runTool surfaces the JSON error
        }
        await this.emit({
          type: 'tool_execution_start',
          toolName: call.function.name,
          toolCallId: call.id,
          args: parsedArgs,
        });
        const output = await this.runTool(call, signal);
        const isError = output.startsWith('bash: arguments are not valid JSON')
          || output.startsWith('bash: the tool call failed')
          || output.startsWith('unknown tool ');
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: output });
        await this.emit({
          type: 'tool_execution_end',
          toolName: call.function.name,
          toolCallId: call.id,
          result: output,
          isError,
        });
      }
      if (signal.aborted) return;
      await this.loadTranscriptIfEdited();
      this.messages.push({ role: 'user', content: this.statusLine() });
      await this.saveTranscript();
      await this.emit({ type: 'turn_end', usage: result.usage });
      if (signal.aborted) return;

      const steering = this.steeringQueue.shift();
      if (steering !== undefined) {
        this.messages.push({ role: 'user', content: steering });
        await this.saveTranscript();
        continue;
      }
      if (calls.length > 0 || result.finishReason === 'length') continue;
      const followUp = this.followUpQueue.shift();
      if (followUp !== undefined) {
        this.messages.push({ role: 'user', content: followUp });
        await this.saveTranscript();
        continue;
      }
      return;
    }
  }
}

export async function createFreehandSessionEngine(
  options: FreehandSessionEngineOptions,
): Promise<FreehandSessionEngine> {
  return FreehandSessionEngine.create(options);
}
