/**
 * Agent Client Protocol (ACP v1) server over stdio (`--acp` mode).
 *
 * Exposes model_proxy_v3's built-in agent sessions (Pi and FreeHand) as an ACP
 * agent using `@agentclientprotocol/sdk` over newline-delimited JSON-RPC on
 * stdin/stdout, backed by this process's own loopback HTTP proxy server.
 *
 * stdout is strictly the ACP NDJSON wire in `--acp` mode (server.ts redirects
 * console.log/info/debug to stderr before starting). Stdin EOF closes the ACP
 * connection, aborts any active sessions, and calls `shutdown()` so the proxy
 * cannot outlive the editor/client that spawned it.
 */

import { randomUUID } from 'crypto';
import { isAbsolute } from 'path';
import { Readable, Writable } from 'stream';
import * as acp from '@agentclientprotocol/sdk';
import { createModels, createProvider } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import { piMessagesApi } from '@earendil-works/pi-ai/api/pi-messages.lazy';
import type { Env } from './types/shared.js';
import type { ProxyConfig } from './utils/config-loader.js';
import { getConfiguredModelIds, getModelRouteConfig } from './utils/config-loader.js';
import {
  AGENT_ENDPOINT_CHOICES,
  PROXY_PROVIDER_ID,
  VALID_ENDPOINT_SUMMARY,
  parseEndpointSchema,
  proxyBaseUrlForApi,
  type AgentEndpointApi,
} from './utils/pi-model-catalog.js';
import {
  createPiSessionEngine,
  type AgentEngineKind,
  type SessionEngine,
} from './agent-engine.js';
import { createFreehandSessionEngine } from './freehand-agent.js';
import {
  DEFAULT_BUDGET,
  FREEHAND_DEFAULT_BUDGET,
  buildModelPickerItems,
  buildSelfModel,
  loadProjectInstructions,
  loadSystemPrompt,
  probeSkillsCli,
  resolveWorkDir,
  type Budget,
  type ProbeSkillsCliOptions,
} from './agent-session.js';

export interface AcpServerSource {
  env: Env;
  /** The same closure server.ts hands to TUI/AGENT/RPC; forceReload clears the cache. */
  loadConfig: (forceReload?: boolean) => Promise<ProxyConfig>;
  port: number;
  shutdown: () => void;
  engine?: AgentEngineKind;
  defaultModel?: string;
  endpoint?: AgentEndpointApi;
  /** Injectable for tests so skills CLI probing needs no subprocess. */
  probeSkillsCliFn?: (workDir: string, options?: ProbeSkillsCliOptions) => Promise<boolean>;
}

/** Streams the NDJSON transport reads from and writes to. Injectable so tests need no real stdio. */
export interface AcpServerIo {
  input: Readable;
  output: Writable;
}

interface ActivePromptState {
  cancelled: boolean;
  budgetStopReason?: 'max_tokens' | 'max_turn_requests';
}

interface AcpSessionState {
  sessionId: acp.SessionId;
  cwd: string;
  workDir: string;
  model: string;
  engineKind: AgentEngineKind;
  endpoint: AgentEndpointApi;
  engine: SessionEngine;
  budget: Budget;
  turnsUsed: number;
  tokensUsed: number;
  updatedAt: string;
  probeAbort: AbortController;
  skillsCliAvailablePromise: Promise<boolean> | null;
  activePrompt: ActivePromptState | null;
}

const DEFAULT_AGENT_LOOPBACK_KEY = 'sk-hi-agent-launched-in-proxy-v3';
const MODEL_CONFIG_ID = 'model';
const ENGINE_CONFIG_ID = 'engine';
const ENDPOINT_CONFIG_ID = 'endpoint';

const ENGINE_OPTIONS: acp.SessionConfigSelectOption[] = [
  {
    value: 'pi',
    name: 'Pi',
    description: 'Anthropic Messages default with read_file, write_file, bash, and skills CLI tools',
  },
  {
    value: 'freehand',
    name: 'FreeHand',
    description: 'OpenAI Completions bash-only loop with editable transcript',
  },
];

