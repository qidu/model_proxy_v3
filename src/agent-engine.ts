import { Agent, type AgentEvent, type StreamFn } from '@earendil-works/pi-agent-core';
import type { Model } from '@earendil-works/pi-ai';
import { createAgentTools } from './agent-tools.js';

export type AgentEngineKind = 'pi' | 'freehand';

export interface SessionEngineUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface SessionEngineBudget {
  tokens?: number;
  turns?: number;
}

export type SessionEngineEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'thought_delta'; delta: string }
  | { type: 'tool_execution_start'; toolName: string; toolCallId?: string; args?: unknown }
  | { type: 'tool_execution_end'; toolName: string; toolCallId?: string; result?: unknown; isError?: boolean }
  | { type: 'turn_end'; usage?: SessionEngineUsage }
  | { type: 'agent_end'; error?: string };

export type SessionEngineListener = (event: SessionEngineEvent) => Promise<void> | void;

export interface SessionEngine {
  prompt(input: string): Promise<void>;
  continue(): Promise<void>;
  subscribe(listener: SessionEngineListener): () => void;
  steer(input: string): void;
  followUp(input: string): void;
  hasQueuedMessages(): boolean;
  setBudget?(budget: SessionEngineBudget): void;
  abort(): void;
}

export interface PiSessionEngineOptions {
  systemPrompt: string;
  model: Model<any>;
  streamFn: StreamFn;
  sessionId: string;
  workDir: string;
  skillsCliAvailable: boolean;
}

function piError(agent: Agent): string | undefined {
  const last = agent.state.messages[agent.state.messages.length - 1] as {
    role?: string;
    stopReason?: string;
    errorMessage?: string;
  } | undefined;
  return last?.role === 'assistant' && last.stopReason === 'error'
    ? last.errorMessage ?? 'unknown agent error'
    : undefined;
}

function piUsage(event: Extract<AgentEvent, { type: 'turn_end' }>): SessionEngineUsage | undefined {
  const message = event.message as {
    role?: string;
    usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  return message.role === 'assistant' && message.usage ? message.usage : undefined;
}

export class PiSessionEngine implements SessionEngine {
  constructor(private readonly agent: Agent) {}

  prompt(input: string): Promise<void> {
    return this.agent.prompt(input);
  }

  continue(): Promise<void> {
    return this.agent.continue();
  }

  subscribe(listener: SessionEngineListener): () => void {
    return this.agent.subscribe((event) => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        return listener({ type: 'text_delta', delta: event.assistantMessageEvent.delta });
      }
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'thinking_delta') {
        return listener({ type: 'thought_delta', delta: event.assistantMessageEvent.delta });
      }
      if (event.type === 'tool_execution_start') {
        return listener({
          type: 'tool_execution_start',
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          args: event.args,
        });
      }
      if (event.type === 'tool_execution_end') {
        return listener({
          type: 'tool_execution_end',
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
        });
      }
      if (event.type === 'turn_end') {
        return listener({ type: 'turn_end', usage: piUsage(event) });
      }
      if (event.type === 'agent_end') {
        return listener({ type: 'agent_end', error: piError(this.agent) });
      }
      return undefined;
    });
  }

  steer(input: string): void {
    this.agent.steer({ role: 'user', content: input, timestamp: Date.now() });
  }

  followUp(input: string): void {
    this.agent.followUp({ role: 'user', content: input, timestamp: Date.now() });
  }

  hasQueuedMessages(): boolean {
    return this.agent.hasQueuedMessages();
  }

  abort(): void {
    this.agent.abort();
  }
}

export function createPiSessionEngine(options: PiSessionEngineOptions): PiSessionEngine {
  let agent: Agent;
  const tools = createAgentTools(options.workDir, {
    skillsCliAvailable: options.skillsCliAvailable,
    appendSystemPrompt: (instructions: string) => {
      agent.state.messages = [
        ...agent.state.messages,
        { role: 'system', content: instructions, timestamp: Date.now() },
      ];
    },
  });
  agent = new Agent({
    initialState: {
      systemPrompt: options.systemPrompt,
      model: options.model,
      tools,
    },
    streamFn: options.streamFn,
    sessionId: options.sessionId,
  });
  return new PiSessionEngine(agent);
}