export function mapToolKind(toolName: string): acp.ToolKind {
  switch (toolName) {
    case 'read_file':
      return 'read';
    case 'write_file':
      return 'edit';
    case 'bash':
      return 'execute';
    case 'find_skill':
      return 'search';
    case 'add_skill':
      return 'fetch';
    default:
      return 'other';
  }
}

function formatToolTitle(toolName: string, args: unknown): string {
  if (args && typeof args === 'object') {
    const rec = args as Record<string, unknown>;
    if ((toolName === 'read_file' || toolName === 'write_file') && typeof rec.path === 'string' && rec.path.trim()) {
      return `${toolName}: ${rec.path}`;
    }
    if (toolName === 'bash' && typeof rec.description === 'string' && rec.description.trim()) {
      return `bash: ${rec.description}`;
    }
    if (toolName === 'bash' && typeof rec.command === 'string' && rec.command.trim()) {
      const cmd = rec.command.trim().replace(/\s+/g, ' ');
      return `bash: ${cmd.length > 80 ? `${cmd.slice(0, 77)}...` : cmd}`;
    }
  }
  return toolName;
}

function extractToolResultContent(result: unknown): acp.ToolCallContent[] | undefined {
  if (typeof result === 'string') {
    return result ? [{ type: 'content', content: { type: 'text', text: result } }] : undefined;
  }
  if (result && typeof result === 'object' && Array.isArray((result as { content?: unknown }).content)) {
    const textParts: string[] = [];
    for (const part of (result as { content: unknown[] }).content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string') {
        textParts.push((part as { text: string }).text);
      }
    }
    if (textParts.length > 0) {
      return [{ type: 'content', content: { type: 'text', text: textParts.join('\n') } }];
    }
  }
  return undefined;
}

/** Convert ACP prompt content blocks into the plain text input accepted by SessionEngine. */
export function promptBlocksToText(blocks: acp.ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push(block.text);
      continue;
    }
    if (block.type === 'resource_link') {
      const desc = block.description ? ` — ${block.description}` : '';
      parts.push(`[Resource: ${block.name} (${block.uri})${desc}]`);
      continue;
    }
    if (block.type === 'resource') {
      if ('text' in block.resource && typeof block.resource.text === 'string') {
        parts.push(`[Embedded resource: ${block.resource.uri}]\n${block.resource.text}`);
        continue;
      }
      throw acp.RequestError.invalidParams(
        undefined,
        `Binary embedded resource (${block.resource.uri}) is not supported by this ACP agent.`,
      );
    }
    throw acp.RequestError.invalidParams(
      undefined,
      `Prompt content block type "${block.type}" is not supported by this ACP agent.`,
    );
  }
  return parts.join('\n\n').trim();
}

function resolveDefaultEngine(source: AcpServerSource): AgentEngineKind {
  const raw = source.engine ?? source.env.AGENT_ENGINE ?? 'pi';
  if (raw !== 'pi' && raw !== 'freehand') {
    throw acp.RequestError.internalError(undefined, `Unknown agent engine "${raw}". Expected pi or freehand.`);
  }
  return raw;
}

function resolveDefaultEndpoint(source: AcpServerSource, engineKind: AgentEngineKind): AgentEndpointApi {
  if (source.endpoint) {
    if (engineKind === 'freehand' && source.endpoint !== 'openai-completions') {
      throw acp.RequestError.internalError(
        undefined,
        `Endpoint "${source.endpoint}" is not supported with engine "freehand" (FreeHand only supports openai-completions).`,
      );
    }
    return source.endpoint;
  }
  return engineKind === 'freehand' ? 'openai-completions' : 'anthropic-messages';
}

function buildConfigOptions(
  config: ProxyConfig,
  aliases: string[],
  currentModel: string,
  currentEngine: AgentEngineKind,
  currentEndpoint: AgentEndpointApi,
): acp.SessionConfigOption[] {
  const modelOptions: acp.SessionConfigSelectOption[] = buildModelPickerItems(aliases, config).map((item) => ({
    value: item.value,
    name: item.label,
    description: item.description ?? null,
  }));
  const endpointOptions: acp.SessionConfigSelectOption[] = (
    currentEngine === 'freehand'
      ? AGENT_ENDPOINT_CHOICES.filter((c) => c.value === 'openai-completions')
      : AGENT_ENDPOINT_CHOICES
  ).map((choice) => ({
    value: choice.value,
    name: choice.label,
    description: choice.description,
  }));
  return [
    {
      id: MODEL_CONFIG_ID,
      name: 'Model',
      description: 'Configured model_proxy_v3 alias or target model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: modelOptions,
    },
    {
      id: ENGINE_CONFIG_ID,
      name: 'Agent Engine',
      description: 'Built-in agent loop implementation',
      category: 'mode',
      type: 'select',
      currentValue: currentEngine,
      options: ENGINE_OPTIONS,
    },
    {
      id: ENDPOINT_CONFIG_ID,
      name: 'Endpoint Schema',
      description: 'Proxy loopback API protocol used by the agent session',
      type: 'select',
      currentValue: currentEndpoint,
      options: endpointOptions,
    },
  ];
}

function resolveClientApiKeyForModel(env: Env, config: ProxyConfig, model: string): string {
  const defaultCategory = config.models?.default;
  const defaultApiKey = defaultCategory && !Array.isArray(defaultCategory) ? defaultCategory.api_key : undefined;
  const routeApiKey = !config.composite?.[model] ? getModelRouteConfig(model, config).apiKey : undefined;
  return env.PROXY_CLIENT_API_KEY || routeApiKey || defaultApiKey || DEFAULT_AGENT_LOOPBACK_KEY;
}

async function buildEngineForSession(params: {
  source: AcpServerSource;
  config: ProxyConfig;
  aliases: string[];
  sessionId: string;
  workDir: string;
  model: string;
  engineKind: AgentEngineKind;
  endpoint: AgentEndpointApi;
  skillsCliAvailablePromise: Promise<boolean> | null;
}): Promise<{ engine: SessionEngine; budget: Budget }> {
  const { source, config, aliases, sessionId, workDir, model, engineKind, endpoint, skillsCliAvailablePromise } = params;
  const resolveApiKey = () => resolveClientApiKeyForModel(source.env, config, model);

  if (engineKind === 'freehand') {
    if (endpoint !== 'openai-completions') {
      throw acp.RequestError.invalidParams(
        undefined,
        `Endpoint "${endpoint}" is not supported with engine "freehand" (FreeHand only supports openai-completions).`,
      );
    }
    const projectInstructions = await loadProjectInstructions(workDir);
    const engine = await createFreehandSessionEngine({
      model,
      baseUrl: proxyBaseUrlForApi(source.port, 'openai-completions'),
      sessionId,
      workDir,
      getApiKey: resolveApiKey,
      projectInstructions,
    });
    engine.setBudget?.(FREEHAND_DEFAULT_BUDGET);
    return { engine, budget: FREEHAND_DEFAULT_BUDGET };
  }

  const [systemPrompt, skillsCliAvailable] = await Promise.all([
    loadSystemPrompt(workDir),
    skillsCliAvailablePromise ?? Promise.resolve(false),
  ]);
  const devNoKey = source.env.DEV_NO_KEY === 'true' || source.env.DEV_NO_KEY === '1';
  const models = createModels();
  const provider = createProvider({
    id: PROXY_PROVIDER_ID,
    baseUrl: `http://127.0.0.1:${source.port}`,
    auth: {
      apiKey: devNoKey
        ? { name: 'model_proxy_v3 (DEV_NO_KEY)', resolve: async () => ({ auth: {} }) }
        : {
            name: 'model_proxy_v3 client key',
            resolve: async () => ({ auth: { apiKey: resolveApiKey() } }),
          },
    },
    models: aliases.map((alias) => buildSelfModel(alias, source.port, sessionId, endpoint)),
    api: {
      'anthropic-messages': anthropicMessagesApi(),
      'openai-completions': openAICompletionsApi(),
      'openai-responses': openAIResponsesApi(),
      'open-responses': openAIResponsesApi(),
      'google-generative-ai': googleGenerativeAIApi(),
      'pi-messages': piMessagesApi(),
    },
  });
  models.setProvider(provider);

  const engine = createPiSessionEngine({
    systemPrompt,
    model: buildSelfModel(model, source.port, sessionId, endpoint),
    streamFn: models.streamSimple.bind(models),
    sessionId,
    workDir,
    skillsCliAvailable,
  });
  return { engine, budget: DEFAULT_BUDGET };
}

/**
 * Create the ACP v1 AgentApp bound to model_proxy_v3's agent engines.
 * Exported directly so unit tests can connect an SDK ClientApp in-process or
 * over an NDJSON stream.
 */
export function createAcpAgentApp(source: AcpServerSource): {
  app: acp.AgentApp;
  disposeAllSessions: () => void;
} {
  const sessions = new Map<acp.SessionId, AcpSessionState>();
  const runSkillsProbe = source.probeSkillsCliFn ?? probeSkillsCli;

  const disposeSession = (session: AcpSessionState): void => {
    if (session.activePrompt) {
      session.activePrompt.cancelled = true;
      session.engine.abort();
    }
    session.probeAbort.abort();
    sessions.delete(session.sessionId);
  };

  const disposeAllSessions = (): void => {
    for (const session of [...sessions.values()]) {
      disposeSession(session);
    }
  };

  const loadModelsAndDefault = async (): Promise<{
    config: ProxyConfig;
    aliases: string[];
    defaultModel: string;
    defaultEngine: AgentEngineKind;
    defaultEndpoint: AgentEndpointApi;
  }> => {
    const config = await source.loadConfig();
    const aliases = getConfiguredModelIds(config);
    if (aliases.length === 0) {
      throw acp.RequestError.internalError(undefined, 'No models configured in proxy_config.toml.');
    }
    const pickerItems = buildModelPickerItems(aliases, config);
    const defaultModel = source.defaultModel ?? pickerItems[0].value;
    if (!aliases.includes(defaultModel)) {
      throw acp.RequestError.invalidParams(
        undefined,
        `Model "${defaultModel}" is not configured. Available: ${aliases.join(', ')}`,
      );
    }
    const defaultEngine = resolveDefaultEngine(source);
    return {
      config,
      aliases,
      defaultModel,
      defaultEngine,
      defaultEndpoint: resolveDefaultEndpoint(source, defaultEngine),
    };
  };

  const app = acp.agent({ name: 'model-proxy-v3' })
    .onRequest(acp.methods.agent.initialize, async () => {
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentInfo: {
          name: 'model-proxy-v3',
          title: 'Model Proxy V3 Agent',
          version: source.env.VERSION || 'dev',
        },
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: {
            image: false,
            audio: false,
            embeddedContext: true,
          },
          sessionCapabilities: {
            list: {},
            close: {},
            options: {},
          },
        },
      };
    })
    .onRequest(acp.methods.agent.session.options, async ({ params }) => {
      if (params.sessionId) {
        const session = sessions.get(params.sessionId);
        if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);
        const config = await source.loadConfig();
        const aliases = getConfiguredModelIds(config);
        return {
          configOptions: buildConfigOptions(config, aliases, session.model, session.engineKind, session.endpoint),
        };
      }
      const { config, aliases, defaultModel, defaultEngine, defaultEndpoint } = await loadModelsAndDefault();
      return {
        configOptions: buildConfigOptions(config, aliases, defaultModel, defaultEngine, defaultEndpoint),
      };
    })
    .onRequest(acp.methods.agent.session.new, async ({ params }) => {
      if (!params.cwd || !isAbsolute(params.cwd)) {
        throw acp.RequestError.invalidParams(undefined, 'cwd must be an absolute path.');
      }

      const { config, aliases, defaultModel, defaultEngine, defaultEndpoint } = await loadModelsAndDefault();
      let selectedModel = defaultModel;
      let selectedEngine: AgentEngineKind = defaultEngine;
      let requestedEndpoint: AgentEndpointApi | undefined;

      if (params.configOptions) {
        const seenIds = new Set<string>();
        for (const entry of params.configOptions) {
          if (seenIds.has(entry.configId)) {
            throw acp.RequestError.invalidParams(undefined, `Duplicate configId "${entry.configId}" in configOptions.`);
          }
          seenIds.add(entry.configId);
          // Per ACP v1 spec: ignore unknown options, mismatched types, or unavailable values.
          if ('type' in entry && entry.type === 'boolean') continue;
          const value = (entry as { value?: unknown }).value;
          if (typeof value !== 'string') continue;
          if (entry.configId === MODEL_CONFIG_ID && aliases.includes(value)) {
            selectedModel = value;
          } else if (entry.configId === ENGINE_CONFIG_ID && (value === 'pi' || value === 'freehand')) {
            selectedEngine = value;
          } else if (entry.configId === ENDPOINT_CONFIG_ID) {
            const parsed = parseEndpointSchema(value);
            if (parsed) requestedEndpoint = parsed;
          }
        }
      }

      const selectedEndpoint: AgentEndpointApi = selectedEngine === 'freehand'
        ? 'openai-completions'
        : requestedEndpoint ?? (selectedEngine === defaultEngine ? defaultEndpoint : (source.endpoint ?? 'anthropic-messages'));

      const sessionId = randomUUID();
      const { dir: workDir } = await resolveWorkDir(params.cwd);
      const probeAbort = new AbortController();
      const skillsCliAvailablePromise = selectedEngine === 'pi'
        ? runSkillsProbe(workDir, { signal: probeAbort.signal })
        : null;

      const { engine, budget } = await buildEngineForSession({
        source,
        config,
        aliases,
        sessionId,
        workDir,
        model: selectedModel,
        engineKind: selectedEngine,
        endpoint: selectedEndpoint,
        skillsCliAvailablePromise,
      });

      const state: AcpSessionState = {
        sessionId,
        cwd: params.cwd,
        workDir,
        model: selectedModel,
        engineKind: selectedEngine,
        endpoint: selectedEndpoint,
        engine,
        budget,
        turnsUsed: 0,
        tokensUsed: 0,
        updatedAt: new Date().toISOString(),
        probeAbort,
        skillsCliAvailablePromise,
        activePrompt: null,
      };
      sessions.set(sessionId, state);

      return {
        sessionId,
        configOptions: buildConfigOptions(config, aliases, selectedModel, selectedEngine, selectedEndpoint),
      };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
      const session = sessions.get(params.sessionId);
      if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);
      if (session.activePrompt) {
        throw acp.RequestError.invalidRequest(undefined, 'Cannot change session configuration while a prompt turn is active.');
      }
      if (('type' in params && params.type === 'boolean') || typeof params.value !== 'string') {
        throw acp.RequestError.invalidParams(undefined, `Boolean value is not supported for configId "${params.configId}".`);
      }

      const config = await source.loadConfig();
      const aliases = getConfiguredModelIds(config);
      let nextModel = session.model;
      let nextEngine = session.engineKind;
      let nextEndpoint = session.endpoint;

      if (params.configId === MODEL_CONFIG_ID) {
        if (!aliases.includes(params.value)) {
          throw acp.RequestError.invalidParams(
            undefined,
            `Model "${params.value}" is not configured. Available: ${aliases.join(', ')}`,
          );
        }
        nextModel = params.value;
      } else if (params.configId === ENGINE_CONFIG_ID) {
        if (params.value !== 'pi' && params.value !== 'freehand') {
          throw acp.RequestError.invalidParams(undefined, `Unknown agent engine "${params.value}". Expected pi or freehand.`);
        }
        nextEngine = params.value;
        if (nextEngine === 'freehand') {
          nextEndpoint = 'openai-completions';
        } else if (session.engineKind === 'freehand') {
          nextEndpoint = source.endpoint ?? 'anthropic-messages';
        }
      } else if (params.configId === ENDPOINT_CONFIG_ID) {
        const parsed = parseEndpointSchema(params.value);
        if (!parsed) {
          throw acp.RequestError.invalidParams(
            undefined,
            `Unknown endpoint schema "${params.value}". Expected one of: ${VALID_ENDPOINT_SUMMARY}`,
          );
        }
        if (session.engineKind === 'freehand' && parsed !== 'openai-completions') {
          throw acp.RequestError.invalidParams(
            undefined,
            `Endpoint "${parsed}" is not supported with engine "freehand" (FreeHand only supports openai-completions).`,
          );
        }
        nextEndpoint = parsed;
      } else {
        throw acp.RequestError.invalidParams(undefined, `Unknown configId "${params.configId}".`);
      }

      if (nextModel !== session.model || nextEngine !== session.engineKind || nextEndpoint !== session.endpoint) {
        if (nextEngine === 'pi' && !session.skillsCliAvailablePromise) {
          session.skillsCliAvailablePromise = runSkillsProbe(session.workDir, { signal: session.probeAbort.signal });
        }
        const { engine, budget } = await buildEngineForSession({
          source,
          config,
          aliases,
          sessionId: session.sessionId,
          workDir: session.workDir,
          model: nextModel,
          engineKind: nextEngine,
          endpoint: nextEndpoint,
          skillsCliAvailablePromise: session.skillsCliAvailablePromise,
        });
        session.model = nextModel;
        session.engineKind = nextEngine;
        session.endpoint = nextEndpoint;
        session.engine = engine;
        session.budget = budget;
        session.updatedAt = new Date().toISOString();
      }

      return {
        configOptions: buildConfigOptions(config, aliases, session.model, session.engineKind, session.endpoint),
      };
    })
    .onRequest(acp.methods.agent.session.list, async ({ params }) => {
      const list: acp.SessionInfo[] = [];
      for (const session of sessions.values()) {
        if (params.cwd && session.cwd !== params.cwd) continue;
        list.push({
          sessionId: session.sessionId,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
        });
      }
      return { sessions: list };
    })
    .onRequest(acp.methods.agent.session.close, async ({ params }) => {
      const session = sessions.get(params.sessionId);
      if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);
      disposeSession(session);
      return {};
    })
    .onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
      const session = sessions.get(params.sessionId);
      if (!session?.activePrompt) return;
      session.activePrompt.cancelled = true;
      session.engine.abort();
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
      const session = sessions.get(params.sessionId);
      if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);
      if (session.activePrompt) {
        throw acp.RequestError.invalidRequest(undefined, `Session "${params.sessionId}" already has an active prompt turn.`);
      }

      const promptText = promptBlocksToText(params.prompt);
      if (!promptText) {
        throw acp.RequestError.invalidParams(undefined, 'Prompt must contain non-empty text content.');
      }

      const active: ActivePromptState = { cancelled: false };
      session.activePrompt = active;
      session.updatedAt = new Date().toISOString();

      let notifyChain: Promise<void> = Promise.resolve();
      const enqueueUpdate = (update: acp.SessionUpdate): void => {
        notifyChain = notifyChain
          .then(() => client.notify(acp.methods.client.session.update, { sessionId: session.sessionId, update }))
          .catch(() => {
            // Connection may have closed while streaming; request signal aborts the engine.
          });
      };

      let syntheticToolCounter = 0;
      const openToolCallIds = new Map<string, string[]>();
      let agentError: string | undefined;

      const unsubscribe = session.engine.subscribe((event) => {
        if (event.type === 'text_delta' && event.delta) {
          enqueueUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: event.delta },
          });
          return;
        }
        if (event.type === 'thought_delta' && event.delta) {
          enqueueUpdate({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: event.delta },
          });
          return;
        }
        if (event.type === 'tool_execution_start') {
          syntheticToolCounter += 1;
          const toolCallId = event.toolCallId || `tool_${syntheticToolCounter}`;
          const stack = openToolCallIds.get(event.toolName) ?? [];
          stack.push(toolCallId);
          openToolCallIds.set(event.toolName, stack);
          enqueueUpdate({
            sessionUpdate: 'tool_call',
            toolCallId,
            title: formatToolTitle(event.toolName, event.args),
            name: event.toolName,
            kind: mapToolKind(event.toolName),
            status: 'in_progress',
            ...(event.args !== undefined ? { rawInput: event.args } : {}),
          });
          return;
        }
        if (event.type === 'tool_execution_end') {
          const stack = openToolCallIds.get(event.toolName);
          const fallbackId = stack?.shift() ?? `tool_${++syntheticToolCounter}`;
          const toolCallId = event.toolCallId || fallbackId;
          if (stack && event.toolCallId) {
            const idx = stack.indexOf(event.toolCallId);
            if (idx !== -1) stack.splice(idx, 1);
          }
          const content = extractToolResultContent(event.result);
          enqueueUpdate({
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: event.isError ? 'failed' : 'completed',
            ...(event.result !== undefined ? { rawOutput: event.result } : {}),
            ...(content ? { content } : {}),
          });
          return;
        }
        if (event.type === 'turn_end') {
          session.turnsUsed += 1;
          if (event.usage) {
            session.tokensUsed +=
              event.usage.input + event.usage.output + event.usage.cacheRead + event.usage.cacheWrite;
          }
          if (session.budget.tokens !== undefined && session.tokensUsed >= session.budget.tokens) {
            active.budgetStopReason = 'max_tokens';
            session.engine.abort();
          } else if (session.budget.turns !== undefined && session.turnsUsed >= session.budget.turns) {
            active.budgetStopReason = 'max_turn_requests';
            session.engine.abort();
          }
          return;
        }
        if (event.type === 'agent_end' && event.error) {
          agentError = event.error;
        }
      });

      const onSignalAbort = (): void => {
        active.cancelled = true;
        session.engine.abort();
      };
      if (signal.aborted) {
        onSignalAbort();
      } else {
        signal.addEventListener('abort', onSignalAbort, { once: true });
      }

      try {
        if (!active.cancelled) {
          await session.engine.prompt(promptText);
        }
      } catch (err) {
        if (!active.cancelled && !active.budgetStopReason) {
          agentError = err instanceof Error ? err.message : String(err);
        }
      } finally {
        signal.removeEventListener('abort', onSignalAbort);
        unsubscribe();
        await notifyChain;
        session.activePrompt = null;
        session.updatedAt = new Date().toISOString();
      }

      if (active.cancelled || signal.aborted) {
        return { stopReason: 'cancelled' };
      }
      if (active.budgetStopReason) {
        return { stopReason: active.budgetStopReason };
      }
      if (agentError) {
        throw acp.RequestError.internalError(undefined, agentError);
      }
      return { stopReason: 'end_turn' };
    });

  return { app, disposeAllSessions };
}

/**
 * Start the ACP v1 server over newline-delimited JSON stdio (or injected streams
 * in tests). Returns a stop function that aborts active sessions and closes the
 * ACP connection.
 */
export function startAcpServer(source: AcpServerSource, io?: AcpServerIo): () => void {
  const inputStream = io?.input ?? process.stdin;
  const outputStream = io?.output ?? process.stdout;
  const webInput = Readable.toWeb(inputStream) as unknown as ReadableStream<Uint8Array>;
  const webOutput = Writable.toWeb(outputStream) as unknown as WritableStream<Uint8Array>;
  const stream = acp.ndJsonStream(webOutput, webInput);

  const { app, disposeAllSessions } = createAcpAgentApp(source);
  const connection = app.connect(stream);

  let stopped = false;
  const cleanup = (triggerShutdown: boolean): void => {
    if (stopped) return;
    stopped = true;
    disposeAllSessions();
    connection.close();
    if (triggerShutdown) {
      source.shutdown();
    }
  };

  void connection.closed.then(() => {
    cleanup(true);
  });

  return () => {
    cleanup(false);
  };
}
